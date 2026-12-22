"use strict";

// Wallet keys stay in data/wallets.json. Nothing in this module returns a secret.
// Each counted visit keeps one token page open inside a shared Chrome process.
// A plain socket is only counted for about half a minute, so the page stays
// open. Login, viewer stats, and token refresh stay on HTTP and do not open a page.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const os = require("os");
const { Worker } = require("worker_threads");
const nacl = require("./vendor/nacl.min.js");
const {
  openIsolatedPage,
  closeContext,
  closeSparePages,
  lightenPage,
  shutdownBrowser,
  trimSettledBrowser,
  isHeadless,
  setHeadless,
  lastTrimAt
} = require("./browser-manager");
const history = require("./history");

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const STORE_PATH = path.join(DATA_DIR, "wallets.json");
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
let CLIENT = "gmgn_web_20261217-2108-aba39cb4";
let APP_VER = "20261217-2108-aba39cb4";
const VISIT_MB = 420;
const RAM_RESERVE_MB = 900;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_CREATE = 1000;
const MAX_LIVE = 300;
const WATCH_MS = 20000;
const LOGIN_SLOTS = 4;
const MAX_CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.MAX_CONCURRENCY) || 2));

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

function curl(cookieFile, url, body, referer, wantDate, headers, skipCookies) {
  const headerFile = wantDate ? path.join(os.tmpdir(), "gmgn-dash-date-" + crypto.randomBytes(6).toString("hex") + ".txt") : "";
  const args = ["-sS", "--max-time", "25", "-A", UA, "-H", "origin: https://gmgn.ai", "-H", "referer: " + (referer || "https://gmgn.ai/")];
  if (!skipCookies && cookieFile) args.push("-b", cookieFile, "-c", cookieFile);
  if (headers) {
    for (const [name, value] of Object.entries(headers)) args.push("-H", name + ": " + value);
  }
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

function safeText(text) {
  return String(text || "").replace(/eyJ[A-Za-z0-9._-]+/g, "[token]");
}

function visitError(message) {
  const text = safeText(message);
  if (/page ids missing|token page did not open/.test(text)) return "The token page did not finish loading.";
  if (/page socket/.test(text)) return "The token page opened, but the viewer connection did not start.";
  if (/visit timed out|timed out/.test(text)) return "The visit timed out while opening the token page.";
  if (/shared browser|cdp |browser replaced/.test(text)) return "The browser could not open the token page.";
  if (/login |nonce |invalid login|refresh /.test(text)) return "Phantom login failed. " + text.slice(0, 90);
  return text.slice(0, 160) || "Visit failed";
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

let clientInfo = { client: CLIENT, appVer: APP_VER, at: 0, error: "" };
let clientBusy = null;

function fetchText(url, cookieFile) {
  const args = ["-sS", "--max-time", "40", "-A", UA, "-H", "origin: https://gmgn.ai", "-H", "referer: https://gmgn.ai/", "-b", cookieFile, "-c", cookieFile, url];
  return new Promise((resolve, reject) => {
    execFile("curl.exe", args, { encoding: "utf8", timeout: 45000, maxBuffer: 12 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function refreshClient() {
  if (clientBusy) return clientBusy;
  if (clientInfo.at && Date.now() - clientInfo.at < 10 * 60 * 1000 && !clientInfo.error) return clientInfo;
  clientBusy = (async () => {
    const cookieFile = path.join(os.tmpdir(), "gmgn-dash-stat.cookies");
    try {
      const html = await fetchText("https://gmgn.ai/", cookieFile);
      const app = String(html || "").match(/\/static\/next_v1\/_next\/static\/chunks\/pages\/_app-[a-z0-9]+\.js/);
      if (!app) throw new Error("GMGN page did not include the app script");
      const js = await fetchText("https://gmgn.ai" + app[0], cookieFile);
      const found = String(js || "").match(/page_version:"(20\d{6}-\d+-[0-9a-f]+)"/) || String(js || "").match(/(20\d{6}-\d+-[0-9a-f]{6,})/);
      if (!found) throw new Error("GMGN build was not found");
      APP_VER = found[1];
      CLIENT = "gmgn_web_" + APP_VER;
      clientInfo = { client: CLIENT, appVer: APP_VER, at: Date.now(), error: "" };
    } catch (error) {
      clientInfo = { client: CLIENT, appVer: APP_VER, at: clientInfo.at, error: safeText(error.message || "GMGN build check failed") };
    } finally {
      clientBusy = null;
    }
    return clientInfo;
  })();
  return clientBusy;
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

function cookieRows(cookieFile) {
  if (!cookieFile || !fs.existsSync(cookieFile)) return [];
  const rows = [];
  for (const raw of fs.readFileSync(cookieFile, "utf8").split(/\n/)) {
    let line = raw.trim();
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice(10);
    } else if (!line || line.startsWith("#")) continue;
    const parts = line.split("\t");
    if (parts.length < 7 || !parts[5]) continue;
    rows.push({
      name: parts[5],
      value: parts[6].trim(),
      domain: parts[0] || ".gmgn.ai",
      path: parts[2] || "/",
      secure: parts[3] === "TRUE",
      httpOnly
    });
  }
  return rows;
}

async function applyCookies(page, cookieFile) {
  const rows = cookieRows(cookieFile);
  for (const row of rows) {
    try {
      await page.call("Network.setCookie", {
        name: row.name,
        value: row.value,
        domain: row.domain,
        path: row.path,
        secure: row.secure,
        httpOnly: row.httpOnly,
        url: "https://gmgn.ai/"
      });
    } catch (error) { /* a rejected cookie does not stop the hide */ }
  }
  return rows.map((row) => row.name);
}

async function waitForIds(cdp) {
  let last = "not ready";
  for (let i = 0; i < 90; i += 1) {
    try {
      const value = await pageValue(cdp, "({href:location.href,device:localStorage.getItem('key_device_id'),fp:localStorage.getItem('key_fp_did'),tab:window.tabId||'',mgr:(function(){try{const chunk=window.webpackChunk_N_E;if(!chunk)return 0;if(!window.__dashReq){chunk.push([[Date.now()],{},(r)=>{window.__dashReq=r;}]);}const req=window.__dashReq;if(typeof req!=='function')return 0;function ok(mod){return !!(mod&&mod.A&&typeof mod.A.getIns==='function');}try{if(ok(req(133226)))return 1;}catch(e){}if(req.m){for(const id of Object.keys(req.m)){let src='';try{src=Function.prototype.toString.call(req.m[id]);}catch(e){continue;}if(src.indexOf('setTokens')===-1||src.indexOf('getIns')===-1)continue;try{if(ok(req(id)))return 1;}catch(e){}}}return 0;}catch(e){return 0;}})()})");
      if (value && value.device && value.fp && value.mgr === 1 && /\/token\//.test(value.href || "")) return value;
      last = (value && value.href) || "no ids";
    } catch (error) {
      last = error.message || String(error);
    }
    await sleep(500);
  }
  throw new Error("page ids missing: " + last);
}

async function attachLogin(cdp, session, pageTarget) {
  const expression = `(async()=>{const access=${JSON.stringify(session.access)};const address=${JSON.stringify(session.address)};const token=${JSON.stringify(pageTarget.token)};const chain=${JSON.stringify(pageTarget.chain)};try{const chunk=window.webpackChunk_N_E;if(!chunk)return {ready:0,why:"nochunk"};if(!window.__dashReq){chunk.push([[Date.now()],{},(r)=>{window.__dashReq=r;}]);}const req=window.__dashReq;if(typeof req!=="function")return {ready:0,why:"noreq"};if(!window.__dashMgr){window.__dashMgr=function(r){function ok(mod){return mod&&mod.A&&typeof mod.A.getIns==="function"?mod.A.getIns():null;}try{const known=ok(r(133226));if(known)return known;}catch(e){}if(r.m){for(const id of Object.keys(r.m)){let src="";try{src=Function.prototype.toString.call(r.m[id]);}catch(e){continue;}if(src.indexOf("setTokens")===-1||src.indexOf("getIns")===-1)continue;try{const found=ok(r(id));if(found)return found;}catch(e){}}}return null;};}const mgr=window.__dashMgr(req);if(!mgr||typeof mgr.setTokens!=="function")return {ready:0,why:"mgr"};mgr.setTokens({address,access_token:access},"sol");mgr.setTokens({address,access_token:access},"eth");if(!window.__dashSock){window.__dashSock=function(r){function pick(exp){const list=[exp];if(exp&&typeof exp==="object")for(const k of Object.keys(exp))list.push(exp[k]);for(const v of list){if(v&&typeof v.getQuotationSocketMgr==="function"){const live=v.getQuotationSocketMgr();if(live)return live;}}return null;}const ids=["6686","915366","550480","423645"];if(window.__dashSockId)ids.unshift(window.__dashSockId);for(const id of ids){try{const live=pick(r(id));if(live){window.__dashSockId=id;return live;}}catch(e){}}if(!window.__dashSockScan&&r.m){window.__dashSockScan=1;for(const id of Object.keys(r.m)){let src="";try{src=Function.prototype.toString.call(r.m[id]);}catch(e){continue;}if(src.indexOf("getQuotationSocketMgr:()=>")===-1)continue;try{const live=pick(r(id));if(live){window.__dashSockId=id;return live;}}catch(e){}}}return null;};}const sock=window.__dashSock(req);const socket=sock&&sock.webSocket;if(!socket||socket.readyState!==1)return {ready:0,why:socket?"state"+socket.readyState:"sock"};const pageSock=sock.getTokenPageSocket&&sock.getTokenPageSocket();if(!pageSock||typeof pageSock.getTokenPageObservableRaw!=="function")return {ready:0,why:"pagesock"};if(!window.__dashSub||window.__dashSub.closed){window.__dashSub=pageSock.getTokenPageObservableRaw([{chain,token_address:token}]).subscribe({next(){}});}window.__dashVisit=${JSON.stringify({ id: "dash" + String(session.slot || "v").replace(/\W/g, ""), chain: pageTarget.chain, token: pageTarget.token })};window.__dashPush=function(){try{const live=window.__dashSock(window.__dashReq);if(!live||typeof live.send!=="function")return 0;const ws=live.webSocket;if(!ws||ws.readyState!==1)return 0;const atom=window.__dashMgr(window.__dashReq)._impl.getTokenAtom();const next=(atom[chain]&&atom[chain].access_token)||(atom.eth&&atom.eth.access_token)||(atom.sol&&atom.sol.access_token)||access;const visit=window.__dashVisit;if(!next||!visit)return 0;live.send("token_page",{id:visit.id,data:[{chain:visit.chain,token_address:visit.token}],access_token:next});return 1;}catch(e){return 0;}};const sent=window.__dashPush();if(!window.__dashBeat){window.__dashBeat=setInterval(()=>{try{window.__dashPush();}catch(e){}},15000);}if(!sent)return {ready:0,why:"nosend"};return {ready:1};}catch(e){return {ready:0,why:String(e&&e.message||e).slice(0,80)};}})()`;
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

async function releaseLogin(cdp) {
  const expression = `(()=>{try{if(window.__dashBeat){clearInterval(window.__dashBeat);window.__dashBeat=0;}const live=window.__dashSock&&window.__dashReq&&window.__dashSock(window.__dashReq);const visit=window.__dashVisit;if(live&&visit&&typeof live.send==="function"){live.send("token_page",{id:visit.id,data:[{chain:visit.chain,token_address:visit.token}]},"unsubscribe");}if(window.__dashSub&&typeof window.__dashSub.unsubscribe==="function"){window.__dashSub.unsubscribe();window.__dashSub=null;}window.__dashVisit=null;return 1;}catch(e){return 0;}})()`;
  try {
    await Promise.race([
      pageValue(cdp, expression, true),
      sleep(2500).then(() => null)
    ]);
  } catch (error) { /* closing the page still ends the visit */ }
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
  let viewers = { visiting: null, lurkers: null, traders: null, hidden: null, at: 0, error: "" };
  let hideRunning = false;
  let lastHideBatch = null;
  let target = null;
  const pageStats = new Map();
  let multiPages = [];
  let pending = [];
  let running = false;
  let batchRunning = false;
  let loginRunning = false;
  let listed = true;
  let resetEpoch = 0;
  let urlMoving = false;
  let lastCreate = null;
  let lastLoginBatch = null;
  let lastVisitBatch = null;
  let stampQueued = false;
  let readChain = Promise.resolve();
  let maxViewers = null;
  let ramBusy = false;
  let ram = { totalMb: null, chromeMb: null, nodeMb: null, perVisitMb: null, visits: 0, at: 0, cpuPct: null, ramPct: null, freeMb: null, fit: null };
  let ramLog = { chromeMb: null, visits: null };
  let emitTimer = null;
  let progress = { kind: "", done: 0, asked: 0 };
  let settle = { on: false, from: null, until: 0 };
  let healthBusy = false;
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
    aim: "hold",
    hurry: false,
    shortSince: 0,
    armedFrom: null,
    armedAt: 0,
    waited: false
  };
  let multiAutoTimer = null;
  const multiAuto = {
    on: false,
    min: 10,
    max: 30,
    intervalSec: 30,
    nextAt: 0,
    detail: "Multi auto is off.",
    hurry: false
  };
  const statCookies = path.join(os.tmpdir(), "gmgn-dash-stat.cookies");

  function emit() {
    if (emitTimer) return;
    emitTimer = setTimeout(() => {
      emitTimer = null;
      const snap = snapshot();
      for (const listener of listeners) listener(snap);
    }, 200);
  }

  function freeRamMb() {
    return Math.round(os.freemem() / 1048576);
  }

  function ramFit() {
    const free = freeRamMb();
    const room = Math.max(0, Math.floor((free - RAM_RESERVE_MB) / VISIT_MB));
    return { freeMb: free, fit: room };
  }

  function randomTarget(min, max, avoid) {
    const blocked = new Set((avoid || []).filter((value) => typeof value === "number"));
    const choices = [];
    for (let value = min; value <= max; value += 1) {
      if (!blocked.has(value)) choices.push(value);
    }
    const pool = choices.length ? choices : [min];
    return pool[crypto.randomInt(pool.length)];
  }

  function assertRam(count) {
    const room = ramFit(0);
    ram.freeMb = room.freeMb;
    ram.fit = room.fit;
    if (count > room.fit) {
      throw new Error("Only about " + room.fit + " more visits fit in free RAM. About " + room.freeMb + " MB is free.");
    }
  }

  function signedInWallets(wallets) {
    return wallets.filter((wallet) => sessionReady(walletRuntime(wallet.id)));
  }

  function noteSettle(from) {
    settle = { on: true, from: typeof from === "number" ? from : null, until: Date.now() + 90000 };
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
        targetId: "",
        counted: null,
        reopens: 0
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
      counted: visit.counted == null ? null : visit.counted,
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
    const wallets = (listed ? store.wallets : []).map(publicWallet).sort((a, b) => {
      const left = Number(String(b.id).replace(/\D/g, "")) || 0;
      const right = Number(String(a.id).replace(/\D/g, "")) || 0;
      return left - right;
    });
    const totals = {
      wallets: wallets.length,
      increasing: wallets.filter((item) => item.status === "increasing").length,
      holding: wallets.filter((item) => item.status === "queued" || item.status === "loggingin" || item.status === "hiding" || item.status === "starting" || item.status === "holding" || item.status === "reconnecting").length,
      flat: wallets.filter((item) => item.status === "flat").length,
      idle: wallets.filter((item) => item.status === "idle" || item.status === "stopped").length,
      errors: wallets.filter((item) => item.status === "error").length,
      queued: pending.length,
      loggedIn: wallets.filter((item) => item.status === "loggedin").length,
      loggingIn: wallets.filter((item) => item.status === "loggingin").length,
      signedIn: [...runtime.values()].filter((visit) => sessionReady(visit)).length
    };
    const room = ramFit(0);
    ram.freeMb = room.freeMb;
    ram.fit = room.fit;
    return {
      viewers,
      ours: ourViewers(),
      target,
      liveCap: MAX_LIVE,
      client: clientInfo,
      progress,
      settle: settle.on ? { on: true, from: settle.from, leftSec: Math.max(0, Math.ceil((settle.until - Date.now()) / 1000)) } : { on: false },
      running,
      loggedOut: !listed,
      loginRunning,
      batchRunning,
      lastCreate,
        hideRunning,
        batches: { login: lastLoginBatch, visit: lastVisitBatch, hide: lastHideBatch },
      auto: {
        on: auto.on,
        min: auto.min,
        max: auto.max,
        intervalSec: auto.intervalSec,
        target: auto.target,
        aim: auto.aim || "hold",
        nextSec: auto.nextAt ? Math.max(0, Math.ceil((auto.nextAt - Date.now()) / 1000)) : 0,
        detail: auto.detail
      },
      metrics: performance(),
      ram,
      totals,
      pages: multiSnapshot(),
      multiAuto: {
        on: multiAuto.on,
        min: multiAuto.min,
        max: multiAuto.max,
        intervalSec: multiAuto.intervalSec,
        nextSec: multiAuto.nextAt ? Math.max(0, Math.ceil((multiAuto.nextAt - Date.now()) / 1000)) : 0,
        detail: multiAuto.detail
      },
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
        const room = ramFit(0);
        const chromeRounded = Math.round(chromeMb * 10) / 10;
        const nodeRounded = Math.round(nodeMb * 10) / 10;
        ram = {
          totalMb: Math.round(totalMb * 10) / 10,
          chromeMb: chromeRounded,
          nodeMb: nodeRounded,
          perVisitMb: visits ? Math.round((totalMb / visits) * 10) / 10 : null,
          visits,
          at: Date.now(),
          cpuPct: host.cpuPct,
          ramPct: host.ramPct,
          freeMb: room.freeMb,
          fit: room.fit
        };
        if (chromeRounded !== ramLog.chromeMb || visits !== ramLog.visits) {
          ramLog = { chromeMb: chromeRounded, visits };
          console.log("memory chrome " + chromeRounded + "MB node " + nodeRounded + "MB visits " + visits);
        }
        resolve(ram);
      });
    });
  }

  function blankViewers() {
    return { visiting: null, lurkers: null, traders: null, hidden: null, max: null, at: 0, error: "" };
  }

  function clearViewers() {
    maxViewers = null;
    viewers = blankViewers();
  }

  function pageOf(visit) {
    return (visit && visit.pageTarget) || target;
  }

  function adoptTarget(next) {
    const same = !!(next && target && target.page === next.page);
    if (!same) history.closeSession();
    target = next;
    if (!same) clearViewers();
    return same;
  }

  function readPage(pageTarget) {
    if (!pageTarget) return Promise.resolve(blankViewers());
    const page = pageTarget.page;
    const chain = pageTarget.chain;
    const token = pageTarget.token;
    const run = readChain.then(async () => {
      const raw = await curl(statCookies, "https://gmgn.ai/api/v1/token_viewer_stat/" + chain + "/" + token, null, page);
      const json = JSON.parse(raw);
      const visiting = json.data && json.data.visiting_count;
      const prev = pageStats.get(page) || blankViewers();
      const max = typeof visiting === "number" && (prev.max == null || visiting > prev.max) ? visiting : prev.max;
      let hidden = prev.hidden;
      try {
        const hiddenStat = JSON.parse(await curl(statCookies, "https://gmgn.ai/api/v1/token_hidden_stat/" + chain + "/" + token, null, page));
        const nextHidden = hiddenStat.data && hiddenStat.data.hidden_count;
        if (typeof nextHidden === "number") hidden = nextHidden;
      } catch (error) { /* the viewer stat still stands without Hidden By */ }
      const next = {
        visiting,
        lurkers: json.data && json.data.lurker_count,
        traders: json.data && json.data.trader_count,
        hidden,
        max,
        at: Date.now(),
        error: ""
      };
      pageStats.set(page, next);
      if (target && target.page === page) {
        viewers = next;
        maxViewers = max;
        history.record(target, next, ourViewers());
      }
      return next;
    }).catch((error) => {
      const prev = pageStats.get(page) || blankViewers();
      const next = { ...prev, at: Date.now(), error: error.message || "viewer stat failed" };
      pageStats.set(page, next);
      if (target && target.page === page) viewers = next;
      return next;
    });
    readChain = run.then(() => {}, () => {});
    return run;
  }

  function readViewers() {
    return readPage(target);
  }

  function generateBatch(count, startId) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(ROOT, "keygen-worker.js"), { workerData: { count, startId } });
      worker.once("message", (wallets) => resolve(wallets));
      worker.once("error", reject);
    });
  }

  async function createWallets(count) {
    listed = true;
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

  function ourViewers() {
    if (!target) return { open: 0, counted: 0, increase: null };
    const open = [];
    for (const visit of runtime.values()) {
      if (!visit.keep || !visit.subscribedAt) continue;
      const page = pageOf(visit);
      if (!page || page.page !== target.page) continue;
      open.push(visit);
    }
    const counted = open.filter((visit) => visit.counted === 1).length;
    if (!open.length) return { open: 0, counted: 0, increase: 0 };
    const befores = open.map((visit) => visit.before).filter((value) => typeof value === "number");
    if (typeof viewers.visiting === "number" && befores.length) {
      return { open: open.length, counted, increase: Math.max(0, viewers.visiting - Math.min(...befores)) };
    }
    return { open: open.length, counted, increase: counted || null };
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
    const cdp = visit.cdp;
    visit.cdp = null;
    const contextId = visit.contextId;
    visit.contextId = "";
    visit.targetId = "";
    visit.pid = 0;
    const epoch = resetEpoch;
    const finish = () => {
      if (cdp && cdp.ws) {
        try { cdp.ws.close(); } catch (error) { /* already closed */ }
      }
      closeContext(contextId);
      if (epoch !== resetEpoch) return;
      if (!liveCount() && !batchRunning) shutdownBrowser();
    };
    if (cdp) releaseLogin(cdp).then(finish, finish);
    else finish();
    if (epoch !== resetEpoch) return;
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
        const referer = (pageOf(visit) && pageOf(visit).page) || (target ? target.page : "https://gmgn.ai/");
        if (pageOpen) {
          visit.detail = "Refreshing the login. The token page stays open.";
          emit();
        }
        if (visit.tokens.refresh) visit.tokens = await refreshAccess(visit.params, visit.cookieFile, visit.tokens.refresh, referer);
        else visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, referer);
        if (pageOpen && visit.cdp && visit.keep) {
          await attachLogin(visit.cdp, { access: visit.tokens.access, address: key.address, slot: id }, pageOf(visit));
          await closeSparePages();
          visit.detail = visit.status === "increasing"
            ? "The page viewer count is above the count from before this visit."
            : "Saved login is on the page.";
        }
        if (!pageOpen && visit.loginWant !== false) {
          visit.status = "loggedin";
          visit.detail = "Signed in. Start a visit when you want the page open.";
        }
        armRefresh(id);
      } catch (error) {
        visit.detail = pageOpen ? "Login refresh failed. The page stays open. Retrying." : "Login refresh failed. Retrying.";
        setTimeout(() => armRefresh(id), 15000);
        emit();
      }
    }, wait);
  }

  async function openCountedPage(id, allowHeadedRetry) {
    const visit = walletRuntime(id);
    const pageTarget = pageOf(visit);
    if (!pageTarget) throw new Error("Enter a token url first");
    const started = Date.now();
    visit.status = "starting";
    visit.url = pageTarget.page;
    visit.keep = true;
    visit.alive = false;
    visit.added = 0;
    visit.increaseMs = null;
    visit.roseAt = 0;
    visit.fellAt = 0;
    visit.openedAt = Date.now();
    visit.before = null;
    visit.after = null;
    visit.contextId = "";
    visit.targetId = "";
    await refreshClient();
    const prepared = sessionReady(visit);
    visit.detail = prepared ? "Opening the token page with the saved login" : "Opening the token page";
    emit();
    try {
      const surface = await openIsolatedPage(pageTarget.page, prepared ? visit.params : null, { width: 1280, height: 800, page: true });
      try {
        await surface.page.call("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      } catch (error) { /* the token page can still load at its own size */ }
      if (!visit.keep) {
        closeContext(surface.contextId);
        try { surface.page.ws.close(); } catch (error) { /* stopped while opening */ }
        return;
      }
      visit.cdp = surface.page;
      visit.contextId = surface.contextId;
      visit.targetId = surface.targetId;
      const ids = await waitForIds(surface.page);
      if (!visit.keep) {
        if (visit.contextId === surface.contextId) {
          visit.contextId = "";
          visit.targetId = "";
          visit.cdp = null;
        }
        closeContext(surface.contextId);
        try { surface.page.ws.close(); } catch (error) { /* stopped while opening */ }
        return;
      }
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
      } else {
        visit.detail = "Using the saved login";
        emit();
      }
      if (!visit.keep) {
        if (visit.contextId === surface.contextId) {
          visit.contextId = "";
          visit.targetId = "";
          visit.cdp = null;
        }
        closeContext(surface.contextId);
        try { surface.page.ws.close(); } catch (error) { /* stopped while opening */ }
        return;
      }
      await stampBefore(visit);
      await attachLogin(visit.cdp, { access: visit.tokens.access, address: key.address, slot: id }, pageTarget);
      if (!visit.keep) return;
      await closeSparePages();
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
      if (allowHeadedRetry !== false && isHeadless() && /page ids missing|token page did not open|shared browser/.test(message) && liveCount() <= 1) {
        setHeadless(false);
        stopVisit(id, "starting", "Opening a visible page");
        visit.keep = true;
        return openCountedPage(id, false);
      }
      console.error("visit " + id + " " + safeText(message).slice(0, 180));
      stopVisit(id, "error", visitError(message));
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
      progress = { kind: "visit", done: 0, asked: ids.length };
      await pool(ids, MAX_CONCURRENCY, async (id) => {
        pending = pending.filter((item) => item !== id);
        let timer;
        let finished = false;
        try {
          await Promise.race([
            openCountedPage(id, true).finally(() => { finished = true; }),
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                if (!finished) reject(new Error("visit timed out"));
              }, 120000);
            })
          ]);
        } catch (error) {
          const visit = walletRuntime(id);
          if (visit.keep) stopVisit(id, "error", visitError(error.message || "Visit timed out"));
        } finally {
          clearTimeout(timer);
          progress.done += 1;
          emit();
        }
      });
      progress = { kind: "", done: 0, asked: 0 };
      const times = ids.map((id) => walletRuntime(id).visitMs).filter((ms) => ms != null);
      lastVisitBatch = { count: times.length, asked: ids.length, ms: Date.now() - batchStarted, avgMs: average(times) };
    } finally {
      batchRunning = false;
      pending = [];
      emit();
      if (!liveCount()) shutdownBrowser();
      else trimSettledBrowser().catch(() => {});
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
      await stampBefore(visit);
      await attachLogin(visit.cdp, { access: visit.tokens.access, address: key.address, slot: id }, pageTarget);
      if (!visit.keep) return;
      await closeSparePages();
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
      console.error("visit " + id + " " + safeText(error.message || String(error)).slice(0, 180));
      stopVisit(id, "error", visitError(error.message || "Could not open the updated url"));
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
        if (visit.keep && visit.cdp && !visit.multi) ids.push(id);
      }
    }
    if (ids.length) {
      urlMoving = true;
      pool(ids, MAX_CONCURRENCY, (id) => moveVisit(id, next)).catch(() => {}).finally(() => {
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
      hidden: viewers.hidden,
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
    await refreshClient();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!visit.loginWant) return;
      try {
        const key = keyFor(id);
        if (!visit.params || !visit.params.device_id || !visit.params.fp_did) visit.params = deviceParams();
        visit.cookieFile = visit.cookieFile || path.join(os.tmpdir(), "gmgn-dash-" + id + ".cookies");
        const referer = target ? target.page : "https://gmgn.ai/";
        visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, referer);
        visit.loginMs = Date.now() - started;
        if (!visit.loginWant || !listed) {
          visit.tokens = null;
          clearTimers(visit);
          visit.status = "idle";
          visit.detail = "";
          return;
        }
        visit.status = "loggedin";
        visit.detail = "Signed in. Start a visit when you want the page open.";
        armRefresh(id);
        progress.done += 1;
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
    visit.detail = visitError((lastError && lastError.message) || "login failed");
    progress.done += 1;
    visit.loginMs = Date.now() - started;
    emit();
  }

  function startLogins(url, count) {
    listed = true;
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
    progress = { kind: "login", done: 0, asked: chosen.length };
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
      progress = { kind: "", done: 0, asked: 0 };
      emit();
    });
    return { queued: chosen.length };
  }

  function startVisits(url, count) {
    listed = true;
    if (batchRunning) throw new Error("A visit batch is already running");
    if (urlMoving) throw new Error("Pages are moving to the new url.");
    parseTarget(url);
    const n = Math.max(1, Math.min(MAX_LIVE, Number(count) || 1));
    if (liveCount() + n > MAX_LIVE) throw new Error("Too many visits are already open");
    const store = readStore();
    const busy = new Set(["queued", "starting", "holding", "increasing", "reconnecting", "loggingin"]);
    const available = store.wallets.filter((wallet) => {
      const visit = walletRuntime(wallet.id);
      return !visit.keep && !busy.has(visit.status);
    }).sort((a, b) => b.createdAt - a.createdAt);
    const ready = signedInWallets(available);
    if (!ready.length) throw new Error("Log in a wallet before starting visits.");
    const chosen = ready.slice(0, n);
    assertRam(chosen.length);
    const signedIn = chosen.length;
    adoptTarget(parseTarget(url));
    running = true;
    pending = chosen.map((wallet) => wallet.id);
    for (const wallet of chosen) {
      const visit = walletRuntime(wallet.id);
      visit.multi = false;
      visit.pageTarget = null;
      visit.status = "queued";
      visit.detail = "Waiting to open the page";
      visit.counted = null;
      visit.reopens = 0;
      visit.url = target.page;
    }
    emit();
    runBatch(chosen.map((wallet) => wallet.id)).catch((error) => {
      batchRunning = false;
      emit();
    });
    return { queued: chosen.length, signedIn, liveCap: MAX_LIVE };
  }

  function hiddenToken(chain, token) {
    return chain === "sol" ? token : String(token || "").toLowerCase();
  }

  async function hideOne(id) {
    const visit = walletRuntime(id);
    if (!visit.hideWant) return;
    if (!sessionReady(visit) || !target) {
      visit.hideWant = false;
      if (!visit.keep) {
        visit.status = "error";
        visit.detail = "Log in before hiding this token.";
      }
      emit();
      return;
    }
    const started = Date.now();
    if (!visit.keep) {
      visit.status = "hiding";
      visit.detail = "Hiding this token";
      emit();
    }
    try {
      const token = hiddenToken(target.chain, target.token);
      await readViewers();
      const before = viewers.hidden;
      const surface = await openIsolatedPage(target.page, visit.params, { width: 1280, height: 800, styles: true });
      let clicked = null;
      try {
        if (!visit.hideWant) return;
        await applyCookies(surface.page, visit.cookieFile);
        try {
          await surface.page.call("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        } catch (error) { /* the page can still be clicked at its own size */ }
        const posts = [];
        surface.page.on("Network.responseReceived", (params) => {
          const url = (params.response && params.response.url) || "";
          if (url.includes("user_config")) posts.push({ id: params.requestId, status: params.response.status });
        });
        await surface.page.call("Page.navigate", { url: target.page });
        await waitForIds(surface.page);
        const key = keyFor(id);
        await pageValue(surface.page, `(async()=>{
          const sleep=(ms)=>new Promise((resolve)=>setTimeout(resolve,ms));
          for(let i=0;i<5;i++){
            const next=[...document.querySelectorAll("button,div,span")].find((node)=>/^(Next|Skip|Got it)$/.test((node.textContent||"").trim()));
            if(!next) break;
            next.click();
            await sleep(200);
          }
          const access=${JSON.stringify(visit.tokens.access)};
          const refresh=${JSON.stringify(visit.tokens.refresh || "")};
          const address=${JSON.stringify(key.address)};
          for(let i=0;i<20;i++){
            try{
              const chunk=window.webpackChunk_N_E;
              if(!chunk) throw new Error("chunk");
              if(!window.__dashReq) chunk.push([[Date.now()],{},(req)=>{window.__dashReq=req;}]);
              let mgr=null;
              try{const mod=window.__dashReq(133226);if(mod&&mod.A)mgr=mod.A.getIns();}catch(e){}
              if(!mgr&&window.__dashReq.m){for(const mid of Object.keys(window.__dashReq.m)){let src="";try{src=Function.prototype.toString.call(window.__dashReq.m[mid]);}catch(e){continue;}if(src.indexOf("setTokens")===-1||src.indexOf("getIns")===-1)continue;try{const mod=window.__dashReq(mid);if(mod&&mod.A){mgr=mod.A.getIns();break;}}catch(e){}}}
              if(!mgr) throw new Error("mgr");
              const token={address,access_token:access,refresh_token:refresh};
              mgr.setTokens(token,"sol");
              mgr.setTokens(token,"eth");
              return 1;
            }catch(e){ await sleep(300); }
          }
          return 0;
        })()`, true);
        await pageValue(surface.page, `(()=>{document.querySelectorAll(".pi-modal-root").forEach((node)=>node.remove());return 1;})()`);
        let logo = null;
        for (let i = 0; i < 40 && !logo; i += 1) {
          logo = await pageValue(surface.page, `(()=>{
          const name=document.querySelector("span.text-xl");
          if(!name) return null;
          const box=name.getBoundingClientRect();
          const hosts=[...document.querySelectorAll("[class*='token-blacklist-button']")];
          let best=null;
          for(const host of hosts){
            const rect=host.getBoundingClientRect();
            if(rect.width<8||rect.right>box.left+12||box.left-rect.left>90) continue;
            if(Math.abs(rect.top-box.top)>48) continue;
            const area=rect.width*rect.height;
            if(!best||area<best.area) best={x:rect.x+rect.width/2,y:rect.y+rect.height/2,w:rect.width,h:rect.height,left:rect.x,top:rect.y,area,buttons:host.querySelectorAll(".token-blacklist-button").length,hosts:hosts.length};
          }
          if(best) return best;
          if(box.width<2) return null;
          return {x:box.left-18,y:box.top+box.height/2,w:36,h:box.height,left:box.left-36,top:box.top,buttons:0,hosts:hosts.length};
        })()`);
          if (!logo) await sleep(300);
        }
        const iconAt = async () => pageValue(surface.page, `(()=>{
          const nodes=[...document.querySelectorAll(".token-blacklist-button,[data-sentry-component='HiddenToken'],.hide-token-icon")];
          for(const node of nodes){
            const rect=node.getBoundingClientRect();
            if(rect.width>4&&rect.height>4){ node.click(); return {x:rect.x+rect.width/2,y:rect.y+rect.height/2,w:rect.width,h:rect.height}; }
          }
          const tip=[...document.querySelectorAll("div,span")].find((node)=>node.children.length===0&&(node.textContent||"").trim()==="Hide Token");
          if(tip){
            const rect=tip.getBoundingClientRect();
            return {x:rect.x+8,y:rect.y-12,w:rect.width,h:rect.height};
          }
          return null;
        })()`);
        let icon = null;
        if (logo && logo.w > 0) {
          await pageValue(surface.page, `(()=>{const style=document.createElement("style");style.textContent=".pi-modal-root,.pi-modal-wrap{display:none !important;pointer-events:none !important;}";document.documentElement.appendChild(style);document.querySelectorAll(".pi-modal-root").forEach((node)=>node.remove());return 1;})()`);
          const points = [
            [logo.x, logo.y],
            [logo.left + 8, logo.top + 8],
            [logo.left + logo.w - 8, logo.top + 8],
            [logo.left + 8, logo.top + logo.h - 8]
          ];
          for (const [x, y] of points) {
            await surface.page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
            await sleep(350);
            icon = await iconAt();
            if (icon) break;
          }
        }
        if (icon) {
          await surface.page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: icon.x, y: icon.y });
          await sleep(200);
          await surface.page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: icon.x, y: icon.y, button: "left", clickCount: 1 });
          await surface.page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: icon.x, y: icon.y, button: "left", clickCount: 1 });
        }
        let under = "";
        if (!icon && logo) {
          under = await pageValue(surface.page, `(()=>{
            const el=document.elementFromPoint(${Number(logo.x)||0},${Number(logo.y)||0});
            if(!el) return "none";
            const parent=el.parentElement;
            return el.tagName+":"+String(el.className||"").slice(0,60)+" < "+(parent?parent.tagName+":"+String(parent.className||"").slice(0,60):"");
          })()`);
        }
        clicked = { found: icon ? 1 : 0, stored: icon ? 1 : 0, kind: icon ? "hover" : "", logo: logo ? 1 : 0, hosts: logo && logo.hosts, buttons: logo && logo.buttons, under };
        await sleep(1500);
        if (!clicked || !clicked.found) {
          try {
            const shot = await surface.page.call("Page.captureScreenshot", { format: "png" });
            fs.writeFileSync(path.join(os.tmpdir(), "hide-page.png"), Buffer.from(shot.data, "base64"));
          } catch (error) { /* the page can close without a picture */ }
        }
        clicked = clicked || { found: 0 };
        clicked.stored = clicked.found ? 1 : 0;
        clicked.posts = [];
        for (const post of posts) {
          try {
            const body = await surface.page.call("Network.getResponseBody", { requestId: post.id });
            const json = JSON.parse(body.body);
            clicked.posts.push(post.status + ":" + (json.code || 0) + ":" + String(json.reason || "").slice(0, 40));
          } catch (error) {
            clicked.posts.push(String(post.status));
          }
        }
      } finally {
        try { surface.page.ws.close(); } catch (error) { /* page already closed */ }
        await closeContext(surface.contextId);
        await closeSparePages();
      }
      if (!clicked || !clicked.found || !clicked.stored) {
        console.error("hide click", clicked && clicked.found, clicked && clicked.logo, clicked && clicked.hosts, clicked && clicked.buttons, clicked && clicked.under);
        throw new Error("Hide was rejected");
      }
      let rose = false;
      for (let i = 0; i < 6; i += 1) {
        await sleep(1000);
        await readViewers();
        if (Number.isFinite(before) && Number.isFinite(viewers.hidden) && viewers.hidden > before) {
          rose = true;
          break;
        }
      }
      if (!rose) {
        console.error("hide count", before, viewers.hidden, (clicked && clicked.posts || []).join(","));
        throw new Error("Hide was rejected");
      }
      if (!visit.hideWant && visit.status === "idle") return;
      visit.hideWant = false;
      visit.hideMs = Date.now() - started;
      visit.hid = 1;
      if (!visit.keep) {
        visit.status = "loggedin";
        visit.detail = "Hid this token.";
      }
      emit();
    } catch (error) {
      visit.hideWant = false;
      visit.hid = 0;
      if (!visit.keep && visit.status !== "idle") {
        visit.status = "error";
        visit.detail = "Hide was rejected";
      }
      emit();
    }
  }

  function startHides(url, count) {
    listed = true;
    if (hideRunning) throw new Error("A hide batch is already running");
    adoptTarget(parseTarget(url));
    const n = Math.max(1, Math.min(MAX_LIVE, Number(count) || 1));
    const store = readStore();
    const chosen = store.wallets.filter((wallet) => sessionReady(walletRuntime(wallet.id))).sort((a, b) => b.createdAt - a.createdAt).slice(0, n);
    if (!chosen.length) throw new Error("Log in a wallet before hiding this token.");
    hideRunning = true;
    for (const wallet of chosen) {
      const visit = walletRuntime(wallet.id);
      visit.hideWant = true;
      visit.hid = 0;
      if (!visit.keep) {
        visit.status = "hiding";
        visit.detail = "Waiting to hide this token";
      }
    }
    emit();
    const batchStarted = Date.now();
    const ids = chosen.map((wallet) => wallet.id);
    pool(ids, MAX_CONCURRENCY, (id) => hideOne(id)).catch(() => {}).finally(() => {
      const ok = ids.filter((id) => walletRuntime(id).hid === 1).length;
      lastHideBatch = { count: ok, asked: ids.length, ms: Date.now() - batchStarted };
      hideRunning = false;
      if (!liveCount() && !batchRunning) shutdownBrowser();
      readViewers().then(() => emit()).catch(() => emit());
    });
    return { queued: chosen.length };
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
    const from = viewers && viewers.visiting;
    stopVisit(id, "stopped", "Stopped");
    noteSettle(from);
    emit();
  }

  function stopAll() {
    resetEpoch += 1;
    listed = true;
    stopMultiAuto("Multi auto is off.");
    auto.on = false;
    auto.target = null;
    auto.nextAt = 0;
    auto.detail = "Auto mode is off.";
    auto.aim = "hold";
    auto.hurry = false;
    auto.shortSince = 0;
    auto.armedFrom = null;
    auto.waited = false;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = null;
    running = false;
    loginRunning = false;
    hideRunning = false;
    batchRunning = false;
    urlMoving = false;
    pending = [];
    target = null;
    history.closeSession();
    multiPages = [];
    pageStats.clear();
    progress = { kind: "", done: 0, asked: 0 };
    settle = { on: false, from: null, until: 0 };
    lastCreate = null;
    lastLoginBatch = null;
    lastVisitBatch = null;
    lastHideBatch = null;
    clearViewers();
    for (const visit of runtime.values()) {
      visit.loginWant = false;
      visit.hideWant = false;
      visit.keep = false;
      visit.alive = false;
      clearTimers(visit);
      if (visit.cdp && visit.cdp.ws) {
        try { visit.cdp.ws.close(); } catch (error) { /* already closed */ }
      }
      const contextId = visit.contextId;
      visit.cdp = null;
      visit.contextId = "";
      visit.targetId = "";
      visit.pid = 0;
      closeContext(contextId);
      visit.tokens = null;
      visit.multi = false;
      visit.pageTarget = null;
      visit.status = "idle";
      visit.detail = "";
      visit.before = null;
      visit.after = null;
      visit.added = 0;
      visit.loginMs = null;
      visit.increaseMs = null;
      visit.roseAt = 0;
      visit.fellAt = 0;
      visit.subscribedAt = 0;
      visit.openedAt = 0;
      visit.url = "";
      visit.counted = null;
      visit.reopens = 0;
    }
    shutdownBrowser();
    ram = {
      ...ram,
      chromeMb: 0,
      visits: 0,
      perVisitMb: null,
      totalMb: ram.nodeMb
    };
    emit();
    sampleRam().then(() => emit()).catch(() => {});
  }

  function logoutAll() {
    listed = false;
    stopMultiAuto("Multi auto is off.");
    auto.on = false;
    auto.target = null;
    auto.nextAt = 0;
    auto.detail = "Auto mode is off.";
    auto.aim = "hold";
    auto.hurry = false;
    auto.shortSince = 0;
    auto.armedFrom = null;
    auto.waited = false;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = null;
    running = false;
    loginRunning = false;
    hideRunning = false;
    batchRunning = false;
    pending = [];
    target = null;
    history.closeSession();
    clearViewers();
    for (const visit of runtime.values()) {
      visit.loginWant = false;
      visit.hideWant = false;
      visit.keep = false;
      visit.alive = false;
      clearTimers(visit);
      if (visit.cdp && visit.cdp.ws) {
        try { visit.cdp.ws.close(); } catch (error) { /* already closed */ }
      }
      const contextId = visit.contextId;
      visit.cdp = null;
      visit.contextId = "";
      visit.targetId = "";
      visit.pid = 0;
      closeContext(contextId);
      visit.tokens = null;
      visit.multi = false;
      visit.pageTarget = null;
      visit.status = "idle";
      visit.detail = "";
      visit.before = null;
      visit.after = null;
      visit.added = 0;
      visit.loginMs = null;
      visit.increaseMs = null;
      visit.roseAt = 0;
      visit.fellAt = 0;
      visit.subscribedAt = 0;
      visit.openedAt = 0;
      visit.url = "";
    }
    shutdownBrowser();
    emit();
  }

  function multiSnapshot() {
    return multiPages.map((page) => {
      const visits = page.walletIds.map((id) => runtime.get(id)).filter(Boolean);
      const openCount = visits.filter((visit) => visit.keep).length;
      const increasing = visits.filter((visit) => visit.status === "increasing").length;
      const flat = visits.filter((visit) => visit.status === "flat").length;
      const errors = visits.filter((visit) => visit.status === "error").length;
      const starting = visits.some((visit) => visit.status === "queued" || visit.status === "starting" || visit.status === "loggingin" || visit.status === "reconnecting");
      const stats = pageStats.get(page.page) || blankViewers();
      let status = "stopped";
      let detail = "Stopped";
      if (starting) {
        status = "starting";
        detail = "Opening pages";
      } else if (openCount && increasing) {
        status = "live";
        detail = "Viewers are increasing";
      } else if (openCount) {
        status = "live";
        detail = "Pages are open";
      } else if (errors) {
        status = "error";
        detail = (visits.find((visit) => visit.status === "error") || {}).detail || "A page failed";
      }
      return {
        id: page.id,
        page: page.page,
        count: page.count,
        open: openCount,
        increasing,
        flat,
        errors,
        viewers: stats.visiting,
        lurkers: stats.lurkers,
        traders: stats.traders,
        hidden: stats.hidden,
        target: page.target == null ? null : page.target,
        status,
        detail: page.autoDetail || detail
      };
    });
  }

  function startMulti(entries) {
    if (multiAuto.on) stopMultiAuto("Multi auto is off.");
    if (batchRunning) throw new Error("A visit batch is already running");
    if (urlMoving) throw new Error("Pages are moving to the new url.");
    if (!Array.isArray(entries) || !entries.length) throw new Error("Add at least one token url");
    if (entries.length > 8) throw new Error("Use at most 8 pages");
    const parsed = [];
    const seen = new Set();
    let total = 0;
    for (const entry of entries) {
      const next = parseTarget(entry && entry.url);
      if (seen.has(next.page)) throw new Error("Each page can only be listed once");
      seen.add(next.page);
      const count = Math.round(Number(entry && entry.count));
      if (!Number.isFinite(count) || count < 1 || count > MAX_LIVE) throw new Error("Each page needs 1 to " + MAX_LIVE + " wallets");
      total += count;
      parsed.push({ chain: next.chain, token: next.token, page: next.page, count });
    }
    if (total > MAX_LIVE) throw new Error("The pages together can use at most " + MAX_LIVE + " wallets");
    if (liveCount() + total > MAX_LIVE) throw new Error("Too many visits are already open");
    assertRam(total);
    listed = true;
    const store = readStore();
    const busy = new Set(["queued", "starting", "holding", "increasing", "reconnecting", "loggingin"]);
    const available = store.wallets.filter((wallet) => {
      const visit = walletRuntime(wallet.id);
      return !visit.keep && !busy.has(visit.status);
    }).sort((a, b) => b.createdAt - a.createdAt);
    const chosen = signedInWallets(available);
    if (!chosen.length) throw new Error("Log in a wallet before starting visits.");
    if (chosen.length < total) throw new Error("Not enough signed-in wallets. " + chosen.length + " can open a page.");
    let cursor = 0;
    const ids = [];
    multiPages = parsed.map((page, index) => {
      const wallets = chosen.slice(cursor, cursor + page.count);
      cursor += page.count;
      const pageTarget = { chain: page.chain, token: page.token, page: page.page };
      for (const wallet of wallets) {
        const visit = walletRuntime(wallet.id);
        visit.multi = true;
        visit.pageTarget = pageTarget;
        visit.status = "queued";
        visit.detail = "Waiting to open this page";
        visit.url = page.page;
        visit.keep = false;
        ids.push(wallet.id);
      }
      return {
        id: "p" + (index + 1),
        chain: page.chain,
        token: page.token,
        page: page.page,
        count: page.count,
        walletIds: wallets.map((wallet) => wallet.id),
        target: null,
        armedFrom: null,
        waited: false,
        autoDetail: ""
      };
    });
    pending = ids.slice();
    emit();
    runBatch(ids).catch(() => {});
    return { pages: multiPages.length, wallets: ids.length };
  }

  function stopMulti() {
    stopMultiAuto("Multi auto is off.");
    const ids = new Set();
    for (const page of multiPages) {
      for (const id of page.walletIds) ids.add(id);
    }
    for (const [id, visit] of runtime) {
      if (visit.multi) ids.add(id);
    }
    for (const id of ids) {
      const visit = runtime.get(id);
      if (!visit) continue;
      visit.loginWant = false;
      if (visit.keep || visit.status === "queued" || visit.status === "starting" || visit.status === "holding" || visit.status === "increasing" || visit.status === "reconnecting") {
        stopVisit(id, "stopped", "Stopped");
      }
      visit.multi = false;
      visit.pageTarget = null;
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
      const groups = new Map();
      for (const visit of waiting) {
        const pageTarget = pageOf(visit);
        if (!pageTarget) continue;
        if (!groups.has(pageTarget.page)) groups.set(pageTarget.page, { pageTarget, visits: [] });
        groups.get(pageTarget.page).visits.push(visit);
      }
      Promise.all([...groups.values()].map(async (group) => {
        const sample = await readPage(group.pageTarget);
        for (const visit of group.visits) {
          if (visit.before != null || typeof sample.visiting !== "number") continue;
          visit.before = sample.visiting;
          visit.after = sample.visiting;
        }
      })).then(() => emit()).catch(() => {});
    }, 250);
  }

  async function stampBefore(visit) {
    if (visit.before != null) return;
    const sample = await readPage(pageOf(visit));
    if (typeof sample.visiting !== "number") return;
    visit.before = sample.visiting;
    visit.after = sample.visiting;
  }

  function markLive(visit, visiting) {
    if (!visit.keep || visit.before == null || typeof visiting !== "number") return;
    if (visit.status === "starting" || visit.status === "queued" || visit.status === "reconnecting") return;
    visit.after = visiting;
    const up = visiting > visit.before;
    if (up) {
      if (!visit.added) {
        visit.added = 1;
        visit.increaseMs = visit.subscribedAt ? Date.now() - visit.subscribedAt : null;
        visit.roseAt = Date.now();
      }
      visit.fellAt = 0;
      visit.status = "increasing";
      visit.detail = "The page viewer count is above the count from before this visit.";
      return;
    }
    if (visit.added && visit.roseAt && !visit.fellAt) visit.fellAt = Date.now();
    if (visit.alive && visit.subscribedAt && Date.now() - visit.subscribedAt > WATCH_MS) {
      visit.status = "flat";
      visit.detail = visiting === visit.before
        ? "Page is open. The viewer count is the same as before this visit."
        : "Page is open. The viewer count is not above the count from before this visit.";
    } else if (visit.alive) {
      visit.status = "holding";
      visit.detail = "Checking the viewer count.";
    }
  }

  function assignCounted(visits, visiting) {
    const open = visits.filter((visit) => visit.keep && visit.subscribedAt && visit.before != null);
    if (!open.length || typeof visiting !== "number") return;
    const baseline = Math.min(...open.map((visit) => visit.before));
    const rise = visiting - baseline;
    const settled = open.every((visit) => Date.now() - visit.subscribedAt > WATCH_MS);
    for (const visit of open) {
      if (rise >= open.length) visit.counted = 1;
      else if (rise <= 0 && settled) visit.counted = 0;
      else visit.counted = null;
      if (visit.counted == null && rise > 0 && rise < open.length) {
        visit.detail = "The page rose by " + rise + " for " + open.length + " open wallets.";
      }
    }
  }

  async function classify() {
    const groups = new Map();
    for (const visit of runtime.values()) {
      if (!visit.keep || !visit.subscribedAt) continue;
      const pageTarget = pageOf(visit);
      if (!pageTarget) continue;
      if (!groups.has(pageTarget.page)) groups.set(pageTarget.page, { pageTarget, visits: [] });
      groups.get(pageTarget.page).visits.push(visit);
    }
    if (!groups.size) {
      if (target) await readViewers();
      if (settle.on) {
        const visiting = viewers && viewers.visiting;
        if ((typeof visiting === "number" && settle.from != null && visiting < settle.from) || Date.now() > settle.until) {
          settle = { on: false, from: null, until: 0 };
        }
      }
      emit();
      return;
    }
    for (const group of groups.values()) {
      const current = await readPage(group.pageTarget);
      for (const visit of group.visits) markLive(visit, current.visiting);
      assignCounted(group.visits, current.visiting);
    }
    if (target && !groups.has(target.page)) await readPage(target);
    if (settle.on) {
      const visiting = viewers && viewers.visiting;
      if ((typeof visiting === "number" && settle.from != null && visiting < settle.from) || Date.now() > settle.until) {
        settle = { on: false, from: null, until: 0 };
      }
    }
    emit();
  }

  async function socketState(visit) {
    if (!visit || !visit.cdp) return { href: "", state: -1 };
    try {
      const value = await pageValue(visit.cdp, "(()=>{try{const live=window.__dashSock&&window.__dashReq&&window.__dashSock(window.__dashReq);const ws=live&&live.webSocket;return {href:location.href,state:ws?ws.readyState:-1};}catch(e){return {href:location.href,state:-1};}})()");
      return value || { href: "", state: -1 };
    } catch (error) {
      return { href: "", state: -1 };
    }
  }

  async function restoreVisit(id, mode) {
    const visit = runtime.get(id);
    if (!visit || !visit.keep || visit.repairing) return false;
    visit.repairing = true;
    const epoch = resetEpoch;
    try {
      const probe = mode === "reopen" ? { href: "", state: -1 } : await socketState(visit);
      if (epoch !== resetEpoch || !visit.keep) return false;
      const onPage = /\/token\//.test(probe.href || "");
      if (onPage && probe.state === 1 && mode !== "resub" && mode !== "reopen") {
        visit.reopens = 0;
        return true;
      }
      if (mode !== "reopen" && onPage && visit.cdp && visit.tokens && visit.tokens.access) {
        try {
          if (!sessionReady(visit)) {
            const key = keyFor(id);
            const referer = (pageOf(visit) && pageOf(visit).page) || "https://gmgn.ai/";
            if (visit.tokens.refresh) visit.tokens = await refreshAccess(visit.params, visit.cookieFile, visit.tokens.refresh, referer);
            else visit.tokens = await loginPhantom(key, visit.params, visit.cookieFile, referer);
          }
          const key = keyFor(id);
          await attachLogin(visit.cdp, { access: visit.tokens.access, address: key.address, slot: id }, pageOf(visit));
          if (epoch !== resetEpoch || !visit.keep) return false;
          visit.alive = true;
          visit.reopens = 0;
          visit.resubAt = Date.now();
          visit.detail = "Viewer connection restored.";
          emit();
          return true;
        } catch (error) { /* the page has to open again */ }
      }
      if ((visit.reopens || 0) >= 3) {
        stopVisit(id, "error", "The viewer connection could not be restored.");
        return false;
      }
      visit.reopens = (visit.reopens || 0) + 1;
      visit.resubAt = Date.now();
      visit.detail = "The viewer connection stopped. Opening the page again.";
      visit.alive = false;
      emit();
      const contextId = visit.contextId;
      visit.cdp = null;
      visit.contextId = "";
      visit.targetId = "";
      closeContext(contextId);
      visit.keep = true;
      await openCountedPage(id, true);
      return !!(runtime.get(id) && runtime.get(id).keep);
    } finally {
      const current = runtime.get(id);
      if (current) current.repairing = false;
    }
  }

  async function repairFloor(ids) {
    const rows = await pool(ids, 4, async (id) => {
      const visit = runtime.get(id);
      if (!visit || !visit.keep || visit.repairing) return null;
      const probe = await socketState(visit);
      return { id, visit, probe };
    });
    const dead = [];
    const resub = [];
    const reopen = [];
    for (const row of rows) {
      if (!row) continue;
      const live = row.probe.state === 1 && /\/token\//.test(row.probe.href || "");
      if (!live) {
        dead.push(row.id);
        continue;
      }
      const quiet = row.visit.counted === 0 || row.visit.status === "flat";
      if (!quiet) continue;
      if (!row.visit.resubAt) resub.push(row.id);
      else if (Date.now() - row.visit.resubAt >= 45000) reopen.push(row.id);
    }
    let restored = 0;
    await pool(dead.slice(0, 8), 2, async (id) => {
      if (await restoreVisit(id)) restored += 1;
    });
    await pool(resub.slice(0, 8), 2, async (id) => {
      if (await restoreVisit(id, "resub")) restored += 1;
    });
    await pool(reopen.slice(0, 4), 2, async (id) => {
      if (await restoreVisit(id, "reopen")) restored += 1;
    });
    return restored;
  }

  async function checkVisits() {
    if (healthBusy || batchRunning || urlMoving) return;
    healthBusy = true;
    const epoch = resetEpoch;
    try {
      const mainShort = auto.on && typeof viewers.visiting === "number" && viewers.visiting < auto.min;
      const multiShort = multiAuto.on && multiPages.some((page) => typeof page.lastVisiting === "number" && page.lastVisiting < multiAuto.min);
      const urgent = mainShort || multiShort;
      const ids = [];
      for (const [id, visit] of runtime) {
        if (!visit.keep || !visit.alive) continue;
        if (!urgent && visit.checkedAt && Date.now() - visit.checkedAt < 20000) continue;
        ids.push(id);
      }
      await pool(ids.slice(0, urgent ? ids.length : 4), 2, async (id) => {
        if (epoch !== resetEpoch) return;
        const visit = runtime.get(id);
        if (visit) visit.checkedAt = Date.now();
        await restoreVisit(id);
      });
    } finally {
      healthBusy = false;
    }
  }

  setInterval(() => {
    classify().catch(() => {});
    const opening = [...runtime.values()].some((visit) => (
      visit.status === "starting" || visit.status === "queued" || visit.status === "holding" || visit.status === "reconnecting"
    ));
    if (liveCount() > 0) closeSparePages().catch(() => {});
    if (!opening && liveCount() > 0 && Date.now() - lastTrimAt() > 45000) {
      trimSettledBrowser().catch(() => {});
    }
    if (!opening) checkVisits().catch(() => {});
  }, 4000);
  setInterval(() => {
    sampleRam().then(() => emit()).catch(() => {});
  }, 12000);
  sampleRam().then(() => emit()).catch(() => {});
  refreshClient().then(() => emit()).catch(() => {});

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
      if (visit.multi) continue;
      if (visit.keep && (visit.status === "increasing" || visit.status === "flat" || visit.status === "holding")) ids.push(id);
    }
    return ids;
  }

  function scheduleAuto() {
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = null;
    if (!auto.on) return;
    const waitSec = auto.hurry ? Math.min(10, auto.intervalSec) : auto.intervalSec;
    auto.nextAt = Date.now() + waitSec * 1000;
    autoTimer = setTimeout(() => {
      autoTimer = null;
      autoTick().catch(() => {});
    }, waitSec * 1000);
    emit();
  }

  let autoBusy = false;
  async function autoTick() {
    if (!auto.on || autoBusy) return;
    autoBusy = true;
    try {
      if (batchRunning || loginRunning || urlMoving) {
        auto.detail = urlMoving ? "Waiting while pages open the updated url." : "Waiting for pages that are already opening.";
        auto.hurry = false;
        return;
      }
      const sample = await readViewers();
      if (!auto.on) return;
      const visiting = sample && sample.visiting;
      if (typeof visiting !== "number") {
        auto.detail = "Viewer count is not available yet.";
        auto.hurry = false;
        return;
      }
      const openIds = openVisitIds();
      if (visiting < auto.min) {
        settle = { on: false, from: null, until: 0 };
        auto.hurry = true;
        auto.aim = "floor";
        auto.target = auto.min;
        if (!auto.shortSince) auto.shortSince = Date.now();
        const restored = await repairFloor(openIds);
        let forced = 0;
        if (Date.now() - auto.shortSince >= 90000) {
          const oldest = openIds.filter((id) => {
            const visit = runtime.get(id);
            if (!visit || !visit.openedAt || Date.now() - visit.openedAt < 90000) return false;
            return visit.counted === 0 || visit.status === "flat";
          }).sort((a, b) => (runtime.get(a).openedAt || 0) - (runtime.get(b).openedAt || 0));
          const retry = oldest.slice(0, Math.min(6, Math.max(1, auto.min - visiting)));
          await pool(retry, 2, async (id) => {
            if (await restoreVisit(id, "reopen")) forced += 1;
          });
          auto.shortSince = Date.now();
        }
        const have = openVisitIds().length;
        const missing = Math.max(0, auto.min - Math.max(visiting, have));
        if (missing > 0) {
          const page = target && target.page;
          if (!page) throw new Error("Enter a token url first");
          try {
            const result = startVisits(page, Math.min(missing, 24));
            auto.detail = "Viewers " + visiting + " are below " + auto.min + ". Restored " + (restored + forced) + " connections and opening " + result.queued + " pages.";
          } catch (error) {
            auto.detail = "Viewers " + visiting + " are below " + auto.min + ". Restored " + (restored + forced) + " connections. " + (error.message || "");
          }
        } else {
          auto.detail = "Viewers " + visiting + " are below " + auto.min + ". Restored " + (restored + forced) + " viewer connections. No pages were closed.";
        }
        return;
      }
      if (visiting > auto.max) {
        auto.hurry = false;
        auto.shortSince = 0;
        auto.aim = "ceiling";
        auto.target = auto.max;
        if (auto.armedFrom != null && visiting >= auto.armedFrom) {
          auto.detail = "Viewers are still " + visiting + ". Waiting for GMGN to show the last close before closing more.";
          return;
        }
        const excess = visiting - auto.max;
        const safe = Math.max(0, visiting - auto.min);
        const close = Math.min(4, excess, safe);
        if (close < 1) {
          auto.detail = "Viewers " + visiting + ". Holding above " + auto.min + ".";
          return;
        }
        const ids = shuffle(openIds).slice(0, close);
        for (const id of ids) stopOne(id);
        auto.armedFrom = visiting;
        auto.detail = "Viewers " + visiting + " are above " + auto.max + ". Closed " + ids.length + " pages, staying at or above " + auto.min + ".";
        return;
      }
      auto.hurry = false;
      auto.shortSince = 0;
      const span = auto.max - auto.min;
      const targetOk = typeof auto.target === "number" && auto.target >= auto.min && auto.target <= auto.max;
      if (targetOk && visiting !== auto.target && auto.stuckCount === visiting && auto.stuckTarget === auto.target) {
        auto.stuckTicks = (auto.stuckTicks || 0) + 1;
      } else {
        auto.stuckTicks = 0;
      }
      auto.stuckCount = visiting;
      auto.stuckTarget = auto.target;
      if (!targetOk || visiting === auto.target || auto.stuckTicks >= 2) {
        auto.target = randomTarget(auto.min, auto.max, [visiting, auto.target]);
        auto.stuckTicks = 0;
        auto.armedFrom = null;
      }
      if (auto.target > visiting && ramFit().fit < 1 && visiting > auto.min) {
        auto.target = randomTarget(auto.min, visiting - 1, [visiting, auto.target]);
        auto.armedFrom = null;
      }
      auto.aim = "target";
      const move = auto.target - visiting;
      if (move === 0) {
        auto.armedFrom = null;
        auto.detail = "Viewers " + visiting + ". Target " + auto.target + ".";
        return;
      }
      if (auto.armedFrom != null && ((move > 0 && visiting <= auto.armedFrom) || (move < 0 && visiting >= auto.armedFrom))) {
        auto.detail = "Viewers are still " + visiting + ". Waiting for GMGN to show the last change toward " + auto.target + ".";
        return;
      }
      const cap = Math.min(12, Math.max(1, span === 0 ? 12 : Math.round(span * 0.4)));
      if (move > 0) {
        const page = target && target.page;
        if (!page) throw new Error("Enter a token url first");
        const room = Math.max(0, auto.max - visiting);
        const open = Math.min(move, cap, room);
        if (open < 1) {
          auto.detail = "Viewers " + visiting + ". Target " + auto.target + ".";
          return;
        }
        try {
          const result = startVisits(page, open);
          auto.armedFrom = visiting;
          auto.detail = "Viewers " + visiting + ". Target " + auto.target + ". Opening " + result.queued + " pages.";
        } catch (error) {
          auto.detail = "Viewers " + visiting + ". Target " + auto.target + ". " + (error.message || "");
        }
        return;
      }
      const safe = Math.max(0, visiting - auto.min);
      const close = Math.min(-move, cap, safe);
      if (close < 1) {
        auto.detail = "Viewers " + visiting + ". Target " + auto.target + ". Holding at or above " + auto.min + ".";
        return;
      }
      const ids = shuffle(openIds).slice(0, close);
      for (const id of ids) stopOne(id);
      auto.armedFrom = visiting;
      auto.detail = "Viewers " + visiting + ". Target " + auto.target + ". Closed " + ids.length + " pages, staying at or above " + auto.min + ".";
    } catch (error) {
      auto.detail = error.message || "Auto mode could not change viewers.";
    } finally {
      autoBusy = false;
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
    if (body.on && multiAuto.on) throw new Error("Turn multi auto off before starting auto.");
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
      auto.aim = "hold";
      auto.hurry = false;
      auto.shortSince = 0;
      auto.armedFrom = null;
      auto.waited = false;
      auto.detail = "Auto mode is off.";
      emit();
      return snapshot().auto;
    }
    auto.detail = wasOn ? "Auto mode updated." : "Auto mode is on.";
    if (typeof auto.target === "number" && (auto.target < auto.min || auto.target > auto.max)) auto.target = null;
    auto.armedFrom = null;
    auto.hurry = false;
    auto.stuckTicks = 0;
    emit();
    autoTick().catch(() => {});
    return snapshot().auto;
  }

  function stopMultiAuto(detail) {
    multiAuto.on = false;
    multiAuto.hurry = false;
    multiAuto.nextAt = 0;
    multiAuto.detail = detail || "Multi auto is off.";
    if (multiAutoTimer) clearTimeout(multiAutoTimer);
    multiAutoTimer = null;
    for (const page of multiPages) {
      page.target = null;
      page.armedFrom = null;
      page.waited = false;
      page.autoDetail = "";
    }
  }

  function scheduleMultiAuto() {
    if (multiAutoTimer) clearTimeout(multiAutoTimer);
    multiAutoTimer = null;
    if (!multiAuto.on) return;
    const waitSec = multiAuto.hurry ? Math.min(10, multiAuto.intervalSec) : multiAuto.intervalSec;
    multiAuto.nextAt = Date.now() + waitSec * 1000;
    multiAutoTimer = setTimeout(() => {
      multiAutoTimer = null;
      multiAutoTick().catch(() => {});
    }, waitSec * 1000);
    emit();
  }

  function parseMultiPages(entries) {
    if (!Array.isArray(entries) || !entries.length) throw new Error("Add at least one token url");
    if (entries.length > 8) throw new Error("Use at most 8 pages");
    const parsed = [];
    const seen = new Set();
    for (const entry of entries) {
      const next = parseTarget(entry && entry.url);
      if (seen.has(next.page)) throw new Error("Each page can only be listed once");
      seen.add(next.page);
      parsed.push({ chain: next.chain, token: next.token, page: next.page });
    }
    return parsed;
  }

  function adoptMultiAutoPages(entries) {
    const parsed = parseMultiPages(entries);
    const previous = new Map(multiPages.map((page) => [page.page, page]));
    const keep = new Set(parsed.map((page) => page.page));
    for (const page of multiPages) {
      if (keep.has(page.page)) continue;
      for (const id of page.walletIds) {
        const visit = runtime.get(id);
        if (!visit) continue;
        if (visit.keep || visit.status === "queued" || visit.status === "starting" || visit.status === "holding" || visit.status === "increasing" || visit.status === "reconnecting") {
          stopVisit(id, "stopped", "Stopped");
        }
        visit.multi = false;
        visit.pageTarget = null;
      }
    }
    multiPages = parsed.map((page, index) => {
      const old = previous.get(page.page);
      if (old) return old;
      return {
        id: "p" + (index + 1),
        chain: page.chain,
        token: page.token,
        page: page.page,
        count: 0,
        walletIds: [],
        target: null,
        armedFrom: null,
        waited: false,
        autoDetail: ""
      };
    });
  }

  function freeWallets() {
    const store = readStore();
    const busy = new Set(["queued", "starting", "holding", "increasing", "reconnecting", "loggingin"]);
    const available = store.wallets.filter((wallet) => {
      const visit = walletRuntime(wallet.id);
      return !visit.keep && !busy.has(visit.status);
    }).sort((a, b) => b.createdAt - a.createdAt);
    return signedInWallets(available);
  }

  function openMultiWallets(page, count, alreadyQueued) {
    const room = Math.max(0, MAX_LIVE - liveCount() - (alreadyQueued || 0));
    const chosen = freeWallets().slice(0, Math.min(count, room));
    const pageTarget = { chain: page.chain, token: page.token, page: page.page };
    const ids = [];
    for (const wallet of chosen) {
      const visit = walletRuntime(wallet.id);
      visit.multi = true;
      visit.pageTarget = pageTarget;
      visit.status = "queued";
      visit.detail = "Waiting to open this page";
      visit.url = page.page;
      visit.keep = false;
      page.walletIds.push(wallet.id);
      ids.push(wallet.id);
    }
    page.count = page.walletIds.length;
    return ids;
  }

  function closeMultiWallets(page, count) {
    const openIds = page.walletIds.filter((id) => {
      const visit = runtime.get(id);
      return visit && visit.keep && (visit.status === "increasing" || visit.status === "flat" || visit.status === "holding");
    });
    const ids = shuffle(openIds).slice(0, count);
    for (const id of ids) {
      stopOne(id);
      page.walletIds = page.walletIds.filter((item) => item !== id);
    }
    page.count = page.walletIds.filter((id) => {
      const visit = runtime.get(id);
      return visit && visit.keep;
    }).length;
    return ids.length;
  }

  async function multiAutoTick() {
    if (!multiAuto.on) return;
    try {
      if (batchRunning || loginRunning || urlMoving) {
        multiAuto.detail = urlMoving ? "Waiting while pages open the updated url." : "Waiting for pages that are already opening.";
        return;
      }
      if (!multiPages.length) {
        multiAuto.detail = "Add at least one token url";
        return;
      }
      const opening = [];
      const notes = [];
      for (const page of multiPages) {
        const sample = await readPage({ chain: page.chain, token: page.token, page: page.page });
        if (!multiAuto.on) return;
        const visiting = sample && sample.visiting;
        if (typeof visiting !== "number") {
          page.autoDetail = "Viewer count is not available yet.";
          notes.push(page.autoDetail);
          continue;
        }
        page.lastVisiting = visiting;
        if (visiting < multiAuto.min) {
          settle = { on: false, from: null, until: 0 };
          multiAuto.hurry = true;
          page.target = multiAuto.min;
          const openIds = page.walletIds.filter((id) => {
            const visit = runtime.get(id);
            return visit && visit.keep;
          });
          await repairFloor(openIds);
          const have = page.walletIds.filter((id) => {
            const visit = runtime.get(id);
            return visit && visit.keep;
          }).length;
          const missing = Math.max(0, multiAuto.min - Math.max(visiting, have));
          if (missing > 0) {
            const ids = openMultiWallets(page, Math.min(missing, 24), opening.length);
            opening.push(...ids);
            page.autoDetail = "Viewers " + visiting + " are below " + multiAuto.min + ". Opening " + ids.length + " pages.";
          } else {
            page.autoDetail = "Viewers " + visiting + " are below " + multiAuto.min + ". Keeping the open pages.";
          }
          notes.push(page.autoDetail);
          continue;
        }
        if (visiting > multiAuto.max) {
          page.target = multiAuto.max;
          if (page.armedFrom != null && visiting >= page.armedFrom) {
            page.autoDetail = "Viewers are still " + visiting + ". Waiting for GMGN to show the last close.";
            notes.push(page.autoDetail);
            continue;
          }
          const excess = visiting - multiAuto.max;
          const safe = Math.max(0, visiting - multiAuto.min);
          const close = Math.min(4, excess, safe);
          const closed = close > 0 ? closeMultiWallets(page, close) : 0;
          if (closed) page.armedFrom = visiting;
          page.autoDetail = closed
            ? "Viewers " + visiting + " are above " + multiAuto.max + ". Closed " + closed + " pages."
            : "Viewers " + visiting + ". Holding above " + multiAuto.min + ".";
          notes.push(page.autoDetail);
          continue;
        }
        const span = multiAuto.max - multiAuto.min;
        const targetOk = typeof page.target === "number" && page.target >= multiAuto.min && page.target <= multiAuto.max;
        if (targetOk && visiting !== page.target && page.stuckCount === visiting && page.stuckTarget === page.target) {
          page.stuckTicks = (page.stuckTicks || 0) + 1;
        } else {
          page.stuckTicks = 0;
        }
        page.stuckCount = visiting;
        page.stuckTarget = page.target;
        if (!targetOk || visiting === page.target || page.stuckTicks >= 2) {
          page.target = randomTarget(multiAuto.min, multiAuto.max, [visiting, page.target]);
          page.stuckTicks = 0;
          page.armedFrom = null;
        }
        if (page.target > visiting && ramFit().fit < 1 && visiting > multiAuto.min) {
          page.target = randomTarget(multiAuto.min, visiting - 1, [visiting, page.target]);
          page.armedFrom = null;
        }
        const move = page.target - visiting;
        if (move === 0) {
          page.armedFrom = null;
          page.autoDetail = "Viewers " + visiting + ". Target " + page.target + ".";
        } else if (page.armedFrom != null && ((move > 0 && visiting <= page.armedFrom) || (move < 0 && visiting >= page.armedFrom))) {
          page.autoDetail = "Viewers are still " + visiting + ". Waiting for GMGN to show the last change toward " + page.target + ".";
        } else if (move > 0) {
          const cap = Math.min(12, Math.max(1, span === 0 ? 12 : Math.round(span * 0.4)));
          const room = Math.max(0, multiAuto.max - visiting);
          const ids = openMultiWallets(page, Math.min(move, cap, room), opening.length);
          opening.push(...ids);
          if (ids.length) page.armedFrom = visiting;
          page.autoDetail = "Viewers " + visiting + ". Target " + page.target + ". Opening " + ids.length + " pages.";
        } else {
          const cap = Math.min(12, Math.max(1, span === 0 ? 12 : Math.round(span * 0.4)));
          const safe = Math.max(0, visiting - multiAuto.min);
          const close = Math.min(-move, cap, safe);
          if (page.armedFrom != null && visiting >= page.armedFrom) {
            page.autoDetail = "Viewers are still " + visiting + ". Waiting for GMGN to show the last change toward " + page.target + ".";
          } else {
            const closed = close > 0 ? closeMultiWallets(page, close) : 0;
            if (closed) page.armedFrom = visiting;
            page.autoDetail = closed
              ? "Viewers " + visiting + ". Target " + page.target + ". Closed " + closed + " pages."
              : "Viewers " + visiting + ". Target " + page.target + ".";
          }
        }
        notes.push(page.autoDetail);
      }
      multiAuto.hurry = multiPages.some((page) => typeof page.lastVisiting === "number" && page.lastVisiting < multiAuto.min);
      if (opening.length) {
        pending = opening.slice();
        listed = true;
        emit();
        runBatch(opening).catch(() => {});
      }
      multiAuto.detail = notes.filter(Boolean).join(" ");
    } catch (error) {
      multiAuto.detail = error.message || "Multi auto could not change viewers.";
    } finally {
      if (multiAuto.on) scheduleMultiAuto();
    }
  }

  function setMultiAuto(body) {
    const min = Math.round(Number(body.min));
    const max = Math.round(Number(body.max));
    const intervalSec = Math.round(Number(body.intervalSec));
    if (!Number.isFinite(min) || min < 0 || min > MAX_LIVE) throw new Error("Minimum viewers must be from 0 to " + MAX_LIVE);
    if (!Number.isFinite(max) || max < min || max > MAX_LIVE) throw new Error("Maximum viewers must be from the minimum up to " + MAX_LIVE);
    if (!Number.isFinite(intervalSec) || intervalSec < 10 || intervalSec > 3600) throw new Error("Change interval must be from 10 to 3600 seconds");
    const wasOn = multiAuto.on;
    multiAuto.min = min;
    multiAuto.max = max;
    multiAuto.intervalSec = intervalSec;
    if (!body.on) {
      stopMultiAuto("Multi auto is off.");
      emit();
      return snapshot().multiAuto;
    }
    if (auto.on) throw new Error("Turn auto off before starting multi auto.");
    adoptMultiAutoPages(body.pages);
    multiAuto.on = true;
    multiAuto.detail = wasOn ? "Multi auto updated." : "Multi auto is on.";
    for (const page of multiPages) {
      if (typeof page.target === "number" && (page.target < multiAuto.min || page.target > multiAuto.max)) page.target = null;
      page.armedFrom = null;
    }
    emit();
    multiAutoTick().catch(() => {});
    return snapshot().multiAuto;
  }

  setInterval(() => {
    if (auto.on || multiAuto.on) emit();
  }, 1000);

  return {
    snapshot,
    createWallets,
    watch,
    startLogins,
    startHides,
    startVisits,
    stopOne,
    stopAll,
    logoutAll,
    startMulti,
    stopMulti,
    stopMultiPage(pageId) {
      const page = multiPages.find((item) => item.id === pageId || item.page === pageId);
      if (!page) throw new Error("That page is not open");
      for (const id of page.walletIds.slice()) {
        const visit = runtime.get(id);
        if (!visit) continue;
        if (visit.keep || visit.status === "queued" || visit.status === "starting" || visit.status === "holding" || visit.status === "increasing" || visit.status === "reconnecting") {
          stopVisit(id, "stopped", "Stopped");
        }
        visit.multi = false;
        visit.pageTarget = null;
      }
      page.walletIds = [];
      page.count = 0;
      noteSettle(null);
      emit();
      return { ok: true };
    },
    shutdown() {
      stopAll();
      shutdownBrowser();
    },
    setAuto,
    setMultiAuto,
    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot());
      return () => listeners.delete(listener);
    }
  };
}

module.exports = { createDesk, parseTarget, MAX_CREATE, MAX_LIVE };
