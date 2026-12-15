"use strict";

// Wallet keys stay in data/wallets.json. Nothing in this module returns a secret.
// Each visit is a Phantom login on its own token page. The pages share one
// Chrome process and one isolated context each, so hundreds of visits do not
// launch hundreds of browsers. A plain socket is only counted for about half
// a minute, so the token page itself stays open and keeps its own heartbeat.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, execFileSync, spawn } = require("child_process");
const os = require("os");
const { Worker } = require("worker_threads");
const nacl = require("./vendor/nacl.min.js");

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const STORE_PATH = path.join(DATA_DIR, "wallets.json");
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const CLIENT = "gmgn_web_20261214-1896-465c7db7";
const APP_VER = "20261214-1896-465c7db7";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const MAX_CREATE = 1000;
const MAX_LIVE = 300;
const WATCH_MS = 20000;
const LOGIN_SLOTS = 4;
const VISIT_SLOTS = 4;
const BROWSER_PORT = 9711;
const BROWSER_PROFILE = path.join(os.tmpdir(), "gmgn-shared-browser");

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

function curl(cookieFile, url, body, referer, wantDate) {
  const headerFile = wantDate ? path.join(os.tmpdir(), "gmgn-dash-date-" + crypto.randomBytes(6).toString("hex") + ".txt") : "";
  const args = ["-sS", "--max-time", "25", "-b", cookieFile, "-c", cookieFile, "-A", UA, "-H", "origin: https://gmgn.ai", "-H", "referer: " + (referer || "https://gmgn.ai/")];
  if (headerFile) args.push("-D", headerFile);
  if (body) {
    const file = path.join(os.tmpdir(), "gmgn-dash-body-" + path.basename(cookieFile) + ".json");
    fs.writeFileSync(file, body);
    args.push("-H", "content-type: application/json", "--data-binary", "@" + file);
  }
  args.push(url);
  return new Promise((resolve, reject) => {
    execFile("curl.exe", args, { encoding: "utf8", timeout: 30000 }, (error, stdout) => {
      let date = "";
      if (headerFile) {
        try {
          const headers = fs.readFileSync(headerFile, "utf8");
          const match = headers.match(/^date:\s*(.+)$/im);
          date = match ? match[1].trim() : "";
        } catch (readError) { /* the body still decides the login */ }
        fs.unlink(headerFile, () => {});
      }
      if (error) reject(error);
      else if (wantDate) resolve({ body: stdout, date });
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

let clockOffset = 0;

function noteServerDate(date) {
  const server = Date.parse(date);
  if (!Number.isNaN(server)) clockOffset = server - Date.now();
}

function serverNow() {
  return Date.now() + clockOffset;
}

function expireMs(expireAt) {
  if (!expireAt) return serverNow() + 25 * 60 * 1000;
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
  const nonceReply = await curl(
    cookieFile,
    "https://gmgn.ai/account/login/get_nonce?" + query + "&" + new URLSearchParams({ address: key.address, wallet_type: "Phantom" }).toString(),
    null,
    referer,
    true
  );
  noteServerDate(nonceReply.date);
  const nonceJson = JSON.parse(nonceReply.body);
  const nonce = nonceJson.data && nonceJson.data.nonce;
  if (!nonce) throw new Error("nonce " + (nonceJson.message || nonceJson.code));
  // This PC's clock can run hours ahead of GMGN. A future Issued At is rejected as an invalid login message.
  const stamped = nonceReply.date ? new Date(nonceReply.date) : new Date();
  const issued = Number.isNaN(stamped.getTime()) ? new Date() : stamped;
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

function killPid(pid) {
  if (!pid) return;
  try {
    execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch (error) { /* already gone */ }
}

const browser = {
  pid: 0,
  cdp: null,
  starting: null,
  headless: false,
  generation: 0
};

function browserArgs() {
  const args = [
    "--remote-debugging-port=" + BROWSER_PORT,
    "--user-data-dir=" + BROWSER_PROFILE,
    "--disable-gpu",
    "--disable-extensions",
    "--disable-sync",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=Translate,MediaRouter",
    "--blink-settings=imagesEnabled=false",
    "--disk-cache-size=1",
    "--media-cache-size=1",
    "--disable-component-update",
    "--window-size=360,240",
    "about:blank"
  ];
  if (browser.headless) args.unshift("--headless=new");
  else args.push("--window-position=-2400,-2400");
  return args;
}

function shutdownBrowser() {
  browser.generation += 1;
  const pid = browser.pid;
  browser.pid = 0;
  browser.starting = null;
  if (browser.cdp && browser.cdp.ws) {
    try { browser.cdp.ws.close(); } catch (error) { /* already closed */ }
  }
  browser.cdp = null;
  killPid(pid);
}

async function waitForBrowser() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const version = await fetch("http://127.0.0.1:" + BROWSER_PORT + "/json/version").then((response) => response.json());
      if (version.webSocketDebuggerUrl) return version;
    } catch (error) { /* still starting */ }
    await sleep(250);
  }
  throw new Error("shared browser did not start");
}

async function ensureBrowser() {
  if (browser.cdp && browser.cdp.ws && browser.cdp.ws.readyState === 1) return browser;
  if (browser.starting) return browser.starting;
  const generation = browser.generation;
  browser.starting = (async () => {
    let version = null;
    try {
      const response = await fetch("http://127.0.0.1:" + BROWSER_PORT + "/json/version");
      if (response.ok) version = await response.json();
    } catch (error) { /* this server is the one that will start Chrome */ }
    if (!version || !version.webSocketDebuggerUrl) {
      fs.mkdirSync(BROWSER_PROFILE, { recursive: true });
      const chrome = spawn(CHROME, browserArgs(), { detached: true, stdio: "ignore" });
      chrome.unref();
      if (generation !== browser.generation) {
        killPid(chrome.pid);
        throw new Error("browser replaced");
      }
      browser.pid = chrome.pid;
      version = await waitForBrowser();
    }
    if (generation !== browser.generation) throw new Error("browser replaced");
    browser.cdp = await connectCdp(version.webSocketDebuggerUrl);
    if (generation === browser.generation) browser.starting = null;
    return browser;
  })().catch((error) => {
    if (generation === browser.generation) {
      browser.starting = null;
      shutdownBrowser();
    }
    throw error;
  });
  return browser.starting;
}

async function openIsolatedPage(pageUrl, params) {
  const shared = await ensureBrowser();
  const created = await shared.cdp.call("Target.createBrowserContext", {});
  const target = await shared.cdp.call("Target.createTarget", {
    url: "about:blank",
    browserContextId: created.browserContextId,
    width: 360,
    height: 240
  });
  let tab = null;
  for (let i = 0; i < 30; i += 1) {
    const list = await fetch("http://127.0.0.1:" + BROWSER_PORT + "/json/list").then((response) => response.json());
    tab = list.find((item) => item.id === target.targetId && item.webSocketDebuggerUrl);
    if (tab) break;
    await sleep(200);
  }
  if (!tab) throw new Error("token page did not open");
  const page = await connectCdp(tab.webSocketDebuggerUrl);
  try {
    await page.call("Network.enable");
    await page.call("Network.setBlockedURLs", {
      urls: ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.svg", "*.ico", "*.woff", "*.woff2", "*.ttf", "*.mp4", "*.webm"]
    });
  } catch (error) { /* the page still loads without the block list */ }
  if (params && params.device_id && params.fp_did) {
    try {
      await page.call("Page.enable");
      await page.call("Page.addScriptToEvaluateOnNewDocument", {
        source: "(()=>{const device=" + JSON.stringify(params.device_id) + ";const fp=" + JSON.stringify(params.fp_did) + ";const set=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key==='key_device_id')return set.call(this,key,device);if(key==='key_fp_did')return set.call(this,key,fp);return set.call(this,key,value);};try{localStorage.setItem('key_device_id',device);localStorage.setItem('key_fp_did',fp);}catch(e){}})()"
      });
    } catch (error) { /* the page will create its own ids and the visit will sign in again */ }
  }
  await page.call("Page.navigate", { url: pageUrl });
  return { page, contextId: created.browserContextId, targetId: target.targetId };
}

let trimQueued = false;
let lastTrim = 0;

function trimSettledBrowser() {
  if (trimQueued) return Promise.resolve(false);
  trimQueued = true;
  const command = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class WorkingSetCap { [DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool SetProcessWorkingSetSize(IntPtr hProcess, IntPtr dwMinimumWorkingSetSize, IntPtr dwMaximumWorkingSetSize); }'",
    "$min = [IntPtr]30MB; $max = [IntPtr]120MB",
    "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" | Where-Object { $_.CommandLine -like '*gmgn-shared-browser*' } | ForEach-Object {",
    "  $proc = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue",
    "  if ($proc -and $proc.WorkingSet64 -gt 120MB) { [WorkingSetCap]::SetProcessWorkingSetSize($proc.Handle, $min, $max) | Out-Null }",
    "}"
  ].join("; ");
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-Command", command], { timeout: 30000, windowsHide: true }, () => {
      trimQueued = false;
      lastTrim = Date.now();
      resolve(true);
    });
  });
}

async function closeContext(contextId) {
  if (!contextId || !browser.cdp) return;
  try {
    await browser.cdp.call("Target.disposeBrowserContext", { browserContextId: contextId });
  } catch (error) { /* context already gone */ }
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    let seq = 1;
    ws.addEventListener("open", () => {
      resolve({
        ws,
        call(method, params) {
          const id = seq++;
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error("cdp " + method));
            }, 20000);
            pending.set(id, { res, rej, timer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        }
      });
    });
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (error) { return; }
      const item = pending.get(msg.id);
      if (!item) return;
      clearTimeout(item.timer);
      pending.delete(msg.id);
      if (msg.error) item.rej(new Error(msg.error.message));
      else item.res(msg.result);
    });
    ws.addEventListener("error", () => reject(new Error("cdp socket")));
  });
}

async function waitForTab(port) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await fetch("http://127.0.0.1:" + port + "/json/list").then((response) => response.json());
      const tab = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl && /gmgn\.ai/.test(item.url || ""));
      if (tab) return tab;
    } catch (error) { /* page still starting */ }
    await sleep(500);
  }
  throw new Error("token page did not open");
}

async function pageValue(cdp, expression, awaitPromise) {
  const result = await cdp.call("Runtime.evaluate", {
    expression,
    awaitPromise: !!awaitPromise,
    returnByValue: true
  });
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails;
    const text = (detail.exception && (detail.exception.description || detail.exception.value)) || detail.text;
    throw new Error(text || "page error");
  }
  return result.result && result.result.value;
}

async function waitForIds(cdp) {
  let last = "not ready";
  for (let i = 0; i < 60; i += 1) {
    try {
      const value = await pageValue(cdp, "({href:location.href,device:localStorage.getItem('key_device_id'),fp:localStorage.getItem('key_fp_did'),tab:window.tabId||''})");
      if (value && value.device && value.fp) return value;
      last = (value && value.href) || "no ids";
    } catch (error) {
      last = error.message || String(error);
    }
    await sleep(200);
  }
  throw new Error("page ids missing: " + last);
}

async function attachLogin(cdp, session, pageTarget) {
  const expression = `(async()=>{const access=${JSON.stringify(session.access)};const address=${JSON.stringify(session.address)};const token=${JSON.stringify(pageTarget.token)};const chain=${JSON.stringify(pageTarget.chain)};try{const chunk=window.webpackChunk_N_E;if(!chunk)return {ready:0,why:"nochunk"};if(!window.__dashReq){chunk.push([[Date.now()],{},(r)=>{window.__dashReq=r;}]);}const req=window.__dashReq;if(typeof req!=="function")return {ready:0,why:"noreq"};let mgrMod,sockMod;try{mgrMod=req(133226);}catch(e){return {ready:0,why:"mgr"};}if(!mgrMod||!mgrMod.A)return {ready:0,why:"shape"};const mgr=mgrMod.A.getIns();mgr.setTokens({address,access_token:access},"sol");mgr.setTokens({address,access_token:access},"eth");if(!window.__dashSock){window.__dashSock=function(r){function pick(exp){const list=[exp];if(exp&&typeof exp==="object")for(const k of Object.keys(exp))list.push(exp[k]);for(const v of list){if(v&&typeof v.getQuotationSocketMgr==="function"){const live=v.getQuotationSocketMgr();if(live)return live;}}return null;}const ids=["915366","550480","423645"];if(window.__dashSockId)ids.unshift(window.__dashSockId);for(const id of ids){try{const live=pick(r(id));if(live){window.__dashSockId=id;return live;}}catch(e){}}if(!window.__dashSockScan&&r.m){window.__dashSockScan=1;for(const id of Object.keys(r.m)){let src="";try{src=Function.prototype.toString.call(r.m[id]);}catch(e){continue;}if(src.indexOf("getQuotationSocketMgr:()=>")===-1)continue;try{const live=pick(r(id));if(live){window.__dashSockId=id;return live;}}catch(e){}}}return null;};}const sock=window.__dashSock(req);const socket=sock&&sock.webSocket;if(!socket||socket.readyState!==1)return {ready:0,why:socket?"state"+socket.readyState:"sock"};socket.send(JSON.stringify({action:"subscribe",channel:"token_page",f:"w",id:"dash${session.slot}",data:[{chain,token_address:token}],access_token:access}));if(!window.__dashBeat){window.__dashBeat=setInterval(()=>{try{const live=window.__dashSock(window.__dashReq);const ws=live&&live.webSocket;const atom=window.__dashReq(133226).A.getIns()._impl.getTokenAtom();const next=(atom.sol&&atom.sol.access_token)||(atom.eth&&atom.eth.access_token)||access;if(ws&&ws.readyState===1&&next)ws.send(JSON.stringify({action:"subscribe",channel:"token_page",f:"w",id:"dash${session.slot}",data:[{chain,token_address:token}],access_token:next}));}catch(e){}},15000);}return {ready:1};}catch(e){return {ready:0,why:String(e&&e.message||e).slice(0,80)};}})()`;
  let last = null;
  for (let i = 0; i < 40; i += 1) {
    try {
      last = await pageValue(cdp, expression, true);
      if (last && last.ready === 1) return last;
    } catch (error) {
      last = { error: error.message };
    }
    await sleep(400);
  }
  throw new Error("page socket " + JSON.stringify(last));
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
  let loginRunning = false;
  let urlMoving = false;
  let lastCreate = null;
  let lastLoginBatch = null;
  let lastVisitBatch = null;
  let stampQueued = false;
  let readChain = Promise.resolve();
  let maxViewers = null;
  let ramBusy = false;
  let ram = { totalMb: null, chromeMb: null, nodeMb: null, perVisitMb: null, visits: 0, at: 0, cpuPct: null, ramPct: null };
  let lastCpu = null;
  let autoTimer = null;
  const auto = {
    on: false,
    min: 10,
    max: 30,
    intervalSec: 30,
    target: null,
    nextAt: 0,
    detail: "Auto mode is off.",
    armedFrom: null,
    armedAt: 0,
    waited: false
  };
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
        keep: false,
        contextId: "",
        targetId: ""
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
      holding: wallets.filter((item) => item.status === "holding" || item.status === "starting" || item.status === "reconnecting" || item.status === "loggingin").length,
      flat: wallets.filter((item) => item.status === "flat").length,
      idle: wallets.filter((item) => item.status === "idle" || item.status === "stopped").length,
      errors: wallets.filter((item) => item.status === "error").length,
      queued: pending.length,
      loggedIn: wallets.filter((item) => item.status === "loggedin").length,
      loggingIn: wallets.filter((item) => item.status === "loggingin").length
    };
    return {
      viewers,
      target,
      liveCap: MAX_LIVE,
      running,
      loginRunning,
      batchRunning,
      lastCreate,
      batches: { login: lastLoginBatch, visit: lastVisitBatch },
      auto: {
        on: auto.on,
        min: auto.min,
        max: auto.max,
        intervalSec: auto.intervalSec,
        target: auto.target,
        nextSec: auto.nextAt ? Math.max(0, Math.ceil((auto.nextAt - Date.now()) / 1000)) : 0,
        detail: auto.detail
      },
      metrics: performance(),
      ram,
      totals,
      wallets
    };
  }

  function hostLoad() {
    const list = os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of list) {
      const times = cpu.times;
      total += times.user + times.nice + times.sys + times.idle + times.irq;
      idle += times.idle;
    }
    let cpuPct = ram.cpuPct;
    if (lastCpu && total > lastCpu.total) {
      cpuPct = Math.round((1 - (idle - lastCpu.idle) / (total - lastCpu.total)) * 100);
      if (cpuPct < 0) cpuPct = 0;
      if (cpuPct > 100) cpuPct = 100;
    }
    lastCpu = { idle, total };
    return { cpuPct, ramPct: Math.round((1 - os.freemem() / os.totalmem()) * 100) };
  }

  function sampleRam() {
    const host = hostLoad();
    ram = { ...ram, cpuPct: host.cpuPct, ramPct: host.ramPct };
    if (ramBusy) return Promise.resolve(ram);
    ramBusy = true;
    const nodeMb = process.memoryUsage().rss / 1048576;
    const command = [
      "$sum = 0",
      "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" | Where-Object { $_.CommandLine -like '*gmgn-shared-browser*' } | ForEach-Object {",
      "  $proc = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue",
      "  if ($proc) { $sum += $proc.WorkingSet64 }",
      "}",
      "[math]::Round($sum / 1MB, 1)"
    ].join("; ");
    return new Promise((resolve) => {
      execFile("powershell.exe", ["-NoProfile", "-Command", command], { timeout: 20000, windowsHide: true }, (error, stdout) => {
        ramBusy = false;
        const chromeMb = error ? (ram.chromeMb || 0) : (Number(String(stdout).trim()) || 0);
        const visits = liveCount();
        const totalMb = nodeMb + chromeMb;
        ram = {
          totalMb: Math.round(totalMb * 10) / 10,
          chromeMb: Math.round(chromeMb * 10) / 10,
          nodeMb: Math.round(nodeMb * 10) / 10,
          perVisitMb: visits ? Math.round((totalMb / visits) * 10) / 10 : null,
          visits,
          at: Date.now(),
          cpuPct: host.cpuPct,
          ramPct: host.ramPct
        };
        resolve(ram);
      });
    });
  }

  function clearViewers() {
    maxViewers = null;
    viewers = { visiting: null, lurkers: null, traders: null, max: null, at: 0, error: "" };
  }

  function adoptTarget(next) {
    const same = !!(next && target && target.page === next.page);
    target = next;
    if (!same) clearViewers();
    return same;
  }

  function readViewers() {
    if (!target) return Promise.resolve(viewers);
    const page = target.page;
    const chain = target.chain;
    const token = target.token;
    const run = readChain.then(async () => {
      if (!target || target.page !== page) return viewers;
      const raw = await curl(statCookies, "https://gmgn.ai/api/v1/token_viewer_stat/" + chain + "/" + token, null, page);
      if (!target || target.page !== page) return viewers;
      const json = JSON.parse(raw);
      const visiting = json.data && json.data.visiting_count;
      if (typeof visiting === "number" && (maxViewers == null || visiting > maxViewers)) maxViewers = visiting;
      viewers = {
        visiting,
        lurkers: json.data && json.data.lurker_count,
        traders: json.data && json.data.trader_count,
        max: maxViewers,
        at: Date.now(),
        error: ""
      };
      return viewers;
    }).catch((error) => {
      if (!target || target.page !== page) return viewers;
      viewers = { ...viewers, max: maxViewers, at: Date.now(), error: error.message || "viewer stat failed" };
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

  function sessionReady(visit) {
    return !!(visit && visit.tokens && visit.tokens.access && visit.params && visit.params.device_id && visit.params.fp_did && expireMs(visit.tokens.expireAt) > serverNow() + 60000);
  }

  function stopVisit(id, status, detail) {
    const visit = runtime.get(id);
    if (!visit) return;
    visit.loginWant = false;
    visit.keep = false;
    visit.alive = false;
    clearTimers(visit);
    if (visit.cdp && visit.cdp.ws) {
      try { visit.cdp.ws.close(); } catch (error) { /* already closed */ }
    }
    visit.cdp = null;
    const contextId = visit.contextId;
    visit.contextId = "";
    visit.targetId = "";
    visit.pid = 0;
    closeContext(contextId);
    if (status === "error") {
      visit.status = "error";
      visit.detail = detail || "Visit failed";
    } else if (sessionReady(visit)) {
      visit.status = "loggedin";
      visit.detail = "Signed in. Start a visit when you want the page open.";
      armRefresh(id);
    } else {
      visit.status = status || "stopped";
      visit.detail = detail || "";
    }
    if (!liveCount() && !batchRunning) shutdownBrowser();
  }

  function armRefresh(id) {
    const visit = runtime.get(id);
    if (!visit || !visit.tokens) return;
    if (visit.refreshTimer) clearTimeout(visit.refreshTimer);
    const wait = Math.max(60 * 1000, expireMs(visit.tokens.expireAt) - serverNow() - 5 * 60 * 1000);
    visit.refreshTimer = setTimeout(async () => {
      if (!visit.keep && visit.status !== "loggedin") return;
      const pageOpen = visit.keep;
      try {
        const key = keyFor(id);
        const referer = target ? target.page : "https://gmgn.ai/";
        if (pageOpen) {
          visit.status = "reconnecting";
          visit.detail = "Refreshing the login";
          emit();
        }
        if (visit.tokens.refresh) visit.tokens = await refreshAccess(visit.params, visit.cookieFile, visit.tokens.refresh, referer);
        else visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, referer);
        if (pageOpen && visit.cdp && target) await attachLogin(visit.cdp, { access: visit.tokens.access, address: key.address, slot: id }, target);
        if (visit.status === "reconnecting") visit.status = visit.added ? "increasing" : "holding";
        if (!pageOpen && visit.loginWant !== false) {
          visit.status = "loggedin";
          visit.detail = "Signed in. Start a visit when you want the page open.";
        }
        armRefresh(id);
      } catch (error) {
        visit.detail = "Login refresh failed. Retrying.";
        setTimeout(() => armRefresh(id), 15000);
        emit();
      }
    }, wait);
  }

  async function openCountedPage(id, allowHeadedRetry) {
    const visit = walletRuntime(id);
    const started = Date.now();
    visit.status = "starting";
    visit.url = target.page;
    visit.keep = true;
    visit.alive = false;
    visit.added = 0;
    visit.increaseMs = null;
    visit.roseAt = 0;
    visit.fellAt = 0;
    visit.openedAt = Date.now();
    visit.contextId = "";
    visit.targetId = "";
    const prepared = sessionReady(visit);
    visit.detail = prepared ? "Opening the token page with the saved login" : "Opening the token page";
    emit();
    try {
      const surface = await openIsolatedPage(target.page, prepared ? visit.params : null);
      if (!visit.keep) {
        closeContext(surface.contextId);
        try { surface.page.ws.close(); } catch (error) { /* stopped while opening */ }
        return;
      }
      visit.cdp = surface.page;
      visit.contextId = surface.contextId;
      visit.targetId = surface.targetId;
      const ids = await waitForIds(surface.page);
      if (!visit.keep) return;
      const sameSession = prepared && ids.device === visit.params.device_id && ids.fp === visit.params.fp_did;
      visit.cookieFile = visit.cookieFile || path.join(os.tmpdir(), "gmgn-dash-" + id + ".cookies");
      const key = keyFor(id);
      if (!sameSession) {
        visit.params = {
          device_id: ids.device,
          tab_id: ids.tab || crypto.randomBytes(8).toString("hex"),
          fp_did: ids.fp,
          client_id: CLIENT,
          from_app: "gmgn",
          app_ver: APP_VER,
          tz_name: "America_New_York",
          tz_offset: "-18000",
          app_lang: "en-US",
          os: "web",
          uuid: crypto.randomBytes(8).toString("hex")
        };
        visit.detail = "Signing in with Phantom";
        emit();
        const loginStarted = Date.now();
        visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, target.page);
        visit.loginMs = Date.now() - loginStarted;
      } else {
        visit.detail = "Using the saved login";
        emit();
      }
      if (!visit.keep) return;
      await attachLogin(visit.cdp, { access: visit.tokens.access, address: key.address, slot: id }, target);
      visit.visitMs = Date.now() - started;
      visit.alive = true;
      visit.subscribedAt = Date.now();
      visit.status = "holding";
      visit.detail = sameSession ? "Saved login is on the page." : "Signed in on the page.";
      armRefresh(id);
      queueStamp();
      emit();
    } catch (error) {
      if (!visit.keep) return;
      const message = error.message || String(error);
      if (allowHeadedRetry !== false && browser.headless && /page ids missing|token page did not open|shared browser/.test(message) && liveCount() <= 1) {
        browser.headless = false;
        stopVisit(id, "starting", "Opening a visible page");
        visit.keep = true;
        return openCountedPage(id, false);
      }
      console.error("visit " + id + " " + message.slice(0, 180));
      stopVisit(id, "error", message);
      visit.loginMs = visit.loginMs || (Date.now() - started);
      emit();
    }
  }

  async function runBatch(ids) {
    batchRunning = true;
    running = true;
    try {
      const baseline = await readViewers();
      if (typeof baseline.visiting === "number" && (maxViewers == null || baseline.visiting > maxViewers)) {
        maxViewers = baseline.visiting;
      }
      if (viewers) viewers.max = maxViewers;
      emit();
      const batchStarted = Date.now();
      await pool(ids, VISIT_SLOTS, async (id) => {
        pending = pending.filter((item) => item !== id);
        let timer;
        let finished = false;
        try {
          await Promise.race([
            openCountedPage(id, true).finally(() => { finished = true; }),
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                if (!finished) reject(new Error("visit timed out"));
              }, 60000);
            })
          ]);
        } catch (error) {
          const visit = walletRuntime(id);
          if (visit.keep) stopVisit(id, "error", error.message || "Visit timed out");
        } finally {
          clearTimeout(timer);
        }
      });
      const times = ids.map((id) => walletRuntime(id).visitMs).filter((ms) => ms != null);
      lastVisitBatch = { count: times.length, asked: ids.length, ms: Date.now() - batchStarted, avgMs: average(times) };
    } finally {
      batchRunning = false;
      pending = [];
      emit();
      trimSettledBrowser().catch(() => {});
    }
  }

  async function moveVisit(id, pageTarget) {
    const visit = walletRuntime(id);
    if (!visit.keep || !visit.cdp) return;
    const started = Date.now();
    visit.status = "starting";
    visit.url = pageTarget.page;
    visit.alive = false;
    visit.added = 0;
    visit.increaseMs = null;
    visit.roseAt = 0;
    visit.fellAt = 0;
    visit.before = null;
    visit.after = null;
    visit.detail = "Opening the updated url";
    emit();
    try {
      await visit.cdp.call("Page.navigate", { url: pageTarget.page });
      if (!visit.keep) return;
      const ids = await waitForIds(visit.cdp);
      if (!visit.keep) return;
      const prepared = sessionReady(visit);
      const sameSession = prepared && ids.device === visit.params.device_id && ids.fp === visit.params.fp_did;
      visit.cookieFile = visit.cookieFile || path.join(os.tmpdir(), "gmgn-dash-" + id + ".cookies");
      const key = keyFor(id);
      if (!sameSession) {
        visit.params = {
          device_id: ids.device,
          tab_id: ids.tab || crypto.randomBytes(8).toString("hex"),
          fp_did: ids.fp,
          client_id: CLIENT,
          from_app: "gmgn",
          app_ver: APP_VER,
          tz_name: "America_New_York",
          tz_offset: "-18000",
          app_lang: "en-US",
          os: "web",
          uuid: crypto.randomBytes(8).toString("hex")
        };
        visit.detail = "Signing in with Phantom";
        emit();
        const loginStarted = Date.now();
        visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, pageTarget.page);
        visit.loginMs = Date.now() - loginStarted;
      }
      if (!visit.keep) return;
      await attachLogin(visit.cdp, { access: visit.tokens.access, address: key.address, slot: id }, pageTarget);
      visit.visitMs = Date.now() - started;
      visit.alive = true;
      visit.subscribedAt = Date.now();
      visit.openedAt = Date.now();
      visit.status = "holding";
      visit.detail = sameSession ? "Saved login is on the updated url." : "Signed in on the updated url.";
      armRefresh(id);
      queueStamp();
      emit();
    } catch (error) {
      if (!visit.keep) return;
      console.error("visit " + id + " " + (error.message || String(error)).slice(0, 180));
      stopVisit(id, "error", error.message || "Could not open the updated url");
      emit();
    }
  }

  async function watch(url, movePages) {
    const next = parseTarget(url);
    if (movePages && (batchRunning || loginRunning || urlMoving)) {
      throw new Error("Wait until the current pages finish, then set the url.");
    }
    const same = adoptTarget(next);
    const ids = [];
    if (movePages && !same) {
      for (const [id, visit] of runtime) {
        if (visit.keep && visit.cdp) ids.push(id);
      }
    }
    if (ids.length) {
      urlMoving = true;
      pool(ids, VISIT_SLOTS, (id) => moveVisit(id, next)).catch(() => {}).finally(() => {
        urlMoving = false;
        emit();
      });
    }
    readViewers().then(() => emit()).catch(() => emit());
    emit();
    return {
      visiting: viewers.visiting,
      lurkers: viewers.lurkers,
      traders: viewers.traders,
      page: next.page,
      moving: ids.length
    };
  }

  async function loginOne(id) {
    const visit = walletRuntime(id);
    if (!visit.loginWant) return;
    const started = Date.now();
    visit.status = "loggingin";
    visit.detail = "Signing in with Phantom";
    emit();
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!visit.loginWant) return;
      try {
        const key = keyFor(id);
        if (!visit.params || !visit.params.device_id || !visit.params.fp_did) visit.params = deviceParams();
        visit.cookieFile = visit.cookieFile || path.join(os.tmpdir(), "gmgn-dash-" + id + ".cookies");
        const referer = target ? target.page : "https://gmgn.ai/";
        visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, referer);
        visit.loginMs = Date.now() - started;
        if (!visit.loginWant) return;
        visit.status = "loggedin";
        visit.detail = "Signed in. Start a visit when you want the page open.";
        armRefresh(id);
        emit();
        return;
      } catch (error) {
        lastError = error;
        const message = error.message || String(error);
        if (attempt === 2 || !/JSON|DOCTYPE|timed out|timeout|curl|ECONN|429|403|502|503/.test(message)) break;
        await sleep(1000 * (attempt + 1));
      }
    }
    if (!visit.loginWant) return;
    visit.status = "error";
    visit.detail = (lastError && lastError.message) || "login failed";
    visit.loginMs = Date.now() - started;
    emit();
  }

  function startLogins(url, count) {
    if (loginRunning) throw new Error("A login batch is already running");
    if (url) adoptTarget(parseTarget(url));
    const n = Math.max(1, Math.min(MAX_LIVE, Number(count) || 1));
    const store = readStore();
    const busy = new Set(["queued", "starting", "holding", "increasing", "reconnecting", "loggingin"]);
    const available = store.wallets.filter((wallet) => {
      const visit = walletRuntime(wallet.id);
      return !visit.keep && !busy.has(visit.status) && !sessionReady(visit) && !/locked/i.test(visit.detail || "");
    }).sort((a, b) => b.createdAt - a.createdAt);
    const chosen = available.slice(0, n);
    if (!chosen.length) throw new Error("Create a wallet first, or every wallet is already signed in.");
    loginRunning = true;
    for (const wallet of chosen) {
      const visit = walletRuntime(wallet.id);
      visit.loginWant = true;
      visit.status = "loggingin";
      visit.detail = "Waiting to sign in";
      visit.url = target ? target.page : "";
    }
    emit();
    const batchStarted = Date.now();
    const ids = chosen.map((wallet) => wallet.id);
    pool(ids, LOGIN_SLOTS, (id) => loginOne(id)).catch(() => {}).finally(() => {
      const ok = ids.filter((id) => walletRuntime(id).status === "loggedin").length;
      lastLoginBatch = { count: ok, asked: ids.length, ms: Date.now() - batchStarted };
      loginRunning = false;
      emit();
    });
    return { queued: chosen.length };
  }

  function startVisits(url, count) {
    if (batchRunning) throw new Error("A visit batch is already running");
    if (urlMoving) throw new Error("Pages are moving to the new url.");
    adoptTarget(parseTarget(url));
    const n = Math.max(1, Math.min(MAX_LIVE, Number(count) || 1));
    if (liveCount() + n > MAX_LIVE) throw new Error("Too many visits are already open");
    const store = readStore();
    const busy = new Set(["queued", "starting", "holding", "increasing", "reconnecting", "loggingin"]);
    const available = store.wallets.filter((wallet) => {
      const visit = walletRuntime(wallet.id);
      return !visit.keep && !busy.has(visit.status);
    }).sort((a, b) => b.createdAt - a.createdAt);
    const ready = available.filter((wallet) => sessionReady(walletRuntime(wallet.id)));
    const rest = available.filter((wallet) => !sessionReady(walletRuntime(wallet.id)));
    const chosen = ready.concat(rest).slice(0, n);
    if (!chosen.length) throw new Error("Create a wallet first. Every wallet is already in a visit.");
    const signedIn = chosen.filter((wallet) => sessionReady(walletRuntime(wallet.id))).length;
    running = true;
    pending = chosen.map((wallet) => wallet.id);
    for (const wallet of chosen) {
      const visit = walletRuntime(wallet.id);
      visit.status = "queued";
      visit.detail = sessionReady(visit) ? "Waiting to open the page" : "Waiting to sign in";
      visit.url = target.page;
    }
    emit();
    runBatch(chosen.map((wallet) => wallet.id)).catch((error) => {
      batchRunning = false;
      emit();
    });
    return { queued: chosen.length, signedIn, liveCap: MAX_LIVE };
  }

  function stopOne(id) {
    pending = pending.filter((item) => item !== id);
    const visit = runtime.get(id);
    if (!visit) return;
    if (!visit.keep && (visit.status === "loggedin" || visit.status === "loggingin")) {
      visit.loginWant = false;
      visit.tokens = null;
      clearTimers(visit);
      visit.status = "idle";
      visit.detail = "";
      emit();
      return;
    }
    stopVisit(id, "stopped", "Stopped");
    emit();
  }

  function stopAll() {
    auto.on = false;
    auto.target = null;
    auto.nextAt = 0;
    auto.detail = "Auto mode is off.";
      auto.armedFrom = null;
      auto.waited = false;
      if (autoTimer) clearTimeout(autoTimer);
    autoTimer = null;
    running = false;
    loginRunning = false;
    pending = [];
    target = null;
    clearViewers();
    for (const id of runtime.keys()) {
      const visit = runtime.get(id);
      if (visit.status === "loggingin" && !visit.keep) {
        visit.loginWant = false;
        visit.tokens = null;
        clearTimers(visit);
        visit.status = "stopped";
        visit.detail = "Login cancelled";
        continue;
      }
      if (visit.keep || visit.status === "queued" || visit.status === "starting" || visit.status === "holding" || visit.status === "increasing" || visit.status === "reconnecting") {
        stopVisit(id, "stopped", "Stopped");
      }
    }
    emit();
  }

  function queueStamp() {
    if (stampQueued) return;
    stampQueued = true;
    setTimeout(() => {
      stampQueued = false;
      const waiting = [...runtime.values()].filter((visit) => visit.keep && visit.subscribedAt && visit.before == null);
      if (!waiting.length) return;
      readViewers().then((sample) => {
        for (const visit of waiting) {
          if (visit.before != null) continue;
          visit.before = sample.visiting;
          visit.after = sample.visiting;
        }
        emit();
      }).catch(() => {});
    }, 250);
  }

  function markLive(visit, visiting) {
    if (!visit.keep || visit.before == null || typeof visiting !== "number") return;
    if (visit.status === "starting" || visit.status === "queued") return;
    visit.after = visiting;
    if (!visit.added) {
      if (visiting > visit.before) {
        visit.added = 1;
        visit.increaseMs = visit.subscribedAt ? Date.now() - visit.subscribedAt : null;
        visit.roseAt = Date.now();
        visit.fellAt = 0;
        visit.status = "increasing";
        visit.detail = "Added 1 viewer.";
      } else if (visit.subscribedAt && Date.now() - visit.subscribedAt > WATCH_MS && visit.status === "holding") {
        visit.status = "flat";
        visit.detail = "Page is open. This wallet did not move the viewer count.";
      }
      return;
    }
    const still = visiting >= visit.before + Math.min(visit.added, 1) && visit.alive && visit.targetId;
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
    sampleRam().then(() => emit()).catch(() => {});
    const opening = [...runtime.values()].some((visit) => (
      visit.status === "starting" || visit.status === "queued" || visit.status === "holding" || visit.status === "reconnecting"
    ));
    if (!opening && liveCount() > 0 && Date.now() - lastTrim > 45000) {
      trimSettledBrowser().catch(() => {});
    }
  }, 4000);
  sampleRam().then(() => emit()).catch(() => {});

  function shuffle(list) {
    const copy = list.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const swap = copy[i];
      copy[i] = copy[j];
      copy[j] = swap;
    }
    return copy;
  }

  function openVisitIds() {
    const ids = [];
    for (const [id, visit] of runtime) {
      if (visit.keep && (visit.status === "increasing" || visit.status === "flat" || visit.status === "holding")) ids.push(id);
    }
    return ids;
  }

  function scheduleAuto() {
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = null;
    if (!auto.on) return;
    auto.nextAt = Date.now() + auto.intervalSec * 1000;
    autoTimer = setTimeout(() => {
      autoTimer = null;
      autoTick().catch(() => {});
    }, auto.intervalSec * 1000);
    emit();
  }

  async function autoTick() {
    if (!auto.on) return;
    try {
      if (batchRunning || loginRunning || urlMoving) {
        auto.detail = urlMoving ? "Waiting while pages open the updated url." : "Waiting for pages that are already opening.";
        return;
      }
      const sample = await readViewers();
      if (!auto.on) return;
      const visiting = sample && sample.visiting;
      if (typeof visiting !== "number") {
        auto.detail = "Viewer count is not available yet.";
        return;
      }
      if (auto.armedFrom != null && visiting === auto.armedFrom && !auto.waited) {
        auto.waited = true;
        auto.detail = "Viewers are still " + visiting + ". Waiting one more interval for that change to show.";
        return;
      }
      auto.waited = false;
      const goal = auto.min + Math.floor(Math.random() * (auto.max - auto.min + 1));
      auto.target = goal;
      let move = goal - visiting;
      const span = Math.max(0, auto.max - auto.min);
      const cap = Math.min(12, Math.max(1, span === 0 ? 12 : Math.round(span * 0.35)));
      if (move > cap) move = cap;
      if (move < -cap) move = -cap;
      if (move > 0) {
        const page = target && target.page;
        if (!page) throw new Error("Enter a token url first");
        const result = startVisits(page, move);
        auto.armedFrom = visiting;
        auto.armedAt = Date.now();
        auto.detail = "Viewers " + visiting + ". Target " + goal + ". Opening " + result.queued + " pages.";
      } else if (move < 0) {
        const ids = shuffle(openVisitIds()).slice(0, -move);
        if (!ids.length) {
          auto.detail = "Viewers are " + visiting + ", above " + goal + ". No wallet pages are open to close.";
        } else {
          for (const id of ids) stopOne(id);
          auto.armedFrom = visiting;
          auto.armedAt = Date.now();
          auto.detail = "Viewers " + visiting + ". Target " + goal + ". Closed " + ids.length + " pages.";
        }
      } else {
        auto.armedFrom = null;
        auto.detail = "Viewers " + visiting + ". Target " + goal + ".";
      }
    } catch (error) {
      auto.detail = error.message || "Auto mode could not change viewers.";
    } finally {
      if (auto.on) scheduleAuto();
    }
  }

  function setAuto(body) {
    const min = Math.round(Number(body.min));
    const max = Math.round(Number(body.max));
    const intervalSec = Math.round(Number(body.intervalSec));
    if (!Number.isFinite(min) || min < 0 || min > MAX_LIVE) throw new Error("Minimum viewers must be from 0 to " + MAX_LIVE);
    if (!Number.isFinite(max) || max < min || max > MAX_LIVE) throw new Error("Maximum viewers must be from the minimum up to " + MAX_LIVE);
    if (!Number.isFinite(intervalSec) || intervalSec < 10 || intervalSec > 3600) throw new Error("Change interval must be from 10 to 3600 seconds");
    if (body.url) adoptTarget(parseTarget(body.url));
    if (body.on && !target) throw new Error("Enter a token url first");
    const wasOn = auto.on;
    auto.min = min;
    auto.max = max;
    auto.intervalSec = intervalSec;
    auto.on = !!body.on;
    if (!auto.on) {
      if (autoTimer) clearTimeout(autoTimer);
      autoTimer = null;
      auto.target = null;
      auto.nextAt = 0;
      auto.armedFrom = null;
      auto.waited = false;
      auto.detail = "Auto mode is off.";
      emit();
      return snapshot().auto;
    }
    auto.detail = wasOn ? "Auto mode updated." : "Auto mode is on.";
    emit();
    if (!wasOn) autoTick().catch(() => {});
    else scheduleAuto();
    return snapshot().auto;
  }

  setInterval(() => {
    if (auto.on) emit();
  }, 1000);

  return {
    snapshot,
    createWallets,
    watch,
    startLogins,
    startVisits,
    stopOne,
    stopAll,
    setAuto,
    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot());
      return () => listeners.delete(listener);
    }
  };
}

module.exports = { createDesk, parseTarget, MAX_CREATE, MAX_LIVE };
