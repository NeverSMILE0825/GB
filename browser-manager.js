"use strict";

// One Chrome process for every visit. Each visit gets an isolated context
// only while its token page has to stay open. Login does not use this module.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, execFileSync, spawn } = require("child_process");

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const BROWSER_PORT = 9711;
const BROWSER_PROFILE = path.join(os.tmpdir(), "gmgn-shared-browser");

const browser = {
  pid: 0,
  cdp: null,
  starting: null,
  headless: process.env.HEADLESS === "1",
  generation: 0,
  contexts: 0,
  anchorTarget: ""
};

const liveTargets = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killPid(pid) {
  if (!pid) return;
  try {
    execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch (error) { /* already gone */ }
}

function logMemory(label) {
  const rss = Math.round(process.memoryUsage().rss / 1048576);
  console.log("memory " + label + " rss " + rss + "MB contexts " + browser.contexts + " headless " + browser.headless);
}

function browserArgs() {
  const args = [
    "--remote-debugging-port=" + BROWSER_PORT,
    "--user-data-dir=" + BROWSER_PROFILE,
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-extensions",
    "--disable-sync",
    "--disable-translate",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-component-extensions-with-background-pages",
    "--disable-default-apps",
    "--disable-hang-monitor",
    "--disable-domain-reliability",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-breakpad",
    "--disable-client-side-phishing-detection",
    "--disable-features=Translate,MediaRouter,AudioServiceOutOfProcess,BackForwardCache",
    "--disk-cache-size=1",
    "--media-cache-size=1",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--metrics-recording-only",
    "--window-size=1280,800",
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
  browser.contexts = 0;
  browser.anchorTarget = "";
  liveTargets.clear();
  if (browser.cdp && browser.cdp.ws) {
    try { browser.cdp.ws.close(); } catch (error) { /* already closed */ }
  }
  browser.cdp = null;
  killPid(pid);
  logMemory("browser closed");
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

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    const listeners = new Map();
    let seq = 1;
    const page = {
      ws,
      on(method, fn) {
        const list = listeners.get(method) || [];
        list.push(fn);
        listeners.set(method, list);
      },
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
    };
    ws.addEventListener("open", () => resolve(page));
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (error) { return; }
      if (msg.method) {
        const list = listeners.get(msg.method) || [];
        for (const fn of list) {
          try { fn(msg.params || {}); } catch (error) { /* a listener must not stall the page */ }
        }
        return;
      }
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

function heavyRequest(params, keepStyles, keepPage) {
  if (keepPage) return false;
  const type = params.resourceType || "";
  const url = (params.request && params.request.url) || "";
  if (type === "Image" || type === "Font" || type === "Media") return true;
  if (type === "Stylesheet" && !keepStyles) return true;
  return /tradingview|charting_library|charting-library|sentry\.io|google-analytics|googletagmanager|hotjar|doubleclick|fonts\.gstatic|fonts\.googleapis/i.test(url);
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
    } catch (error) { /* this server starts Chrome when the port is closed */ }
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
      logMemory("browser started");
    }
    if (generation !== browser.generation) throw new Error("browser replaced");
    browser.cdp = await connectCdp(version.webSocketDebuggerUrl);
    await rememberAnchor();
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

async function rememberAnchor() {
  if (browser.anchorTarget) return;
  try {
    const list = await fetch("http://127.0.0.1:" + BROWSER_PORT + "/json/list").then((response) => response.json());
    const blank = list.find((item) => item.type === "page" && item.url === "about:blank" && !liveTargets.has(item.id));
    if (blank) browser.anchorTarget = blank.id;
  } catch (error) { /* the next spare-page pass can try again */ }
}

async function closeSparePages() {
  if (!browser.cdp) return;
  await rememberAnchor();
  let list = [];
  try {
    list = await fetch("http://127.0.0.1:" + BROWSER_PORT + "/json/list").then((response) => response.json());
  } catch (error) {
    return;
  }
  const present = new Set(list.map((item) => item.id));
  for (const id of [...liveTargets]) {
    if (!present.has(id)) liveTargets.delete(id);
  }
  for (const item of list) {
    if (item.type !== "page") continue;
    if (item.id === browser.anchorTarget || liveTargets.has(item.id)) continue;
    try {
      await browser.cdp.call("Target.closeTarget", { targetId: item.id });
    } catch (error) { /* the extra page already closed */ }
  }
}

async function closeContext(contextId) {
  if (!contextId || !browser.cdp) return;
  try {
    await browser.cdp.call("Target.disposeBrowserContext", { browserContextId: contextId });
  } catch (error) { /* context already gone */ }
  if (browser.contexts > 0) browser.contexts -= 1;
  logMemory("context closed");
}

async function openIsolatedPage(pageUrl, params, options) {
  const shared = await ensureBrowser();
  const created = await shared.cdp.call("Target.createBrowserContext", {});
  const contextId = created.browserContextId;
  browser.contexts += 1;
  logMemory("context opened");
  try {
    const target = await shared.cdp.call("Target.createTarget", {
      url: "about:blank",
      browserContextId: contextId,
      width: (options && options.width) || 1280,
      height: (options && options.height) || 800
    });
    liveTargets.add(target.targetId);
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
      await page.call("Page.enable");
      const tree = await page.call("Page.getFrameTree");
      const mainFrame = tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id;
      page.on("Fetch.requestPaused", (params) => {
        const keepPage = !!(options && options.page);
        const nestedDocument = !keepPage && params.resourceType === "Document" && mainFrame && params.frameId && params.frameId !== mainFrame;
        const fail = nestedDocument || heavyRequest(params, !!(options && options.styles) || keepPage, keepPage);
        const done = fail
          ? page.call("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" })
          : page.call("Fetch.continueRequest", { requestId: params.requestId });
        done.catch(() => {});
      });
      await page.call("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      await page.call("Network.enable");
      await page.call("Network.setCacheDisabled", { cacheDisabled: true });
      await page.call("Page.addScriptToEvaluateOnNewDocument", {
        source: "window.open=function(){return null;};"
      });
      if (params && params.device_id && params.fp_did) {
        await page.call("Page.addScriptToEvaluateOnNewDocument", {
          source: "(()=>{const device=" + JSON.stringify(params.device_id) + ";const fp=" + JSON.stringify(params.fp_did) + ";const set=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key==='key_device_id')return set.call(this,key,device);if(key==='key_fp_did')return set.call(this,key,fp);return set.call(this,key,value);};try{localStorage.setItem('key_device_id',device);localStorage.setItem('key_fp_did',fp);}catch(e){}})()"
        });
      }
    } catch (error) { /* the page can still open without the block list */ }
    await page.call("Page.navigate", { url: pageUrl });
    return { page, contextId, targetId: target.targetId };
  } catch (error) {
    await closeContext(contextId);
    throw error;
  }
}

async function lightenPage(page) {
  if (!page) return;
  try {
    await page.call("Runtime.evaluate", {
      expression: "(()=>{const drop=()=>{document.querySelectorAll('iframe,canvas,video,img,picture,source').forEach((node)=>node.remove());};drop();if(!window.__dashLight&&document.documentElement){window.__dashLight=new MutationObserver(drop);window.__dashLight.observe(document.documentElement,{childList:true,subtree:true});}})()",
      returnByValue: true
    });
  } catch (error) { /* the socket can stay up without the trim */ }
}

let trimQueued = false;
let lastTrim = 0;

function trimSettledBrowser() {
  if (trimQueued) return Promise.resolve(false);
  trimQueued = true;
  const command = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class WorkingSetCap { [DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool SetProcessWorkingSetSize(IntPtr hProcess, IntPtr dwMinimumWorkingSetSize, IntPtr dwMaximumWorkingSetSize); }'",
    "$min = [IntPtr]30MB; $max = [IntPtr]140MB",
    "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" | Where-Object { $_.CommandLine -like '*gmgn-shared-browser*' } | ForEach-Object {",
    "  $proc = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue",
    "  if ($proc -and $proc.WorkingSet64 -gt 140MB) { [WorkingSetCap]::SetProcessWorkingSetSize($proc.Handle, $min, $max) | Out-Null }",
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

function lastTrimAt() {
  return lastTrim;
}

function isHeadless() {
  return browser.headless;
}

function setHeadless(value) {
  browser.headless = !!value;
}

module.exports = {
  ensureBrowser,
  openIsolatedPage,
  closeContext,
  closeSparePages,
  lightenPage,
  shutdownBrowser,
  trimSettledBrowser,
  isHeadless,
  setHeadless,
  logMemory,
  lastTrimAt
};
