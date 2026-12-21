"use strict";

const state = { filter: "live", snap: null };

const labels = {
  idle: "Idle",
  queued: "Queued",
  loggingin: "Logging in",
  loggedin: "Logged in",
  hiding: "Hiding",
  starting: "Opening",
  holding: "Checking",
  increasing: "Increasing",
  flat: "Not increasing",
  reconnecting: "Reconnecting",
  stopped: "Stopped",
  error: "Error"
};

const active = new Set(["queued", "loggingin", "hiding", "starting", "holding", "reconnecting"]);
const open = new Set(["queued", "loggingin", "loggedin", "hiding", "starting", "holding", "reconnecting", "increasing", "flat", "error"]);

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
  if (wallet.before == null || wallet.after == null) return "–";
  const delta = Number(wallet.after) - Number(wallet.before);
  if (delta > 0) return "+" + delta;
  return "0";
}

function matches(filter, wallet) {
  if (filter === "all") return true;
  if (filter === "live") return open.has(wallet.status);
  if (filter === "increasing") return wallet.status === "increasing";
  if (filter === "flat") return wallet.status === "flat";
  if (filter === "active") return active.has(wallet.status);
  if (filter === "idle") return wallet.status === "idle" || wallet.status === "stopped";
  return true;
}

function paintMulti(snap) {
  const pages = (snap && snap.pages) || [];
  const live = pages.reduce((sum, page) => sum + (page.open || 0), 0);
  $("multi-open").classList.toggle("on", live > 0);
  const multiAuto = (snap && snap.multiAuto) || {};
  multiAutoOn = !!multiAuto.on;
  const multiToggle = $("multi-auto-toggle");
  if (multiToggle) {
    multiToggle.classList.toggle("on", multiAutoOn);
    multiToggle.setAttribute("aria-pressed", multiAutoOn ? "true" : "false");
    $("multi-auto-label").textContent = multiAutoOn ? "Auto on" : "Auto off";
    $("multi-auto-readout").textContent = multiAutoOn
      ? ((multiAuto.detail || "Choosing a target") + " · next " + (multiAuto.nextSec || 0) + "s")
      : "Off";
  }
  const dialog = $("multi-dialog");
  if (!dialog || !dialog.open) return;
  const body = $("multi-status");
  const labels = { live: "Live", starting: "Opening", error: "Error", stopped: "Stopped" };
  const html = pages.length
    ? pages.map((page) => (
      "<tr><td class=\"page\" title=\"" + esc(page.page) + "\">" + esc(page.page) + "</td>"
      + "<td>" + esc(page.count) + "</td>"
      + "<td>" + esc(page.open) + "</td>"
      + "<td>" + esc(page.increasing) + "</td>"
      + "<td>" + (page.viewers == null ? "–" : esc(page.viewers)) + "</td>"
      + "<td>" + esc(labels[page.status] || page.status) + "</td></tr>"
    )).join("")
    : "<tr class=\"empty\"><td colspan=\"6\">Start the pages to see them here.</td></tr>";
  if (body.dataset.draw !== html) {
    body.dataset.draw = html;
    body.innerHTML = html;
  }
}

function multiRow() {
  const row = document.createElement("div");
  row.className = "multi-row";
  row.innerHTML = "<input type=\"url\" placeholder=\"Token url\" spellcheck=\"false\" aria-label=\"Token url\">"
    + "<input type=\"number\" min=\"1\" max=\"300\" step=\"1\" value=\"10\" inputmode=\"numeric\" aria-label=\"Wallets for this page\">"
    + "<button type=\"button\" class=\"ghost\">Remove</button>";
  row.querySelector("button").addEventListener("click", () => {
    const box = $("multi-rows");
    if (box.children.length === 1) return;
    row.remove();
  });
  return row;
}

function visible(wallet) {
  return matches(state.filter, wallet);
}

let sessionPeak = null;
let countedPage = "";
let autoOn = false;
let multiAutoOn = false;
let history = [];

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
  if (previous.hideRunning && !snap.hideRunning) {
    const batch = snap.batches && snap.batches.hide;
    const asked = batch && (batch.asked || batch.count);
    const ok = batch ? batch.count : 0;
    if (ok > 0 && ok === asked) notify("Hid the token with " + ok + (ok === 1 ? " wallet." : " wallets."), true);
    else if (ok > 0) notify("Hid the token with " + ok + " of " + asked + " wallets.", false);
    else notify("Hide failed.", false);
  }
}

function render(snap) {
  const previous = state.snap;
  state.snap = snap;
  const page = (snap.target && snap.target.page) || "";
  if (page !== countedPage) {
    sessionPeak = null;
    countedPage = page;
    history = [];
  }
  const viewers = page ? (snap.viewers || {}) : {};
  if (page) {
    const seen = [sessionPeak, viewers.max, viewers.visiting].filter((value) => typeof value === "number");
    sessionPeak = seen.length ? Math.max(...seen) : null;
    rememberHistory(viewers.visiting);
  }
  drawHistory();
  const ram = snap.ram || {};
  $("stat-viewers").textContent = !page || viewers.visiting == null ? "–" : String(viewers.visiting);
  $("stat-max").textContent = !page || sessionPeak == null ? "–" : String(sessionPeak);
  $("stat-lurkers").textContent = !page || viewers.lurkers == null ? "–" : String(viewers.lurkers);
  $("stat-traders").textContent = !page || viewers.traders == null ? "–" : String(viewers.traders);
  $("stat-hidden").textContent = !page || viewers.hidden == null ? "–" : String(viewers.hidden);
  $("stat-viewers-sub").textContent = !page ? "Waiting for a url" : (viewers.error || "");
  $("stat-cpu").textContent = ram.cpuPct == null ? "–" : ram.cpuPct + "%";
  $("stat-sysram").textContent = ram.ramPct == null ? "–" : ram.ramPct + "%";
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
  toggle.classList.toggle("on", autoOn);
  toggle.setAttribute("aria-pressed", autoOn ? "true" : "false");
  $("auto-label").textContent = autoOn ? "Auto on" : "Auto off";
  $("auto-readout").textContent = autoOn
    ? (auto.target == null ? "Choosing a target" : "Target " + auto.target) + " · next " + (auto.nextSec || 0) + "s"
    : "Off";
  if (auto.on && auto.detail) bits.push(auto.detail);
  $("status-line").textContent = snap.loggedOut ? "Logged out. The wallet table is clear." : bits.join(" · ");

  paintMulti(snap);
  document.querySelectorAll(".chip").forEach((chip) => {
    const filter = chip.getAttribute("data-filter");
    if (!chip.dataset.label) chip.dataset.label = chip.textContent.trim();
    const count = snap.wallets.filter((wallet) => matches(filter, wallet)).length;
    chip.textContent = chip.dataset.label + " " + count;
  });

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
  const drawKey = state.filter + "\n" + html;
  if (rows.dataset.draw === drawKey) return;
  const top = wrap.scrollTop;
  rows.dataset.draw = drawKey;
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

$("hide-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector("button");
  const count = Number($("hide-count").value);
  button.disabled = true;
  $("status-line").textContent = "Hiding this token…";
  try {
    const result = await post("/api/hides", {
      url: $("target-url").value,
      count
    });
    $("status-line").textContent = "Hiding this token with " + result.queued + " signed-in wallets.";
  } catch (error) {
    $("status-line").textContent = error.message;
    notify(error.message || "Hide failed.", false);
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

$("log-out").addEventListener("click", async () => {
  try {
    await post("/api/logout", {});
    $("target-url").value = "";
    sessionPeak = null;
    countedPage = "";
    history = [];
    drawHistory();
    state.filter = "live";
    document.querySelectorAll(".chip").forEach((chip) => {
      chip.classList.toggle("on", chip.getAttribute("data-filter") === "live");
    });
    $("status-line").textContent = "Logged out. The wallet table is clear.";
    notify("Logged out.", true);
  } catch (error) {
    $("status-line").textContent = error.message;
    notify(error.message || "Could not log out.", false);
  }
});

$("stop-all").addEventListener("click", async () => {
  try {
    await post("/api/visits/stop", {});
    $("target-url").value = "";
    sessionPeak = null;
    countedPage = "";
    history = [];
    drawHistory();
    state.filter = "live";
    document.querySelectorAll(".chip").forEach((chip) => {
      chip.classList.toggle("on", chip.getAttribute("data-filter") === "live");
    });
    $("status-line").textContent = "Stopped. The dashboard is back to the start.";
    notify("Stopped. The dashboard is back to the start.", true);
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

function rememberHistory(visiting) {
  if (typeof visiting !== "number") return;
  const now = Date.now();
  const last = history[history.length - 1];
  if (last && now - last.t < 12000 && last.v === visiting) return;
  history.push({ t: now, v: visiting });
  const cutoff = now - 3 * 60 * 60 * 1000;
  while (history.length > 240 || (history[0] && history[0].t < cutoff)) history.shift();
}

function drawHistory() {
  const svg = $("history-chart");
  const width = 640;
  const height = 188;
  const left = 42;
  const right = 16;
  const top = 18;
  const bottom = 32;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  if (!history.length) {
    svg.innerHTML = '<text class="chart-label" x="320" y="96" text-anchor="middle">Set a token url to draw viewer history.</text>';
    return;
  }
  const minT = history[0].t;
  const maxT = history[history.length - 1].t;
  const span = Math.max(maxT - minT, 60000);
  const maxV = Math.max(4, sessionPeak || 0, ...history.map((point) => point.v));
  const x = (t) => left + ((t - minT) / span) * plotW;
  const y = (v) => top + (1 - v / maxV) * plotH;
  const coords = history.map((point) => [x(point.t), y(point.v)]);
  const line = coords.map((pair, index) => (index ? "L" : "M") + pair[0].toFixed(1) + " " + pair[1].toFixed(1)).join(" ");
  const base = top + plotH;
  const area = line + " L" + coords[coords.length - 1][0].toFixed(1) + " " + base + " L" + coords[0][0].toFixed(1) + " " + base + " Z";
  let peakIndex = 0;
  history.forEach((point, index) => {
    if (point.v >= history[peakIndex].v) peakIndex = index;
  });
  const peak = coords[peakIndex];
  const now = coords[coords.length - 1];
  const samePoint = peakIndex === history.length - 1;
  const clampX = (value, box) => Math.max(left + box / 2, Math.min(width - right - box / 2, value));
  const peakX = clampX(peak[0], 56);
  const nowX = clampX(now[0], 52);
  const peakY = Math.max(4, peak[1] - 24);
  const nowY = Math.max(4, now[1] - 24);
  const ticks = [0, Math.round(maxV / 2), maxV];
  const yLines = ticks.map((tick) => {
    const yy = y(tick);
    return '<line x1="' + left + '" y1="' + yy.toFixed(1) + '" x2="' + (width - right) + '" y2="' + yy.toFixed(1) + '" stroke="rgba(142,163,187,0.18)"/>'
      + '<text class="chart-label" x="' + (left - 6) + '" y="' + (yy + 4).toFixed(1) + '" text-anchor="end">' + tick + "</text>";
  }).join("");
  const timeLabels = [0, 0.5, 1].map((part) => {
    const stamp = new Date(minT + span * part);
    const label = String(stamp.getHours()).padStart(2, "0") + ":" + String(stamp.getMinutes()).padStart(2, "0");
    return '<text class="chart-label" x="' + x(minT + span * part).toFixed(1) + '" y="' + (height - 8) + '" text-anchor="middle">' + label + "</text>";
  }).join("");
  svg.innerHTML = '<defs><linearGradient id="viewer-fill" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0" stop-color="#2ce6d6" stop-opacity="0.45"/>'
    + '<stop offset="1" stop-color="#2ce6d6" stop-opacity="0.02"/>'
    + "</linearGradient></defs>"
    + yLines
    + '<path d="' + area + '" fill="url(#viewer-fill)"/>'
    + '<path d="' + line + '" fill="none" stroke="#2ce6d6" stroke-width="2.4" stroke-linejoin="round"/>'
    + '<circle cx="' + peak[0].toFixed(1) + '" cy="' + peak[1].toFixed(1) + '" r="3.5" fill="#2ce6d6"/>'
    + (samePoint ? "" : '<rect x="' + (peakX - 28).toFixed(1) + '" y="' + peakY.toFixed(1) + '" width="56" height="16" rx="8" fill="#2ce6d6"/>'
      + '<text class="chart-peak" x="' + peakX.toFixed(1) + '" y="' + (peakY + 12).toFixed(1) + '" text-anchor="middle">Peak ' + history[peakIndex].v + "</text>")
    + '<circle cx="' + now[0].toFixed(1) + '" cy="' + now[1].toFixed(1) + '" r="3.5" fill="#e7f2fb"/>'
    + '<rect x="' + (nowX - 26).toFixed(1) + '" y="' + nowY.toFixed(1) + '" width="52" height="16" rx="8" fill="#10283a" stroke="#2ce6d6"/>'
    + '<text class="chart-now" x="' + nowX.toFixed(1) + '" y="' + (nowY + 12).toFixed(1) + '" text-anchor="middle">Now ' + history[history.length - 1].v + "</text>"
    + timeLabels;
}

$("sample-history").addEventListener("click", () => {
  const snap = state.snap;
  const page = snap && snap.target && snap.target.page;
  const visiting = snap && snap.viewers && snap.viewers.visiting;
  if (!page || typeof visiting !== "number") {
    notify("Set a token url before sampling history.", false);
    return;
  }
  history.push({ t: Date.now(), v: visiting });
  drawHistory();
  notify("History sample saved.", true);
});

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

function openMulti() {
  const box = $("multi-rows");
  if (!box.children.length) {
    box.appendChild(multiRow());
    box.appendChild(multiRow());
  }
  $("multi-message").textContent = "";
  $("multi-dialog").showModal();
  if (state.snap) paintMulti(state.snap);
}

function collectPages() {
  const pages = [];
  for (const row of $("multi-rows").children) {
    const url = row.querySelector('input[type="url"]').value.trim();
    const count = Number(row.querySelector('input[type="number"]').value);
    if (!url) continue;
    pages.push({ url, count });
  }
  return pages;
}

$("multi-open").addEventListener("click", openMulti);
$("multi-close").addEventListener("click", () => $("multi-dialog").close());
$("multi-dialog").addEventListener("click", (event) => {
  if (event.target === $("multi-dialog")) $("multi-dialog").close();
});
$("multi-add").addEventListener("click", () => {
  if ($("multi-rows").children.length >= 8) {
    $("multi-message").textContent = "Use at most 8 pages.";
    return;
  }
  $("multi-rows").appendChild(multiRow());
});
$("multi-start").addEventListener("click", async () => {
  const button = $("multi-start");
  const pages = collectPages();
  button.disabled = true;
  $("multi-message").textContent = "Opening the pages…";
  try {
    const result = await post("/api/pages", { pages });
    $("multi-message").textContent = "Opening " + result.wallets + " wallets across " + result.pages + " pages.";
    if (state.snap) paintMulti(state.snap);
  } catch (error) {
    $("multi-message").textContent = error.message || "Could not start the pages.";
  } finally {
    button.disabled = false;
  }
});
$("multi-stop").addEventListener("click", async () => {
  try {
    await post("/api/pages/stop", {});
    $("multi-message").textContent = "Stopped the multi-page visits.";
  } catch (error) {
    $("multi-message").textContent = error.message || "Could not stop the pages.";
  }
});

async function sendMultiAuto(on, fromApply) {
  const toggle = $("multi-auto-toggle");
  const apply = $("multi-auto-apply");
  toggle.disabled = true;
  apply.disabled = true;
  try {
    await post("/api/pages/auto", {
      on,
      min: Number($("multi-auto-min").value),
      max: Number($("multi-auto-max").value),
      intervalSec: Number($("multi-auto-interval").value),
      pages: collectPages()
    });
    $("multi-message").textContent = fromApply ? "Auto changes applied." : (on ? "Multi auto is on." : "Multi auto is off.");
  } catch (error) {
    $("multi-message").textContent = error.message || "Could not change multi auto.";
  } finally {
    toggle.disabled = false;
    apply.disabled = false;
  }
}

$("multi-auto-toggle").addEventListener("click", () => sendMultiAuto(!multiAutoOn, false));
$("multi-auto").addEventListener("submit", (event) => {
  event.preventDefault();
  sendMultiAuto(multiAutoOn, true);
});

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
