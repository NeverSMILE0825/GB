"use strict";

// Wallet keys stay in data/wallets.json. Nothing in this module returns a secret.
// Each visit is a Phantom login on its own connection: heartbeat, resubscribe,
// reconnect, and token refresh. No browser window is opened.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const os = require("os");
const { Worker } = require("worker_threads");
const nacl = require("./vendor/nacl.min.js");

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const STORE_PATH = path.join(DATA_DIR, "wallets.json");
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const CLIENT = "gmgn_web_20261210-1795-35c2c211";
const APP_VER = "20261210-1795-35c2c211";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_CREATE = 1000;
const MAX_LIVE = 200;
const LOGIN_CONCURRENCY = 6;
const WATCH_MS = 10000;

function b58encode(source) {
  const digits = [0];
  for (let i = 0; i < source.length; i += 1) {
    let carry = source[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (let k = 0; source[k] === 0 && k < source.length - 1; k += 1) out += "1";
  for (let q = digits.length - 1; q >= 0; q -= 1) out += ALPHABET[digits[q]];
  return out;
}

function b58decode(text) {
  const map = new Uint8Array(128).fill(255);
  for (let i = 0; i < ALPHABET.length; i += 1) map[ALPHABET.charCodeAt(i)] = i;
  const bytes = [0];
  for (const ch of text) {
    let carry = map[ch.charCodeAt(0)];
    if (carry === 255) throw new Error("bad base58");
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 255;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 255);
      carry >>= 8;
    }
  }
  for (const ch of text) {
    if (ch !== "1") break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

function readStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    if (!parsed || !Array.isArray(parsed.wallets)) throw new Error("bad store");
    parsed.next = Number(parsed.next) || parsed.wallets.length + 1;
    return parsed;
  } catch (error) {
    return { next: 1, wallets: [] };
  }
}

function writeStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = STORE_PATH + ".tmp";
  fs.writeFileSync(file, JSON.stringify({ next: store.next, wallets: store.wallets }));
  fs.renameSync(file, STORE_PATH);
}

function curl(cookieFile, url, body, referer) {
  const args = ["-sS", "--max-time", "25", "-b", cookieFile, "-c", cookieFile, "-A", UA, "-H", "origin: https://gmgn.ai", "-H", "referer: " + (referer || "https://gmgn.ai/")];
  if (body) {
    const file = path.join(os.tmpdir(), "gmgn-dash-body-" + path.basename(cookieFile) + ".json");
    fs.writeFileSync(file, body);
    args.push("-H", "content-type: application/json", "--data-binary", "@" + file);
  }
  args.push(url);
  return new Promise((resolve, reject) => {
    execFile("curl.exe", args, { encoding: "utf8", timeout: 30000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function parseTarget(input) {
  let url;
  try {
    url = new URL(String(input || "").trim());
  } catch (error) {
    throw new Error("Enter a full gmgn.ai token url");
  }
  if (!/gmgn\.ai$/i.test(url.hostname)) throw new Error("The url has to be on gmgn.ai");
  const match = url.pathname.match(/^\/([a-z0-9]+)\/token\/([^/?#]+)/i);
  if (!match) throw new Error("Use a token url such as https://gmgn.ai/eth/token/0x…");
  return {
    chain: match[1].toLowerCase(),
    token: decodeURIComponent(match[2]),
    page: url.origin + url.pathname
  };
}

function signInMessage(address, nonce, issuedAt, expiration) {
  return "gmgn.ai wants you to sign in with your Solana account:\n"
    + address + "\n\n"
    + "wallet_sign_statement\n\n"
    + "URI: https://gmgn.ai\n"
    + "Version: 1\n"
    + "Chain ID: mainnet\n"
    + "Nonce: " + nonce + "\n"
    + "Issued At: " + issuedAt + "\n"
    + "Expiration Time: " + expiration;
}

function expireMs(expireAt) {
  if (!expireAt) return Date.now() + 25 * 60 * 1000;
  return expireAt < 1e12 ? expireAt * 1000 : expireAt;
}

function pickTokens(json) {
  const data = (json && json.data) || {};
  const nested = data.data || {};
  const access = (data.access_token && data.access_token.token) || nested.token || data.token || "";
  const refresh = (data.refresh_token && (data.refresh_token.token || data.refresh_token)) || "";
  const expireAt = (data.access_token && data.access_token.expire_at) || nested.expire_at || 0;
  return { access, refresh: typeof refresh === "string" ? refresh : "", expireAt };
}

async function loginPhantom(key, params, cookieFile, referer) {
  const query = new URLSearchParams(params).toString();
  const nonceJson = JSON.parse(await curl(
    cookieFile,
    "https://gmgn.ai/account/login/get_nonce?" + query + "&" + new URLSearchParams({ address: key.address, wallet_type: "Phantom" }).toString(),
    null,
    referer
  ));
  const nonce = nonceJson.data && nonceJson.data.nonce;
  if (!nonce) throw new Error("nonce " + (nonceJson.message || nonceJson.code));
  const issued = new Date();
  const expiration = new Date(issued.getTime() + 300000).toISOString();
  const message = signInMessage(key.address, nonce, issued.toISOString(), expiration);
  const signature = b58encode(nacl.sign.detached(new TextEncoder().encode(message), key.secretKey));
  const login = JSON.parse(await curl(
    cookieFile,
    "https://gmgn.ai/account/login/wallet?" + query,
    JSON.stringify({ message, signature, wallet_type: "Phantom" }),
    referer
  ));
  const tokens = pickTokens(login);
  if (!tokens.access) throw new Error("login " + (login.message || login.code));
  return tokens;
}

async function refreshAccess(params, cookieFile, refreshToken, referer) {
  const query = new URLSearchParams(params).toString();
  const login = JSON.parse(await curl(
    cookieFile,
    "https://gmgn.ai/account/account/refresh_access_token?" + query,
    JSON.stringify({ refresh_token: refreshToken }),
    referer
  ));
  const tokens = pickTokens(login);
  if (!tokens.access) throw new Error("refresh " + (login.message || login.code));
  if (!tokens.refresh) tokens.refresh = refreshToken;
  return tokens;
}

function deviceParams() {
  return {
    device_id: crypto.randomUUID(),
    tab_id: crypto.randomBytes(8).toString("hex"),
    fp_did: "v" + crypto.randomBytes(16).toString("hex"),
    client_id: CLIENT,
    from_app: "gmgn",
    app_ver: APP_VER,
    tz_name: "America_New_York",
    tz_offset: "-18000",
    app_lang: "en-US",
    os: "web",
    uuid: crypto.randomBytes(8).toString("hex")
  };
}

function sendSubscribe(ws, access, visit, target) {
  if (!ws || ws.readyState !== 1 || !target) return;
  const id = String(visit.id || "v").replace(/\W/g, "");
  ws.send(JSON.stringify({
    action: "subscribe",
    channel: "token_page",
    f: "w",
    id: "dash" + id,
    data: [{ chain: target.chain, token_address: target.token }],
    access_token: access
  }));
  ws.send(JSON.stringify({
    action: "subscribe",
    channel: "token_stat",
    f: "w",
    id: "dashstat" + id,
    data: [{ chain: target.chain, addresses: target.token }]
  }));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pool(items, limit, task) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = [];
  const n = Math.max(1, Math.min(limit, items.length));
  for (let i = 0; i < n; i += 1) {
    workers.push((async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await task(items[index], index);
      }
    })());
  }
  await Promise.all(workers);
  return results;
}

function average(values) {
  if (!values.length) return null;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function createDesk() {
  const runtime = new Map();
  const listeners = new Set();
  let viewers = { visiting: null, lurkers: null, traders: null, at: 0, error: "" };
  let target = null;
  let pending = [];
  let running = false;
  let batchRunning = false;
  let lastCreate = null;
  let readChain = Promise.resolve();
  const statCookies = path.join(os.tmpdir(), "gmgn-dash-stat.cookies");

  function emit() {
    const snap = snapshot();
    for (const listener of listeners) listener(snap);
  }

  function walletRuntime(id) {
    if (!runtime.has(id)) {
      runtime.set(id, {
        status: "idle",
        detail: "",
        before: null,
        after: null,
        added: 0,
        loginMs: null,
        increaseMs: null,
        roseAt: 0,
        fellAt: 0,
        subscribedAt: 0,
        openedAt: 0,
        url: "",
        keep: false
      });
    }
    return runtime.get(id);
  }

  function heldSec(visit) {
    if (!visit.roseAt) return 0;
    const end = visit.fellAt > visit.roseAt ? visit.fellAt : Date.now();
    return Math.max(0, Math.round((end - visit.roseAt) / 1000));
  }

  function publicWallet(wallet) {
    const visit = walletRuntime(wallet.id);
    const delta = visit.before == null || visit.after == null ? null : visit.after - visit.before;
    return {
      id: wallet.id,
      address: wallet.address,
      createdAt: wallet.createdAt,
      status: visit.status,
      detail: visit.detail,
      before: visit.before,
      after: visit.after,
      delta,
      added: visit.added || 0,
      loginMs: visit.loginMs,
      increaseMs: visit.increaseMs,
      heldSec: heldSec(visit),
      uptimeSec: visit.openedAt ? Math.round((Date.now() - visit.openedAt) / 1000) : 0,
      url: visit.url
    };
  }

  function performance() {
    const logins = [];
    const rises = [];
    let maxAdded = 0;
    let measured = false;
    for (const visit of runtime.values()) {
      if (visit.loginMs != null) {
        measured = true;
        logins.push(visit.loginMs);
      }
      if (visit.increaseMs != null) rises.push(visit.increaseMs);
      if ((visit.added || 0) > maxAdded) maxAdded = visit.added;
    }
    return {
      createMs: lastCreate ? lastCreate.ms : null,
      createCount: lastCreate ? lastCreate.count : 0,
      loginAvgMs: average(logins),
      loginMinMs: logins.length ? Math.min(...logins) : null,
      loginMaxMs: logins.length ? Math.max(...logins) : null,
      loginCount: logins.length,
      increaseAvgMs: average(rises),
      increaseCount: rises.length,
      maxAddedPerWallet: measured ? maxAdded : null
    };
  }

  function snapshot() {
    const store = readStore();
    const wallets = store.wallets.map(publicWallet).sort((a, b) => {
      const left = Number(String(b.id).replace(/\D/g, "")) || 0;
      const right = Number(String(a.id).replace(/\D/g, "")) || 0;
      return left - right;
    });
    const totals = {
      wallets: wallets.length,
      increasing: wallets.filter((item) => item.status === "increasing").length,
      holding: wallets.filter((item) => item.status === "holding" || item.status === "starting" || item.status === "reconnecting").length,
      flat: wallets.filter((item) => item.status === "flat").length,
      idle: wallets.filter((item) => item.status === "idle" || item.status === "stopped").length,
      errors: wallets.filter((item) => item.status === "error").length,
      queued: pending.length
    };
    return {
      viewers,
      target,
      liveCap: MAX_LIVE,
      running,
      lastCreate,
      metrics: performance(),
      totals,
      wallets
    };
  }

  function readViewers() {
    if (!target) return Promise.resolve(viewers);
    const run = readChain.then(async () => {
      const raw = await curl(statCookies, "https://gmgn.ai/api/v1/token_viewer_stat/" + target.chain + "/" + target.token, null, target.page);
      const json = JSON.parse(raw);
      viewers = {
        visiting: json.data && json.data.visiting_count,
        lurkers: json.data && json.data.lurker_count,
        traders: json.data && json.data.trader_count,
        at: Date.now(),
        error: ""
      };
      return viewers;
    }).catch((error) => {
      viewers = { ...viewers, at: Date.now(), error: error.message || "viewer stat failed" };
      return viewers;
    });
    readChain = run.then(() => {}, () => {});
    return run;
  }

  function generateBatch(count, startId) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(ROOT, "keygen-worker.js"), { workerData: { count, startId } });
      worker.once("message", (wallets) => resolve(wallets));
      worker.once("error", reject);
    });
  }

  async function createWallets(count) {
    const n = Math.max(1, Math.min(MAX_CREATE, Number(count) || 0));
    if (!Number.isFinite(n)) throw new Error("Enter how many wallets to create");
    const started = Date.now();
    const store = readStore();
    const cores = Math.max(1, Math.min(os.cpus().length, n));
    const base = Math.floor(n / cores);
    let extra = n % cores;
    let cursor = store.next;
    const jobs = [];
    for (let i = 0; i < cores; i += 1) {
      const size = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
      if (!size) continue;
      jobs.push(generateBatch(size, cursor));
      cursor += size;
    }
    const groups = await Promise.all(jobs);
    for (const group of groups) {
      for (const wallet of group) {
        store.wallets.push(wallet);
        walletRuntime(wallet.id);
      }
    }
    store.next = cursor;
    writeStore(store);
    lastCreate = { count: n, ms: Date.now() - started };
    emit();
    return lastCreate;
  }

  function keyFor(id) {
    const store = readStore();
    const wallet = store.wallets.find((item) => item.id === id);
    if (!wallet) throw new Error("wallet missing");
    const secret = b58decode(wallet.secret);
    const pair = nacl.sign.keyPair.fromSecretKey(secret);
    return { address: b58encode(pair.publicKey), secretKey: pair.secretKey };
  }

  function liveCount() {
    let n = 0;
    for (const visit of runtime.values()) {
      if (visit.keep) n += 1;
    }
    return n;
  }

  function clearTimers(visit) {
    if (visit.beat) clearInterval(visit.beat);
    if (visit.resub) clearInterval(visit.resub);
    if (visit.refreshTimer) clearTimeout(visit.refreshTimer);
    visit.beat = null;
    visit.resub = null;
    visit.refreshTimer = null;
  }

  function stopVisit(id, status, detail) {
    const visit = runtime.get(id);
    if (!visit) return;
    visit.keep = false;
    clearTimers(visit);
    if (visit.ws) {
      try { visit.ws.close(); } catch (error) { /* already closed */ }
      visit.ws = null;
    }
    visit.status = status || "stopped";
    visit.detail = detail || "";
  }

  function armRefresh(id) {
    const visit = runtime.get(id);
    if (!visit || !visit.tokens) return;
    if (visit.refreshTimer) clearTimeout(visit.refreshTimer);
    const wait = Math.max(60 * 1000, expireMs(visit.tokens.expireAt) - Date.now() - 5 * 60 * 1000);
    visit.refreshTimer = setTimeout(async () => {
      if (!visit.keep) return;
      try {
        const key = keyFor(id);
        visit.status = "reconnecting";
        visit.detail = "Refreshing the login";
        emit();
        if (visit.tokens.refresh) visit.tokens = await refreshAccess(visit.params, visit.cookieFile, visit.tokens.refresh, target.page);
        else visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, target.page);
        if (visit.ws && visit.ws.readyState === 1) sendSubscribe(visit.ws, visit.tokens.access, visit, target);
        armRefresh(id);
      } catch (error) {
        visit.detail = "Login refresh failed. Retrying.";
        setTimeout(() => armRefresh(id), 15000);
        emit();
      }
    }, wait);
  }

  function bindSocket(id) {
    const visit = runtime.get(id);
    if (!visit || !visit.keep || !visit.tokens) return;
    clearTimers(visit);
    if (visit.ws) {
      try { visit.ws.close(); } catch (error) { /* replacing the socket */ }
    }
    const ws = new WebSocket("wss://ws.gmgn.ai/v2/ws?" + new URLSearchParams(visit.params).toString(), {
      headers: { Origin: "https://gmgn.ai", "User-Agent": UA }
    });
    visit.ws = ws;
    visit.srvTs = Date.now();
    ws.addEventListener("open", () => {
      if (!visit.keep) return;
      sendSubscribe(ws, visit.tokens.access, visit, target);
      if (!visit.openedAt) visit.openedAt = Date.now();
      visit.subscribedAt = Date.now();
      if (visit.status !== "increasing") visit.status = "holding";
      visit.detail = "Signed in and connected.";
      emit();
    });
    ws.addEventListener("message", (ev) => {
      try {
        const message = JSON.parse(ev.data);
        const row = message.data && message.data[0];
        if (row && row.server_ts) visit.srvTs = row.server_ts;
      } catch (error) { /* ignore non-json */ }
    });
    ws.addEventListener("close", () => {
      if (!visit.keep || visit.ws !== ws) return;
      visit.status = "reconnecting";
      visit.detail = "Connection dropped. Signing in again.";
      emit();
      setTimeout(() => {
        if (visit.keep) bindSocket(id);
      }, 3000);
    });
    ws.addEventListener("error", () => { /* close follows */ });
    visit.beat = setInterval(() => {
      if (visit.ws && visit.ws.readyState === 1) {
        const now = Date.now();
        visit.ws.send(JSON.stringify({ action: "heartbeat", client_ts: now, srv_ts: visit.srvTs || now }));
      }
    }, 5000);
    visit.resub = setInterval(() => {
      if (visit.ws && visit.ws.readyState === 1 && visit.tokens) sendSubscribe(visit.ws, visit.tokens.access, visit, target);
    }, 12000);
    armRefresh(id);
  }

  async function loginVisit(id) {
    const visit = walletRuntime(id);
    const started = Date.now();
    visit.status = "starting";
    visit.detail = "Signing in with Phantom";
    visit.url = target.page;
    visit.keep = true;
    visit.added = 0;
    visit.increaseMs = null;
    visit.roseAt = 0;
    visit.fellAt = 0;
    emit();
    try {
      if (!visit.params) visit.params = deviceParams();
      visit.cookieFile = path.join(os.tmpdir(), "gmgn-dash-" + id + ".cookies");
      const key = keyFor(id);
      visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, target.page);
      visit.loginMs = Date.now() - started;
      visit.detail = "Logged in";
      emit();
      return true;
    } catch (error) {
      visit.keep = false;
      visit.loginMs = Date.now() - started;
      visit.status = "error";
      visit.detail = error.message || String(error);
      emit();
      return false;
    }
  }

  async function watchOne(id) {
    const visit = runtime.get(id);
    if (!visit || !visit.keep) return;
    const current = await readViewers();
    visit.before = current.visiting;
    visit.after = current.visiting;
    visit.status = "holding";
    visit.detail = "Connected. Watching the viewer count.";
    bindSocket(id);
    const started = Date.now();
    const deadline = started + WATCH_MS;
    while (Date.now() < deadline && visit.keep) {
      await sleep(2000);
      const sample = await readViewers();
      visit.after = sample.visiting;
      if (typeof sample.visiting === "number" && typeof visit.before === "number" && sample.visiting > visit.before) {
        visit.added = sample.visiting - visit.before;
        visit.increaseMs = Date.now() - started;
        visit.roseAt = Date.now();
        visit.fellAt = 0;
        visit.status = "increasing";
        visit.detail = "Added " + visit.added + (visit.added === 1 ? " viewer." : " viewers.");
        emit();
        return;
      }
      emit();
    }
    if (visit.keep && visit.status !== "increasing") {
      visit.added = 0;
      visit.status = "flat";
      visit.detail = "Connected. This wallet did not move the viewer count.";
      emit();
    }
  }

  async function runBatch(ids) {
    batchRunning = true;
    running = true;
    try {
      await readViewers();
      emit();
      await pool(ids, LOGIN_CONCURRENCY, async (id) => loginVisit(id));
      for (const id of ids) {
        const visit = runtime.get(id);
        if (!visit || visit.status === "error") {
          pending = pending.filter((item) => item !== id);
          continue;
        }
        pending = pending.filter((item) => item !== id);
        await watchOne(id);
      }
    } finally {
      batchRunning = false;
      pending = [];
      emit();
    }
  }

  async function watch(url) {
    target = parseTarget(url);
    await readViewers();
    emit();
    return { visiting: viewers.visiting, lurkers: viewers.lurkers, traders: viewers.traders };
  }

  function startVisits(url, count) {
    if (batchRunning) throw new Error("A visit batch is already running");
    target = parseTarget(url);
    const n = Math.max(1, Math.min(MAX_LIVE, Number(count) || 1));
    if (liveCount() + n > MAX_LIVE) throw new Error("Too many visits are already open");
    const store = readStore();
    const busy = new Set(["queued", "starting", "holding", "increasing", "reconnecting"]);
    const available = store.wallets.filter((wallet) => {
      const visit = walletRuntime(wallet.id);
      return !visit.keep && !busy.has(visit.status);
    }).sort((a, b) => b.createdAt - a.createdAt);
    const chosen = available.slice(0, n);
    if (!chosen.length) throw new Error("Create a wallet first. Every wallet is already in a visit.");
    running = true;
    pending = chosen.map((wallet) => wallet.id);
    for (const wallet of chosen) {
      const visit = walletRuntime(wallet.id);
      visit.status = "queued";
      visit.detail = "Waiting to sign in";
      visit.url = target.page;
    }
    emit();
    runBatch(chosen.map((wallet) => wallet.id)).catch((error) => {
      batchRunning = false;
      emit();
    });
    return { queued: chosen.length, liveCap: MAX_LIVE };
  }

  function stopOne(id) {
    pending = pending.filter((item) => item !== id);
    const visit = runtime.get(id);
    if (visit) stopVisit(id, "stopped", "Stopped");
    emit();
  }

  function stopAll() {
    running = false;
    pending = [];
    for (const id of runtime.keys()) {
      const visit = runtime.get(id);
      if (visit.keep || visit.status === "queued" || visit.status === "starting" || visit.status === "holding" || visit.status === "increasing" || visit.status === "reconnecting") {
        stopVisit(id, "stopped", "Stopped");
      }
    }
    emit();
  }

  function markLive(visit, visiting) {
    if (!visit.keep || visit.before == null || typeof visiting !== "number") return;
    if (visit.status === "starting" || visit.status === "queued") return;
    visit.after = visiting;
    if (!visit.added) return;
    const still = visiting >= visit.before + Math.min(visit.added, 1) && visit.ws && visit.ws.readyState === 1;
    if (still) {
      visit.fellAt = 0;
      visit.status = "increasing";
      visit.detail = "Adding " + visit.added + (visit.added === 1 ? " viewer now." : " viewers now.");
    } else if (visit.roseAt) {
      if (!visit.fellAt) visit.fellAt = Date.now();
      visit.status = "flat";
      visit.detail = "Was counted, then the extra viewer dropped.";
    }
  }

  async function classify() {
    if (!target) return;
    const current = await readViewers();
    for (const visit of runtime.values()) {
      if (!visit.keep || !visit.subscribedAt) continue;
      markLive(visit, current.visiting);
    }
    emit();
  }

  setInterval(() => {
    classify().catch(() => {});
  }, 5000);

  return {
    snapshot,
    createWallets,
    watch,
    startVisits,
    stopOne,
    stopAll,
    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot());
      return () => listeners.delete(listener);
    }
  };
}

module.exports = { createDesk, parseTarget, MAX_CREATE, MAX_LIVE };
