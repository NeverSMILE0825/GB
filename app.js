const STEPS = [
  {
    title: "Choose Phantom on gmgn.ai",
    summary: "One Solana signature covers Ethereum too.",
    screen: "choose",
    detail: () =>
      "You type gmgn.ai yourself, then choose Phantom. That click selects an identity. It does not move funds. GMGN requires a Solana account in Phantom, then creates the Ethereum wallet itself."
  },
  {
    title: "Confirm the account",
    summary: "The wallet shares the public address.",
    screen: "connect",
    detail: () =>
      "You confirm the account inside Phantom. Use the account Phantom created for you, so Solana and Ethereum both exist there. An imported Solana-only key stays Solana-only inside Phantom. The site receives the address and nothing it can spend."
  },
  {
    title: "Read the sign-in message",
    summary: "The domain line should read gmgn.ai.",
    screen: "message",
    detail: () =>
      "GMGN prepares a sign-in message: the site, your address, and a one-time value. The sentence in the middle can vary. The domain line reads gmgn.ai."
  },
  {
    title: "Approve once",
    summary: "A message signature spends no gas.",
    screen: "approve",
    detail: () =>
      "You approve the message in Phantom. The prompt spends no gas and moves no tokens. A token-approval prompt on a login screen is a fake page."
  },
  {
    title: "GMGN checks the signature",
    summary: "The address has to match the signature.",
    screen: "check",
    detail: () =>
      "GMGN accepts the login when the signature belongs to that address. You wait on this check. There is no second signature."
  },
  {
    title: "The account appears",
    summary: "Session and chain wallets are created for you.",
    screen: "done",
    detail: () =>
      "After that single approval, GMGN creates the account on a first login, starts the session, and generates a hosted Solana wallet plus one EVM address for Ethereum, Base, and BNB Chain. Tokens already in Phantom stay there until you deposit."
  }
];

const mock = document.querySelector("#mock");
const stepsEl = document.querySelector("#steps");
const stepCount = document.querySelector("#step-count");
const meterBar = document.querySelector("#meter-bar");
const playBtn = document.querySelector("#play");
const statusEl = document.querySelector("#lab-status");
const addressEl = document.querySelector("#lab-address");
const messageEl = document.querySelector("#lab-message");
const resultEl = document.querySelector("#lab-result");
const errorEl = document.querySelector("#lab-error");
const nextEl = document.querySelector("#lab-next");
const connectBtn = document.querySelector("#connect");
const signBtn = document.querySelector("#sign");
const disconnectBtn = document.querySelector("#disconnect");
const copyBtn = document.querySelector("#copy");

let index = 0;
let playing = false;
let timer = 0;
const lab = {
  provider: null,
  address: "",
  nonce: "",
  issuedAt: ""
};

function buildSteps() {
  stepsEl.replaceChildren();
  STEPS.forEach((step, stepIndex) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.step = String(stepIndex);
    const number = document.createElement("span");
    number.className = "num";
    number.textContent = String(stepIndex + 1).padStart(2, "0");
    const text = document.createElement("span");
    const title = document.createElement("strong");
    title.textContent = step.title;
    const summary = document.createElement("em");
    summary.textContent = step.summary;
    text.append(title, summary);
    button.append(number, text);
    item.append(button);
    stepsEl.append(item);
  });
}

function paintSteps() {
  stepsEl.querySelectorAll("button").forEach((button, stepIndex) => {
    if (stepIndex === index) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  });
  stepCount.textContent = `Step ${index + 1} of ${STEPS.length}`;
  meterBar.style.width = `${((index + 1) / STEPS.length) * 100}%`;
  playBtn.textContent = playing ? "Pause" : index === STEPS.length - 1 ? "Replay" : "Play";
}

function choice(name, note, picked) {
  return `<div class="choice${picked ? " is-pick" : ""}"><strong>${name}</strong><span>${note}</span></div>`;
}

function screenChoose() {
  return `
    <div class="sheet">
      <p class="eyebrow">Diagram</p>
      <h3>Log in</h3>
      <div class="choices">
        ${choice("Telegram", "Separate account", false)}
        ${choice("Phantom", "Solana and Ethereum", true)}
        ${choice("MetaMask", "Separate account", false)}
        ${choice("Email", "Separate account", false)}
      </div>
    </div>`;
}

function screenConnect() {
  return `
    <div class="pop">
      <p class="eyebrow">Phantom</p>
      <h3>Connect to gmgn.ai</h3>
      <p>Confirm the account. The wallet shares its public address.</p>
      <div class="account"><span class="dot"></span><span>The account you select</span></div>
      <div class="pill pulse">Connect</div>
    </div>`;
}

function screenMessage() {
  return `
    <div class="sheet">
      <p class="eyebrow">Example fields</p>
      <h3>Sign-in message</h3>
      <pre class="msg">gmgn.ai wants you to sign in with your Solana account:
YourSolanaAddress

URI: https://gmgn.ai
Version: 1
Chain ID: mainnet
Nonce: a one-time value
Issued At: the time you approve</pre>
      <p class="fine">Example of the fields. The signature is Solana. GMGN creates the Ethereum wallet after it. The domain line reads gmgn.ai.</p>
    </div>`;
}

function screenApprove() {
  return `
    <div class="pop">
      <p class="eyebrow">Phantom</p>
      <h3>Sign in to gmgn.ai</h3>
      <p>Read the domain, then approve. This prompt spends no gas and moves no tokens.</p>
      <pre class="msg">gmgn.ai wants you to sign in with your Solana account:
YourSolanaAddress</pre>
      <div class="pill pulse">Approve</div>
    </div>`;
}

function screenCheck() {
  const items = [
    "The domain line is gmgn.ai",
    "The signature matches the address",
    "This message is the login you just approved"
  ];
  return `
    <div class="sheet">
      <p class="eyebrow">gmgn.ai</p>
      <h3>Checking the signature</h3>
      <ul class="checks">
        ${items.map((item, itemIndex) => `<li style="animation-delay:${itemIndex * 140}ms">${item}</li>`).join("")}
      </ul>
    </div>`;
}

function screenDone() {
  const rows = [
    ["Account", "Created on the first login"],
    ["Session", "Started"],
    ["Solana", "New hosted address"],
    ["Ethereum", "EVM address, shared with Base and BNB Chain"],
    ["Tron", "New hosted address"]
  ];
  return `
    <div class="sheet">
      <p class="eyebrow">Automatic after approval</p>
      <h3>You are in</h3>
      <ul class="wallets">
        ${rows.map((row, rowIndex) => `<li style="animation-delay:${rowIndex * 100}ms"><strong>${row[0]}</strong><span>${row[1]}</span></li>`).join("")}
      </ul>
    </div>`;
}

const SCREENS = {
  choose: screenChoose,
  connect: screenConnect,
  message: screenMessage,
  approve: screenApprove,
  check: screenCheck,
  done: screenDone
};

function renderMock() {
  const step = STEPS[index];
  mock.innerHTML = `
    <div class="browser">
      <div class="chrome">
        <span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
        <span class="url">Diagram · gmgn.ai</span>
      </div>
      <div class="screen">${SCREENS[step.screen]()}</div>
    </div>
    <p class="caption">${step.detail()}</p>`;
}

function setStep(next) {
  index = Math.max(0, Math.min(STEPS.length - 1, next));
  paintSteps();
  renderMock();
}

function pause() {
  playing = false;
  window.clearTimeout(timer);
  paintSteps();
}

function schedule() {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (!playing) return;
    if (index >= STEPS.length - 1) {
      pause();
      return;
    }
    setStep(index + 1);
    schedule();
  }, 3600);
}

function play() {
  if (playing) {
    pause();
    return;
  }
  if (index >= STEPS.length - 1) setStep(0);
  playing = true;
  paintSteps();
  schedule();
}

function scrollToId(id) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.getElementById(id).scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
}

function showError(text) {
  errorEl.hidden = !text;
  errorEl.textContent = text || "";
}

function setStatus(text) {
  statusEl.textContent = text;
}

function getProvider() {
  const phantom = window.phantom && window.phantom.solana;
  if (phantom && phantom.isPhantom) return phantom;
  if (window.solana && window.solana.isPhantom) return window.solana;
  return null;
}

function randomNonce() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let nonce = "";
  for (const byte of bytes) nonce += alphabet[byte % alphabet.length];
  return nonce;
}

function practiceInputs() {
  return [
    "Phantom will ask you to sign a message for this page.",
    "",
    `Domain: ${location.host}`,
    `Address: ${lab.address}`,
    "Statement: Practice sign-in for this local guide. This signature stays in this browser.",
    `URI: ${location.origin}`,
    "Version: 1",
    "Chain ID: mainnet",
    `Nonce: ${lab.nonce}`,
    `Issued At: ${lab.issuedAt}`
  ].join("\n");
}

function showPreview() {
  messageEl.hidden = false;
  messageEl.textContent = practiceInputs();
}

function clearResult() {
  resultEl.hidden = true;
  resultEl.replaceChildren();
  nextEl.hidden = true;
}

function isUserReject(error) {
  const code = error && error.code;
  const text = String((error && error.message) || error || "");
  return code === 4001 || /reject|declin|cancel/i.test(text);
}

function errorText(error, fallback) {
  if (isUserReject(error)) return "The wallet closed the prompt. Approve it when you want to finish the practice signature.";
  const text = error && error.message ? String(error.message) : "";
  return text || fallback;
}

function asBytes(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return null;
}

function signatureBytes(value) {
  const bytes = asBytes(value);
  if (bytes) return bytes;
  if (typeof value === "string") return base58Decode(value);
  return null;
}

function fieldValue(text, label) {
  const line = text.split("\n").find((item) => item.startsWith(`${label}:`));
  return line ? line.slice(label.length + 1).trim() : "";
}

function fillResult(rows) {
  resultEl.replaceChildren();
  rows.forEach(([term, value, kind]) => {
    const dt = document.createElement("dt");
    dt.textContent = term;
    const dd = document.createElement("dd");
    dd.textContent = value;
    if (kind) dd.className = kind;
    resultEl.append(dt, dd);
  });
  resultEl.hidden = false;
}

function connectedUi(address) {
  lab.address = address;
  addressEl.textContent = address;
  connectBtn.hidden = true;
  signBtn.hidden = false;
  disconnectBtn.hidden = false;
  copyBtn.hidden = false;
  signBtn.textContent = "Sign practice message";
}

async function connectWallet() {
  showError("");
  clearResult();
  const provider = getProvider();
  if (!provider) {
    setStatus("Phantom is not connected.");
    showError("This browser has no Phantom provider. Install Phantom, refresh, and connect again. The diagram above still plays the full login.");
    return;
  }
  connectBtn.disabled = true;
  setStatus("Waiting for Phantom…");
  try {
    const response = await provider.connect();
    const address = (response && response.publicKey && response.publicKey.toString())
      || (provider.publicKey && provider.publicKey.toString());
    if (!address) throw new Error("Phantom returned no address.");
    lab.provider = provider;
    lab.nonce = randomNonce();
    lab.issuedAt = new Date().toISOString();
    connectedUi(address);
    showPreview();
    setStatus("Phantom is connected. Read the fields, then approve the practice message.");
  } catch (error) {
    setStatus("Phantom is not connected.");
    showError(errorText(error, "Phantom closed the connection request."));
  } finally {
    connectBtn.disabled = false;
  }
}

async function requestSignature(provider) {
  const statement = "Practice sign-in for this local guide. This signature stays in this browser.";
  if (typeof provider.signIn === "function") {
    const raw = await provider.signIn({
      statement,
      uri: location.origin,
      version: "1",
      chainId: "mainnet",
      nonce: lab.nonce,
      issuedAt: lab.issuedAt
    });
    const output = Array.isArray(raw) ? raw[0] : raw;
    const account = output && output.account;
    const address = (account && account.address)
      || (account && account.publicKey && account.publicKey.toString && account.publicKey.toString())
      || lab.address;
    return {
      messageBytes: asBytes(output && output.signedMessage),
      signature: signatureBytes(output && output.signature),
      address
    };
  }
  const message = [
    `${location.host} wants you to sign in with your Solana account:`,
    lab.address,
    "",
    statement,
    "",
    `URI: ${location.origin}`,
    "Version: 1",
    "Chain ID: mainnet",
    `Nonce: ${lab.nonce}`,
    `Issued At: ${lab.issuedAt}`
  ].join("\n");
  const signed = await provider.signMessage(new TextEncoder().encode(message), "utf8");
  return {
    messageBytes: new TextEncoder().encode(message),
    signature: signatureBytes(signed && (signed.signature || signed)),
    address: lab.address
  };
}

async function signPractice() {
  if (!lab.provider || !lab.address) return;
  showError("");
  clearResult();
  lab.nonce = randomNonce();
  lab.issuedAt = new Date().toISOString();
  showPreview();
  signBtn.disabled = true;
  setStatus("Waiting for the signature in Phantom…");
  try {
    const signed = await requestSignature(lab.provider);
    if (!signed.messageBytes || !signed.signature) {
      throw new Error("Phantom returned a signature this page could not read.");
    }
    const text = new TextDecoder().decode(signed.messageBytes);
    messageEl.textContent = text;
    const domainLine = text.split("\n")[0] || "";
    const domain = domainLine.split(" wants you to sign in")[0] || location.host;
    const nonce = fieldValue(text, "Nonce");
    const keyBytes = base58Decode(signed.address);
    if (keyBytes.length !== 32 || signed.signature.length !== 64) {
      throw new Error("The signature or address is the wrong length for an Ed25519 check.");
    }
    if (!window.nacl || !window.nacl.sign) throw new Error("The signature checker did not load.");
    const matches = window.nacl.sign.detached.verify(signed.messageBytes, signed.signature, keyBytes);
    fillResult([
      ["Address", signed.address],
      ["Domain", domain, domain === location.host ? "ok" : "error"],
      ["Nonce", nonce || lab.nonce],
      ["Signature", base58Encode(signed.signature)],
      ["Check", matches ? "Matches this address" : "Does not match this address", matches ? "ok" : "error"]
    ]);
    const local = matches && domain === location.host;
    nextEl.hidden = !local;
    signBtn.textContent = "Sign a new message";
    setStatus(local
      ? "The practice signature matches. It stayed in this browser."
      : "The wallet answered, and the check is on screen.");
  } catch (error) {
    setStatus("Phantom is connected. The practice signature is still open.");
    showError(errorText(error, "Phantom did not return a signature."));
  } finally {
    signBtn.disabled = false;
  }
}

async function disconnectWallet() {
  try {
    if (lab.provider && lab.provider.disconnect) await lab.provider.disconnect();
  } catch (error) {
    showError(errorText(error, "Phantom kept the connection. The guide has cleared its own copy."));
  }
  lab.provider = null;
  lab.address = "";
  addressEl.textContent = "";
  connectBtn.hidden = false;
  signBtn.hidden = true;
  disconnectBtn.hidden = true;
  copyBtn.hidden = true;
  messageEl.hidden = true;
  messageEl.textContent = "";
  clearResult();
  setStatus("Phantom is not connected.");
}

async function copyAddress() {
  if (!lab.address) return;
  try {
    await navigator.clipboard.writeText(lab.address);
    setStatus("Address copied.");
  } catch (error) {
    showError("The browser blocked copying. Select the address and copy it manually.");
  }
}

function selfCheck() {
  try {
    const hello = base58Encode(new TextEncoder().encode("hello world"));
    const mint = "So11111111111111111111111111111111111111112";
    const decoded = base58Decode(mint);
    const roundTrip = decoded.length === 32 && base58Encode(decoded) === mint;
    const pair = window.nacl.sign.keyPair();
    const message = new TextEncoder().encode("gmgn-guide");
    const signature = window.nacl.sign.detached(message, pair.secretKey);
    const verified = window.nacl.sign.detached.verify(message, signature, pair.publicKey);
    if (hello !== "StV1DL6CwTryKyV" || !roundTrip || verified !== true) {
      throw new Error("self-check mismatch");
    }
  } catch (error) {
    document.querySelector(".banner").textContent = "This guide failed a local self-check. Reload the page before trusting the practice result.";
  }
}

document.querySelector("#play-hero").addEventListener("click", () => {
  scrollToId("stage");
  setStep(0);
  if (!playing) play();
});
document.querySelector("#jump-lab").addEventListener("click", () => scrollToId("lab"));
document.querySelector("#play").addEventListener("click", play);
document.querySelector("#back").addEventListener("click", () => {
  pause();
  setStep(index - 1);
});
document.querySelector("#next").addEventListener("click", () => {
  pause();
  setStep(index + 1);
});
stepsEl.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-step]");
  if (!button) return;
  pause();
  setStep(Number(button.dataset.step));
});
document.addEventListener("keydown", (event) => {
  const tag = event.target && event.target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return;
  if (event.key === "ArrowRight") {
    pause();
    setStep(index + 1);
  } else if (event.key === "ArrowLeft") {
    pause();
    setStep(index - 1);
  }
});
connectBtn.addEventListener("click", connectWallet);
signBtn.addEventListener("click", signPractice);
disconnectBtn.addEventListener("click", disconnectWallet);
copyBtn.addEventListener("click", copyAddress);

buildSteps();
setStep(0);
selfCheck();
