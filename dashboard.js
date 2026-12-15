"use strict";

const state = { filter: "live", snap: null };

const labels = {
  idle: "Idle",
  queued: "Queued",
  loggingin: "Logging in",
  loggedin: "Logged in",
  starting: "Opening",
  holding: "Checking",
  increasing: "Increasing",
  flat: "Not increasing",
  reconnecting: "Reconnecting",
  stopped: "Stopped",
  error: "Error"
};

const active = new Set(["queued", "loggingin", "starting", "holding", "reconnecting"]);
const open = new Set(["queued", "loggingin", "loggedin", "starting", "holding", "reconnecting", "increasing", "flat", "error"]);

function $(id) { return document.getElementById(id); }

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  }[ch]));
}

function shortAddress(address) {
  if (!address || address.length < 12) return address || "";
  return address.slice(0, 4) + "…" + address.slice(-4);
}

function clock(seconds) {
  if (!seconds) return "–";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m <= 0) return s + "s";
  return m + "m " + String(s).padStart(2, "0") + "s";
}

function ms(value) {
  if (value == null) return "–";
  if (value < 1000) return value + " ms";
  return (value / 1000).toFixed(1) + " s";
}

function mem(mb) {
  if (mb == null || Number.isNaN(Number(mb))) return "–";
  const value = Number(mb);
  if (value >= 1024) return (value / 1024).toFixed(2) + " GB";
  return Math.round(value) + " MB";
}

function viewersCell(wallet) {
  if (wallet.before == null) return "–";
  const after = wallet.after == null ? "…" : String(wallet.after);
  const own = wallet.added || 0;
  return wallet.before + " → " + after + (own > 0 ? " +" + own : "");
}

function visible(wallet) {
  if (state.filter === "all") return true;
  if (state.filter === "live") return open.has(wallet.status);
  if (state.filter === "increasing") return wallet.status === "increasing";
  if (state.filter === "flat") return wallet.status === "flat";
  if (state.filter === "active") return active.has(wallet.status);
  if (state.filter === "idle") return wallet.status === "idle" || wallet.status === "stopped";
  return true;
}

let sessionPeak = null;
let countedPage = "";
let autoOn = false;

function finishedBatch(previous, snap) {
  if (!previous) return;
  if (previous.loginRunning && !snap.loginRunning) {
    const batch = snap.batches && snap.batches.login;
    const asked = batch && (batch.asked || batch.count);
    const ok = batch ? batch.count : 0;
    if (ok > 0 && ok === asked) notify("Signed in " + ok + (ok === 1 ? " wallet." : " wallets."), true);
    else if (ok > 0) notify("Signed in " + ok + " of " + asked + " wallets.", false);
    else notify("Login failed.", false);
  }
  if (previous.batchRunning && !snap.batchRunning) {
    const batch = snap.batches && snap.batches.visit;
    const asked = batch && (batch.asked || batch.count);
    const ok = batch ? batch.count : 0;
    if (ok > 0 && ok === asked) notify("Opened " + ok + (ok === 1 ? " visit." : " visits."), true);
    else if (ok > 0) notify("Opened " + ok + " of " + asked + " visits.", false);
    else notify("Visits failed.", false);
  }
}

function render(snap) {
  const previous = state.snap;
  state.snap = snap;
  const page = (snap.target && snap.target.page) || "";
  if (page !== countedPage) {
    sessionPeak = null;
    countedPage = page;
  }
  const viewers = page ? (snap.viewers || {}) : {};
  if (page) {
    const seen = [sessionPeak, viewers.max, viewers.visiting].filter((value) => typeof value === "number");
    sessionPeak = seen.length ? Math.max(...seen) : null;
  }
  const ram = snap.ram || {};
  $("stat-viewers").textContent = !page || viewers.visiting == null ? "–" : String(viewers.visiting);
  $("stat-max").textContent = !page || sessionPeak == null ? "–" : String(sessionPeak);
  $("stat-viewers-sub").textContent = !page || viewers.lurkers == null
    ? (viewers.error || "Waiting for a url")
    : (viewers.error || ("Lurkers " + viewers.lurkers + " · traders " + viewers.traders));
  $("stat-ram").textContent = mem(ram.totalMb);
  $("stat-ram-sub").textContent = ram.visits
    ? "Chrome " + mem(ram.chromeMb) + " · " + mem(ram.perVisitMb) + " each"
    : "Dashboard " + mem(ram.nodeMb);
  $("stat-wallets").textContent = String(snap.totals.wallets);
  $("stat-up").textContent = String(snap.totals.increasing);
  $("stat-flat").textContent = String(snap.totals.flat);
  $("stat-busy").textContent = String(snap.totals.holding);

  const metrics = snap.metrics || {};
  const loginBatch = snap.batches && snap.batches.login;
  const visitBatch = snap.batches && snap.batches.visit;
  $("perf-login").textContent = loginBatch ? ms(loginBatch.ms) : "–";
  $("perf-login-sub").textContent = loginBatch ? loginBatch.count + " wallets" : "Not run";
  $("perf-visit").textContent = visitBatch ? ms(visitBatch.ms) : "–";
  $("perf-visit-sub").textContent = visitBatch && visitBatch.avgMs != null ? "avg " + ms(visitBatch.avgMs) : "Average –";
  const bits = ["Log in first, then start visits. Each visit is its own tab."];
  if (loginBatch) bits.push("Login " + loginBatch.count + " in " + ms(loginBatch.ms));
  if (visitBatch) bits.push("Visits " + visitBatch.count + " in " + ms(visitBatch.ms) + ", avg " + ms(visitBatch.avgMs));
  if (snap.totals.loggedIn) bits.push(snap.totals.loggedIn + " logged in");
  if (snap.totals.loggingIn) bits.push(snap.totals.loggingIn + " signing in");
  if (snap.lastCreate) bits.push("Created " + snap.lastCreate.count + " in " + snap.lastCreate.ms + " ms");
  if (metrics.loginCount) bits.push(metrics.loginCount + " logins · " + ms(metrics.loginMinMs) + " to " + ms(metrics.loginMaxMs));
  if (metrics.increaseCount) bits.push(metrics.increaseCount + " wallets moved the count");
  if (metrics.maxAddedPerWallet != null) bits.push("Per wallet +" + metrics.maxAddedPerWallet);
  if (snap.totals.queued) bits.push(snap.totals.queued + " waiting");
  finishedBatch(previous, snap);
  const auto = snap.auto || {};
  autoOn = !!auto.on;
  const toggle = $("auto-toggle");
  toggle.className = autoOn ? "primary" : "ghost";
  toggle.setAttribute("aria-pressed", autoOn ? "true" : "false");
  toggle.textContent = autoOn ? "Auto on" : "Auto off";
  $("auto-readout").textContent = autoOn
    ? (auto.target == null ? "Choosing a target" : "Target " + auto.target) + " · next " + (auto.nextSec || 0) + "s"
    : "Off";
  if (auto.on && auto.detail) bits.push(auto.detail);
  $("status-line").textContent = bits.join(" · ");

  const rows = $("rows");
  const wrap = document.querySelector(".table-wrap");
  const shown = snap.wallets.filter(visible);
  let html;
  $("shown-count").textContent = shown.length + " shown";
  if (!shown.length) {
    html = '<tr class="empty"><td colspan="9">' + (state.filter === "live" ? "Nothing live. Log wallets in, then start visits." : "Nothing in this filter.") + "</td></tr>";
  } else {
    const lines = [];
    for (const wallet of shown) {
      const stop = open.has(wallet.status) && wallet.status !== "error"
        ? '<button class="stop" type="button" data-stop="' + esc(wallet.id) + '">Stop</button>'
        : "";
      lines.push(
        "<tr>"
        + "<td>" + esc(wallet.id) + "</td>"
        + '<td class="addr" title="' + esc(wallet.address) + '">' + esc(shortAddress(wallet.address)) + "</td>"
        + '<td><span class="pill ' + esc(wallet.status) + '">' + esc(labels[wallet.status] || wallet.status) + "</span></td>"
        + "<td>" + esc(viewersCell(wallet)) + "</td>"
        + "<td>" + esc(ms(wallet.loginMs)) + "</td>"
        + "<td>" + esc(wallet.increaseMs == null ? "–" : ms(wallet.increaseMs)) + "</td>"
        + "<td>" + esc(clock(wallet.uptimeSec)) + "</td>"
        + '<td class="note">' + esc(wallet.detail || "") + "</td>"
        + "<td>" + stop + "</td>"
        + "</tr>"
      );
    }
    html = lines.join("");
  }
  if (rows.dataset.draw === html) return;
  const top = wrap.scrollTop;
  rows.dataset.draw = html;
  rows.innerHTML = html;
  wrap.scrollTop = top;
}

async function post(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "request failed");
  return data;
}

$("create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector("button");
  const count = Number($("create-count").value);
  button.disabled = true;
  $("status-line").textContent = "Creating " + count + " wallets…";
  try {
    const result = await post("/api/wallets", { count });
    $("status-line").textContent = "Created " + result.count + " wallets in " + result.ms + " ms.";
    notify("Created " + result.count + (result.count === 1 ? " wallet." : " wallets."), true);
  } catch (error) {
    $("status-line").textContent = error.message;
    notify(error.message || "Could not create wallets.", false);
  } finally {
    button.disabled = false;
  }
});

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector("button");
  const count = Number($("login-count").value);
  button.disabled = true;
  $("status-line").textContent = "Signing in " + count + " wallets…";
  try {
    const result = await post("/api/logins", {
      url: $("target-url").value,
      count
    });
    $("status-line").textContent = "Signing in " + result.queued + " wallets. Start visits after they show Logged in.";
  } catch (error) {
    $("status-line").textContent = error.message;
    notify(error.message || "Login failed.", false);
  } finally {
    button.disabled = false;
  }
});

$("visit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector(".primary");
  button.disabled = true;
  $("status-line").textContent = "Starting visits…";
  try {
    const result = await post("/api/visits", {
      url: $("target-url").value,
      count: Number($("visit-count").value)
    });
    $("status-line").textContent = result.signedIn
      ? "Opening " + result.queued + " pages. " + result.signedIn + " already signed in."
      : "Opening " + result.queued + " pages. These wallets still sign in during the visit.";
  } catch (error) {
    $("status-line").textContent = error.message;
    notify(error.message || "Visits failed.", false);
  } finally {
    button.disabled = false;
  }
});

$("stop-all").addEventListener("click", async () => {
  try {
    await post("/api/visits/stop", {});
    $("target-url").value = "";
    sessionPeak = null;
    $("status-line").textContent = "Stopped the open visits.";
    notify("Stopped the open visits.", true);
  } catch (error) {
    $("status-line").textContent = error.message;
    notify(error.message || "Could not stop the visits.", false);
  }
});

$("rows").addEventListener("click", async (event) => {
  const id = event.target && event.target.getAttribute && event.target.getAttribute("data-stop");
  if (!id) return;
  try {
    await post("/api/visits/stop", { id });
    notify("Stopped " + id + ".", true);
  } catch (error) {
    $("status-line").textContent = error.message;
    notify(error.message || "Could not stop " + id + ".", false);
  }
});

document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll(".chip").forEach((item) => item.classList.remove("on"));
    chip.classList.add("on");
    state.filter = chip.getAttribute("data-filter");
    if (state.snap) render(state.snap);
  });
});

async function setUrl() {
  const button = $("set-url");
  button.disabled = true;
  try {
    const result = await post("/api/watch", { url: $("target-url").value, move: true });
    sessionPeak = null;
    notify(result.moving ? "URL set. Moving " + result.moving + " visits." : "URL set.", true);
  } catch (error) {
    notify(error.message || "Could not set the url.", false);
  } finally {
    button.disabled = false;
  }
}

$("set-url").addEventListener("click", setUrl);
$("target-url").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  setUrl();
});

let toastTimer = null;

function notify(message, ok) {
  const toast = $("toast");
  toast.hidden = false;
  toast.className = ok ? "toast" : "toast bad";
  toast.textContent = message;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
    toastTimer = null;
  }, 2000);
}

async function sendAuto(on, fromApply) {
  const toggle = $("auto-toggle");
  const apply = $("auto-apply");
  toggle.disabled = true;
  apply.disabled = true;
  const min = Number($("auto-min").value);
  const max = Number($("auto-max").value);
  const intervalSec = Number($("auto-interval").value);
  try {
    await post("/api/auto", {
      on,
      min,
      max,
      intervalSec,
      url: $("target-url").value
    });
    if (fromApply) notify("Changes applied.", true);
    else notify(on ? "Auto mode on." : "Auto mode off.", true);
  } catch (error) {
    const message = error.message || "Apply changes failed.";
    notify(message, false);
    if (!fromApply) $("status-line").textContent = message;
  } finally {
    toggle.disabled = false;
    apply.disabled = false;
  }
}

$("auto-toggle").addEventListener("click", () => sendAuto(!autoOn, false));
$("auto-form").addEventListener("submit", (event) => {
  event.preventDefault();
  sendAuto(autoOn, true);
});

function connect() {
  const source = new EventSource("/api/events");
  source.onopen = () => {
    $("live-line").querySelector(".dot").className = "dot on";
    $("live-text").textContent = "Live";
  };
  source.onmessage = (event) => {
    render(JSON.parse(event.data));
  };
  source.onerror = () => {
    $("live-line").querySelector(".dot").className = "dot off";
    $("live-text").textContent = "Reconnecting";
  };
}

connect();
