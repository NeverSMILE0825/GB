"use strict";

// Same sign-in as GMGN's Phantom button: wallet_type "Phantom", the page's
// own device id, then the token page socket. A viewer is a page that stays
// open. The count falls about 30 seconds after a socket that is not the
// page's own, so this keeps a real Chrome token page signed in and lets
// that page heartbeat. The access token is refreshed before it expires.

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const nacl = require("./vendor/nacl.min.js");

const TOKEN = process.argv[2] || "0x058fb4f190e88e0adf2167eb72a9fcb708b435cc";
const HOLD = Math.max(1, Number(process.argv[3] || 2));
const START = Math.max(0, Number(process.argv[4] || 0));
const PAGE = "https://gmgn.ai/eth/token/" + TOKEN;
const ENV_PATH = path.join(__dirname, ".env");
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const CLIENT = "gmgn_web_20261214-1896-465c7db7";
const APP_VER = "20261214-1896-465c7db7";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BASE_PORT = 9340;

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

function readEnv() {
  if (!fs.existsSync(ENV_PATH)) return "";
  return fs.readFileSync(ENV_PATH, "utf8");
}

function envGet(text, key) {
  const m = text.match(new RegExp("^" + key + "=(.*)$", "m"));
  return m ? m[1].trim() : "";
}

function envSet(text, key, value) {
  if (new RegExp("^" + key + "=", "m").test(text)) {
    return text.replace(new RegExp("^" + key + "=.*$", "m"), key + "=" + value);
  }
  return text.replace(/\s*$/, "") + "\n" + key + "=" + value + "\n";
}

function slotNames(slot) {
  if (slot === 0) return { secret: "PHANTOM_API_SECRET", address: "PHANTOM_API_ADDRESS" };
  const n = slot + 1;
  return { secret: "PHANTOM_API_" + n + "_SECRET", address: "PHANTOM_API_" + n + "_ADDRESS" };
}

function loadKeypair(slot) {
  const names = slotNames(slot);
  let text = readEnv();
  const saved = envGet(text, names.secret);
  let secret;
  if (saved) {
    secret = b58decode(saved);
  } else {
    const pair = nacl.sign.keyPair();
    secret = pair.secretKey;
    text = envSet(text, names.address, b58encode(pair.publicKey));
    text = envSet(text, names.secret, b58encode(secret));
    fs.writeFileSync(ENV_PATH, text);
  }
  const pair = nacl.sign.keyPair.fromSecretKey(secret);
  return { publicKey: pair.publicKey, secretKey: pair.secretKey, address: b58encode(pair.publicKey) };
}

function curl(cookieFile, url, body, wantDate) {
  const headerFile = wantDate ? path.join(require("os").tmpdir(), "gmgn-login-date-" + crypto.randomBytes(6).toString("hex") + ".txt") : "";
  const args = ["-sS", "-b", cookieFile, "-c", cookieFile, "-A", UA, "-H", "origin: https://gmgn.ai", "-H", "referer: " + PAGE];
  if (headerFile) args.push("-D", headerFile);
  if (body) {
    const file = path.join(require("os").tmpdir(), "gmgn-login-body-" + path.basename(cookieFile) + ".json");
    fs.writeFileSync(file, body);
    args.push("-H", "content-type: application/json", "--data-binary", "@" + file);
  }
  args.push(url);
  const stdout = execFileSync("curl.exe", args, { encoding: "utf8" });
  if (!wantDate) return stdout;
  let date = "";
  try {
    const headers = fs.readFileSync(headerFile, "utf8");
    const match = headers.match(/^date:\s*(.+)$/im);
    date = match ? match[1].trim() : "";
  } catch (error) { /* the body still decides the login */ }
  try { fs.unlinkSync(headerFile); } catch (error) { /* already gone */ }
  return { body: stdout, date };
}

function viewerStat(cookieFile) {
  const raw = curl(cookieFile, "https://gmgn.ai/api/v1/token_viewer_stat/eth/" + TOKEN);
  const json = JSON.parse(raw);
  return {
    visiting: json.data && json.data.visiting_count,
    lurkers: json.data && json.data.lurker_count,
    traders: json.data && json.data.trader_count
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

function loginPhantom(key, params, cookieFile) {
  const query = new URLSearchParams(params).toString();
  const nonceReply = curl(
    cookieFile,
    "https://gmgn.ai/account/login/get_nonce?" + query + "&" + new URLSearchParams({ address: key.address, wallet_type: "Phantom" }).toString(),
    null,
    true
  );
  noteServerDate(nonceReply.date);
  const nonceJson = JSON.parse(nonceReply.body);
  const nonce = nonceJson.data && nonceJson.data.nonce;
  if (!nonce) throw new Error("nonce " + (nonceJson.message || nonceJson.code));
  const stamped = nonceReply.date ? new Date(nonceReply.date) : new Date();
  const issued = Number.isNaN(stamped.getTime()) ? new Date() : stamped;
  const expiration = new Date(issued.getTime() + 300000).toISOString();
  const message = signInMessage(key.address, nonce, issued.toISOString(), expiration);
  const signature = b58encode(nacl.sign.detached(new TextEncoder().encode(message), key.secretKey));
  const login = JSON.parse(curl(cookieFile, "https://gmgn.ai/account/login/wallet?" + query, JSON.stringify({
    message,
    signature,
    wallet_type: "Phantom"
  })));
  const tokens = pickTokens(login);
  if (!tokens.access) throw new Error("login " + (login.message || login.code));
  return tokens;
}

function refreshAccess(params, cookieFile, refreshToken) {
  const query = new URLSearchParams(params).toString();
  const login = JSON.parse(curl(
    cookieFile,
    "https://gmgn.ai/account/account/refresh_access_token?" + query,
    JSON.stringify({ refresh_token: refreshToken })
  ));
  const tokens = pickTokens(login);
  if (!tokens.access) throw new Error("refresh " + (login.message || login.code));
  if (!tokens.refresh) tokens.refresh = refreshToken;
  return tokens;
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
            const timer = setTimeout(() => rej(new Error("cdp " + method)), 20000);
            pending.set(id, { res, rej, timer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        }
      });
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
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
      const list = await fetch("http://127.0.0.1:" + port + "/json/list").then((r) => r.json());
      const tab = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl && /gmgn\.ai/.test(item.url || ""));
      if (tab) return tab;
    } catch (e) { /* chrome still starting */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("chrome tab missing");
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
  for (let i = 0; i < 40; i += 1) {
    try {
      const value = await pageValue(cdp, "({href:location.href,device:localStorage.getItem('key_device_id'),fp:localStorage.getItem('key_fp_did'),tab:window.tabId||''})");
      if (value && value.device && value.fp) return value;
      last = value && value.href || "no ids";
    } catch (error) {
      last = error.message || String(error);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("page ids missing: " + last);
}

async function attachLogin(cdp, session) {
  const expression = `(async()=>{const access=${JSON.stringify(session.access)};const address=${JSON.stringify(session.address)};const token=${JSON.stringify(TOKEN)};let req;window.webpackChunk_N_E.push([[Date.now()],{},(r)=>{req=r;}]);const mgr=req(133226).A.getIns();mgr.setTokens({address,access_token:access},'sol');mgr.setTokens({address,access_token:access},'eth');const socket=req(550480).getQuotationSocketMgr().webSocket;if(!socket||socket.readyState!==1)return {ready:socket&&socket.readyState};socket.send(JSON.stringify({action:'subscribe',channel:'token_page',f:'w',id:'stay${session.slot}',data:[{chain:'eth',token_address:token}],access_token:access}));socket.send(JSON.stringify({action:'subscribe',channel:'token_stat',f:'w',id:'staystat${session.slot}',data:[{chain:'eth',addresses:token}]}));if(!window.__stayBeat){window.__stayBeat=setInterval(()=>{try{let req2;window.webpackChunk_N_E.push([[Date.now()],{},(r)=>{req2=r;}]);const live=req2(550480).getQuotationSocketMgr().webSocket;const atom=req2(133226).A.getIns()._impl.getTokenAtom();const next=(atom.sol&&atom.sol.access_token)||(atom.eth&&atom.eth.access_token)||access;if(live&&live.readyState===1&&next)live.send(JSON.stringify({action:'subscribe',channel:'token_page',f:'w',id:'stay${session.slot}',data:[{chain:'eth',token_address:token}],access_token:next}));}catch(e){}},15000);}return {ready:socket.readyState};})()`;
  let last = null;
  for (let i = 0; i < 20; i += 1) {
    try {
      last = await pageValue(cdp, expression, true);
      if (last && last.ready === 1) return last;
    } catch (error) {
      last = { error: error.message };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("page socket " + JSON.stringify(last));
}

function openChrome(slot) {
  const port = BASE_PORT + slot;
  const profile = path.join(require("os").tmpdir(), "gmgn-stay-" + slot);
  const chrome = spawn(CHROME, [
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + profile,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--new-window",
    PAGE
  ], { detached: true, stdio: "ignore" });
  chrome.unref();
  return { port, chrome };
}

async function holdPage(key, slot) {
  const opened = openChrome(slot);
  const tab = await waitForTab(opened.port);
  const cdp = await connectCdp(tab.webSocketDebuggerUrl);
  const ids = await waitForIds(cdp);
  const params = {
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
  const cookieFile = path.join(require("os").tmpdir(), "gmgn-stay-" + slot + ".cookies");
  let tokens = loginPhantom(key, params, cookieFile);
  await attachLogin(cdp, { access: tokens.access, address: key.address, slot });
  visits[slot] = { address: key.address, open: true, port: opened.port };
  const refreshLater = () => {
    const wait = Math.max(60 * 1000, expireMs(tokens.expireAt) - serverNow() - 5 * 60 * 1000);
    setTimeout(async () => {
      try {
        if (tokens.refresh) tokens = refreshAccess(params, cookieFile, tokens.refresh);
        else tokens = loginPhantom(key, params, cookieFile);
        await attachLogin(cdp, { access: tokens.access, address: key.address, slot });
        refreshLater();
      } catch (error) {
        visits[slot] = { address: key.address, open: false, reason: error.message || String(error) };
        setTimeout(async () => {
          try {
            tokens = loginPhantom(key, params, cookieFile);
            await attachLogin(cdp, { access: tokens.access, address: key.address, slot });
            visits[slot] = { address: key.address, open: true, port: opened.port };
          } catch (again) {
            visits[slot] = { address: key.address, open: false, reason: again.message || String(again) };
          }
          refreshLater();
        }, 5000);
      }
    }, wait);
  };
  refreshLater();
}

const visits = [];
const statCookies = path.join(require("os").tmpdir(), "gmgn-hold-stat.cookies");

async function main() {
  process.on("uncaughtException", (error) => {
    console.error("EX", error && error.stack || error);
  });
  process.on("unhandledRejection", (error) => {
    console.error("REJ", error && error.stack || error);
  });
  const before = viewerStat(statCookies);
  const addresses = [];
  for (let slot = START; slot < START + HOLD; slot += 1) {
    const key = loadKeypair(slot);
    addresses.push(key.address);
    await holdPage(key, slot);
  }
  const started = Date.now();
  console.log(JSON.stringify({ holding: HOLD, wallet_type: "Phantom", token: TOKEN, addresses, before }));
  setInterval(() => {
    try {
      const now = viewerStat(statCookies);
      const open = visits.filter((visit) => visit && visit.open).length;
      console.log(JSON.stringify({
        open,
        visiting: now.visiting,
        lurkers: now.lurkers,
        seconds: Math.round((Date.now() - started) / 1000)
      }));
    } catch (error) {
      console.log(JSON.stringify({ stat: error.message || String(error) }));
    }
  }, 15000);
}

main().catch((error) => {
  console.error("FAIL", error && error.stack || error);
  process.exit(1);
});
