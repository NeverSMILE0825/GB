"use strict";

// Same sequence as GMGN's Phantom button. The wallet_type is the
// WalletNames.phantom value ("Phantom"), which is what the site shows
// as a Phantom login. MetaMask's displayed value is "metamask".
// The websocket then uses this login's device id and subscribes to the
// same token channels as the token page, with the access token on
// token_page. That is the visit GMGN counts.

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const { execFileSync } = require("child_process");
const nacl = require("./vendor/nacl.min.js");

const TOKEN = process.argv[2] || "0x058fb4f190e88e0adf2167eb72a9fcb708b435cc";
const ENV_PATH = path.join(__dirname, ".env");
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const CLIENT = "gmgn_web_20261210-1795-35c2c211";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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

function loadKeypair() {
  let text = readEnv();
  const saved = envGet(text, "PHANTOM_API_SECRET");
  let secret;
  if (saved) {
    secret = b58decode(saved);
  } else {
    const pair = nacl.sign.keyPair();
    secret = pair.secretKey;
    text = envSet(text, "PHANTOM_API_ADDRESS", b58encode(pair.publicKey));
    text = envSet(text, "PHANTOM_API_SECRET", b58encode(secret));
    fs.writeFileSync(ENV_PATH, text);
  }
  const pair = nacl.sign.keyPair.fromSecretKey(secret);
  return { publicKey: pair.publicKey, secretKey: pair.secretKey, address: b58encode(pair.publicKey) };
}

function curl(cookieFile, url, body) {
  const args = ["-sS", "-b", cookieFile, "-c", cookieFile, "-A", UA, "-H", "origin: https://gmgn.ai", "-H", "referer: https://gmgn.ai/eth/token/" + TOKEN];
  if (body) {
    const file = path.join(require("os").tmpdir(), "gmgn-login-body.json");
    fs.writeFileSync(file, body);
    args.push("-H", "content-type: application/json", "--data-binary", "@" + file);
  }
  args.push(url);
  return execFileSync("curl.exe", args, { encoding: "utf8" });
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

async function main() {
  const key = loadKeypair();
  const deviceId = crypto.randomUUID();
  const params = {
    device_id: deviceId,
    tab_id: crypto.randomBytes(8).toString("hex"),
    fp_did: "v" + crypto.randomBytes(16).toString("hex"),
    client_id: CLIENT,
    from_app: "gmgn",
    app_ver: "20261210-1795-35c2c211",
    tz_name: "America_New_York",
    tz_offset: "-18000",
    app_lang: "en-US",
    os: "web",
    uuid: crypto.randomBytes(8).toString("hex")
  };
  const cookieFile = path.join(require("os").tmpdir(), "gmgn-login-" + deviceId + ".cookies");
  const query = (extra) => new URLSearchParams({ ...params, ...extra }).toString();
  const before = viewerStat(cookieFile);
  const nonceJson = JSON.parse(curl(cookieFile, "https://gmgn.ai/account/login/get_nonce?" + query({ address: key.address, wallet_type: "Phantom" })));
  const nonce = nonceJson.data && nonceJson.data.nonce;
  if (!nonce) throw new Error("nonce " + (nonceJson.message || nonceJson.code));
  const issued = new Date();
  const expiration = new Date(issued.getTime() + 300000).toISOString();
  const message = signInMessage(key.address, nonce, issued.toISOString(), expiration);
  const signature = b58encode(nacl.sign.detached(new TextEncoder().encode(message), key.secretKey));
  const login = JSON.parse(curl(cookieFile, "https://gmgn.ai/account/login/wallet?" + query(), JSON.stringify({
    message,
    signature,
    wallet_type: "Phantom"
  })));
  const access = login.data && login.data.access_token && login.data.access_token.token;
  if (!access) throw new Error("login " + (login.message || login.code));
  const ws = new WebSocket("wss://ws.gmgn.ai/v2/ws?" + query(), { headers: { Origin: "https://gmgn.ai", "User-Agent": UA } });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("websocket failed")));
  });
  const send = (channel, data, withToken) => {
    const frame = {
      action: "subscribe",
      channel,
      f: "w",
      id: crypto.randomBytes(8).toString("hex"),
      data
    };
    if (withToken) frame.access_token = access;
    ws.send(JSON.stringify(frame));
  };
  send("token_page", [{ chain: "eth", token_address: TOKEN }], true);
  send("token_stat", [{ chain: "eth", addresses: TOKEN }], false);
  send("token_general_stat_num", [{ chain: "eth", addresses: TOKEN }], false);
  send("token_trade_stat", [{ chain: "eth", addresses: TOKEN }], false);
  const beat = setInterval(() => {
    if (ws.readyState === 1) {
      const now = Date.now();
      ws.send(JSON.stringify({ action: "heartbeat", client_ts: now, srv_ts: now }));
    }
  }, 2000);
  let during = before;
  for (let i = 0; i < 4; i += 1) {
    await new Promise((r) => setTimeout(r, 5000));
    during = viewerStat(cookieFile);
    if (during.visiting > before.visiting) break;
  }
  clearInterval(beat);
  ws.close();
  console.log(JSON.stringify({
    address: key.address,
    wallet_type: "Phantom",
    token: TOKEN,
    before,
    during
  }));
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
