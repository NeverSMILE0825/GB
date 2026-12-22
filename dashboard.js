"use strict";

const state = { filter: "all", snap: null, query: "", page: 1 };
const PAGE_SIZE = 40;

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
  if (wallet.counted === 1) return "+1";
  if (wallet.counted === 0) return "0";
  return "–";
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
      + "<td>" + (page.lurkers == null ? "–" : esc(page.lurkers)) + "</td>"
      + "<td>" + (page.traders == null ? "–" : esc(page.traders)) + "</td>"
      + "<td>" + (page.hidden == null ? "–" : esc(page.hidden)) + "</td>"
      + "<td>" + esc(labels[page.status] || page.status) + "</td>"
      + "<td>" + (page.open ? "<button class=\"stop\" type=\"button\" data-stop-page=\"" + esc(page.id) + "\">Stop</button>" : "") + "</td></tr>"
    )).join("")
    : "<tr class=\"empty\"><td colspan=\"10\">Start the pages to see them here.</td></tr>";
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
  const query = state.query.trim().toLowerCase();
  if (query && String(wallet.id).toLowerCase().indexOf(query) === -1 && String(wallet.address || "").toLowerCase().indexOf(query) === -1) return false;
  return matches(state.filter, wallet);
}

let sessionPeak = null;
let countedPage = "";
let autoOn = false;
let multiAutoOn = false;
let history = [];
const HISTORY_KEY = "gmgn-viewer-history";
const HISTORY_WINDOW = 20 * 60 * 1000;
const SAMPLE_MS = 5000;

function loadHistory(page) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(HISTORY_KEY) || "null");
    if (saved && saved.page === page && Array.isArray(saved.points)) {
      return saved.points.filter((point) => point && typeof point.t === "number" && typeof point.v === "number");
    }
  } catch (error) { /* a bad saved sample starts a new chart */ }
  return [];
}

function saveHistory() {
  try {
    sessionStorage.setItem(HISTORY_KEY, JSON.stringify({ page: countedPage, points: history }));
  } catch (error) { /* the chart still works without saved samples */ }
}

function clearHistory() {
  history = [];
  try { sessionStorage.removeItem(HISTORY_KEY); } catch (error) { /* already clear */ }
}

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
    history = page ? loadHistory(page) : [];
    if (replay) stopReplay(false);
  }
  const viewers = page ? (snap.viewers || {}) : {};
  const ours = page ? (snap.ours || {}) : {};
  if (page) {
    const seen = [sessionPeak, viewers.max, viewers.visiting].filter((value) => typeof value === "number");
    sessionPeak = seen.length ? Math.max(...seen) : null;
    rememberHistory(viewers.visiting, ours.increase);
  }
  const settle = snap.settle || {};
  if (replay) {
    paintReplay();
  } else {
    drawHistory();
    $("stat-viewers").textContent = !page || viewers.visiting == null ? "–" : String(viewers.visiting);
    $("stat-ours").textContent = !page || ours.increase == null ? "–" : "+" + ours.increase;
    $("stat-max").textContent = !page || sessionPeak == null ? "–" : String(sessionPeak);
    $("stat-lurkers").textContent = !page || viewers.lurkers == null ? "–" : String(viewers.lurkers);
    $("stat-traders").textContent = !page || viewers.traders == null ? "–" : String(viewers.traders);
    $("stat-hidden").textContent = !page || viewers.hidden == null ? "–" : String(viewers.hidden);
    $("stat-viewers-sub").textContent = !page
      ? "Waiting for a url"
      : (settle.on ? "GMGN is still updating the viewer count." : (viewers.error || ""));
  }
  const ram = snap.ram || {};
  $("stat-cpu").textContent = ram.cpuPct == null ? "–" : ram.cpuPct + "%";
  $("stat-sysram").textContent = ram.ramPct == null ? "–" : ram.ramPct + "%";
  $("stat-ram").textContent = mem(ram.totalMb);
  $("stat-ram-sub").textContent = ram.visits
    ? "Chrome " + mem(ram.chromeMb) + " · " + mem(ram.perVisitMb) + " each · " + (ram.fit == null ? "–" : ram.fit) + " more fit"
    : "Dashboard " + mem(ram.nodeMb) + (ram.fit == null ? "" : " · " + ram.fit + " visits fit");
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
  if (snap.totals.signedIn) bits.push(snap.totals.signedIn + " signed in");
  if (snap.totals.loggedIn) bits.push(snap.totals.loggedIn + " logged in");
  if (snap.totals.loggingIn) bits.push(snap.totals.loggingIn + " signing in");
  if (snap.client && snap.client.error) bits.push(snap.client.error);
  else if (snap.client && snap.client.appVer) bits.push("GMGN " + snap.client.appVer);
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
    ? (auto.aim === "floor" ? "Floor " + auto.target : auto.aim === "ceiling" ? "Ceiling " + auto.target : "Holding " + auto.min + "–" + auto.max) + " · next " + (auto.nextSec || 0) + "s"
    : "Off";
  if (auto.on && auto.detail) bits.push(auto.detail);
  if (settle.on) bits.push("GMGN is still updating the viewer count.");
  $("status-line").textContent = snap.loggedOut ? "Logged out. The wallet table is clear." : bits.join(" · ");
  const progress = snap.progress || {};
  const progressLine = $("progress-line");
  if (progress.kind && progress.asked) {
    progressLine.hidden = false;
    progressLine.textContent = (progress.kind === "login" ? "Signing in " : "Opening ") + progress.done + " of " + progress.asked + (progress.kind === "login" ? " wallets." : " pages.");
  } else {
    progressLine.hidden = true;
    progressLine.textContent = "";
  }

  paintMulti(snap);
  document.querySelectorAll("[data-filter]").forEach((chip) => {
    const filter = chip.getAttribute("data-filter");
    if (!chip.dataset.label) chip.dataset.label = chip.textContent.trim();
    const count = snap.wallets.filter((wallet) => matches(filter, wallet)).length;
    chip.textContent = chip.dataset.label + " " + count;
  });

  const rows = $("rows");
  const wrap = document.querySelector(".table-wrap");
  const shown = snap.wallets.filter(visible);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  if (state.page > pages) state.page = pages;
  if (state.page < 1) state.page = 1;
  const start = (state.page - 1) * PAGE_SIZE;
  const pageRows = shown.slice(start, start + PAGE_SIZE);
  $("page-label").textContent = "Page " + state.page + " of " + pages;
  $("page-prev").disabled = state.page <= 1;
  $("page-next").disabled = state.page >= pages;
  let html;
  $("shown-count").textContent = shown.length + " shown";
  if (!pageRows.length) {
    html = '<tr class="empty"><td colspan="9">' + (state.filter === "live" ? "Nothing live. Log wallets in, then start visits." : "Nothing in this filter.") + "</td></tr>";
  } else {
    const lines = [];
    for (const wallet of pageRows) {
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
  const drawKey = state.filter + "\n" + state.query + "\n" + state.page + "\n" + html;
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
  if (!window.confirm("Create " + count + " new wallets?")) return;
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
  const count = Number($("visit-count").value);
  const fit = state.snap && state.snap.ram && state.snap.ram.fit;
  if (typeof fit === "number" && count > fit) {
    notify("Only about " + fit + " more visits fit in free RAM.", false);
    return;
  }
  button.disabled = true;
  $("status-line").textContent = "Starting visits…";
  try {
    const result = await post("/api/visits", {
      url: $("target-url").value,
      count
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
  if (!window.confirm("Log out every wallet and clear the table?")) return;
  try {
    await post("/api/logout", {});
    $("target-url").value = "";
    sessionPeak = null;
    countedPage = "";
    clearHistory();
    drawHistory();
    state.filter = "live";
    document.querySelectorAll("[data-filter]").forEach((chip) => {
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
  if (!window.confirm("Stop all actions and reset the dashboard?")) return;
  try {
    await post("/api/visits/stop", {});
    $("target-url").value = "";
    sessionPeak = null;
    countedPage = "";
    clearHistory();
    drawHistory();
    state.filter = "all";
    state.page = 1;
    document.querySelectorAll("[data-filter]").forEach((chip) => {
      chip.classList.toggle("on", chip.getAttribute("data-filter") === "all");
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

document.querySelectorAll("[data-filter]").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("[data-filter]").forEach((item) => item.classList.remove("on"));
    chip.classList.add("on");
    state.filter = chip.getAttribute("data-filter");
    state.page = 1;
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

function rememberHistory(visiting, ours) {
  if (typeof visiting !== "number") return;
  const now = Date.now();
  const last = history[history.length - 1];
  const added = typeof ours === "number" ? ours : (last ? last.ours : 0);
  if (last && now - last.t < SAMPLE_MS && last.v === visiting && last.ours === added) return;
  if (last && now - last.t < SAMPLE_MS) {
    last.t = now;
    last.v = visiting;
    last.ours = added;
  } else {
    history.push({ t: now, v: visiting, ours: added });
  }
  const cutoff = now - HISTORY_WINDOW;
  while (history.length > 360 || (history[0] && history[0].t < cutoff)) history.shift();
  saveHistory();
}

function chartSize() {
  const svg = $("history-chart");
  const box = svg.getBoundingClientRect();
  return {
    width: Math.max(320, Math.round(box.width || 640)),
    height: Math.max(140, Math.round(box.height || 200))
  };
}

function linePath(coords) {
  return coords.map((pair, index) => (index ? "L" : "M") + pair[0].toFixed(1) + " " + pair[1].toFixed(1)).join(" ");
}

function drawChart(points, minT, nowMs, span, peak, nowLabel) {
  const svg = $("history-chart");
  const size = chartSize();
  const width = size.width;
  const height = size.height;
  svg.setAttribute("viewBox", "0 0 " + width + " " + height);
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  const left = 36;
  const right = 18;
  const top = 16;
  const bottom = 28;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  if (!points.length) {
    svg.innerHTML = '<text class="chart-label" x="' + (width / 2) + '" y="' + (height / 2) + '" text-anchor="middle">No samples in this part of the session.</text>';
    return;
  }
  const peakValue = Math.max(4, peak || 0, ...points.map((point) => point.v), ...points.map((point) => point.ours || 0));
  const maxV = Math.max(4, Math.ceil(peakValue * 1.15));
  const x = (t) => left + ((Math.max(minT, Math.min(nowMs, t)) - minT) / span) * plotW;
  const y = (v) => top + (1 - v / maxV) * plotH;
  const coords = points.map((point) => [x(point.t), y(point.v)]);
  const last = points[points.length - 1];
  if (nowMs - last.t > 500) coords.push([x(nowMs), y(last.v)]);
  const oursCoords = points.map((point) => [x(point.t), y(point.ours || 0)]);
  if (nowMs - last.t > 500) oursCoords.push([x(nowMs), y(last.ours || 0)]);
  const line = linePath(coords);
  const oursLine = linePath(oursCoords);
  const base = top + plotH;
  const area = line + " L" + coords[coords.length - 1][0].toFixed(1) + " " + base + " L" + coords[0][0].toFixed(1) + " " + base + " Z";
  const now = coords[coords.length - 1];
  const labelW = 72;
  const labelX = Math.max(left + 4, Math.min(width - right - labelW, now[0] - labelW - 6));
  const labelY = now[1] < top + 20 ? now[1] + 8 : now[1] - 20;
  const ticks = [0, Math.round(maxV / 2), maxV];
  const yLines = ticks.map((tick) => {
    const yy = y(tick);
    return '<line x1="' + left + '" y1="' + yy.toFixed(1) + '" x2="' + (width - right) + '" y2="' + yy.toFixed(1) + '" stroke="rgba(142,163,187,0.18)"/>'
      + '<text class="chart-label" x="' + (left - 6) + '" y="' + (yy + 4).toFixed(1) + '" text-anchor="end">' + tick + "</text>";
  }).join("");
  const timeLabels = [0, 0.5, 1].map((part) => {
    const stamp = new Date(minT + span * part);
    const label = String(stamp.getHours()).padStart(2, "0") + ":" + String(stamp.getMinutes()).padStart(2, "0");
    const tx = left + plotW * part;
    const anchor = part === 0 ? "start" : part === 1 ? "end" : "middle";
    return '<text class="chart-label" x="' + tx.toFixed(1) + '" y="' + (height - 8) + '" text-anchor="' + anchor + '">' + label + "</text>";
  }).join("");
  svg.innerHTML = '<defs><linearGradient id="viewer-fill" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0" stop-color="#2ce6d6" stop-opacity="0.22"/>'
    + '<stop offset="1" stop-color="#2ce6d6" stop-opacity="0.02"/>'
    + "</linearGradient></defs>"
    + yLines
    + '<path d="' + area + '" fill="url(#viewer-fill)"/>'
    + '<path d="' + line + '" fill="none" stroke="#2ce6d6" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>'
    + '<path d="' + oursLine + '" fill="none" stroke="#3ee08f" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>'
    + '<circle cx="' + now[0].toFixed(1) + '" cy="' + now[1].toFixed(1) + '" r="3.4" fill="#e7f2fb"/>'
    + '<circle cx="' + oursCoords[oursCoords.length - 1][0].toFixed(1) + '" cy="' + oursCoords[oursCoords.length - 1][1].toFixed(1) + '" r="3.2" fill="#3ee08f"/>'
    + '<rect x="' + labelX.toFixed(1) + '" y="' + labelY.toFixed(1) + '" width="' + labelW + '" height="16" rx="8" fill="#10283a" stroke="#2ce6d6"/>'
    + '<text class="chart-now" x="' + (labelX + labelW / 2).toFixed(1) + '" y="' + (labelY + 12).toFixed(1) + '" text-anchor="middle">' + nowLabel + " " + last.v + "</text>"
    + timeLabels;
}

function drawHistory() {
  const svg = $("history-chart");
  if (replay) {
    const end = replay.at;
    const minT = end - replay.intervalMs;
    const points = replay.points.filter((point) => point.t >= minT && point.t <= end);
    const shown = points.length ? points : replay.points.filter((point) => point.t <= end).slice(-1);
    let peak = 0;
    for (const point of replay.points) {
      if (point.t <= end && point.v > peak) peak = point.v;
    }
    drawChart(shown, minT, end, replay.intervalMs, peak, clockLabel(end));
    return;
  }
  if (!history.length) {
    const size = chartSize();
    svg.setAttribute("viewBox", "0 0 " + size.width + " " + size.height);
    svg.innerHTML = '<text class="chart-label" x="' + (size.width / 2) + '" y="' + (size.height / 2) + '" text-anchor="middle">Set a token url to draw viewer history.</text>';
    return;
  }
  const nowMs = Date.now();
  const firstT = history[0].t;
  const span = Math.min(HISTORY_WINDOW, Math.max(2 * 60 * 1000, nowMs - firstT));
  const minT = nowMs - span;
  const visible = history.filter((point) => point.t >= minT);
  const points = visible.length ? visible : history.slice(-1);
  drawChart(points, minT, nowMs, span, sessionPeak, "Now");
}

window.addEventListener("resize", () => drawHistory());
if (window.ResizeObserver) {
  new ResizeObserver(() => drawHistory()).observe($("history-chart"));
}
setInterval(() => {
  if (replay) return;
  const snap = state.snap;
  const page = snap && snap.target && snap.target.page;
  const visiting = snap && snap.viewers && snap.viewers.visiting;
  const ours = snap && snap.ours && snap.ours.increase;
  if (!page || typeof visiting !== "number") return;
  rememberHistory(visiting, ours);
  drawHistory();
}, SAMPLE_MS);

let replay = null;
let replayTimer = null;
let replayTickAt = 0;

function clockLabel(ms) {
  const stamp = new Date(ms);
  return String(stamp.getHours()).padStart(2, "0") + ":" + String(stamp.getMinutes()).padStart(2, "0") + ":" + String(stamp.getSeconds()).padStart(2, "0");
}

function sessionLabel(session) {
  const token = session.token || "";
  const short = token.length > 12 ? token.slice(0, 6) + "…" + token.slice(-4) : token;
  const start = new Date(session.startedAt);
  const stamp = String(start.getHours()).padStart(2, "0") + ":" + String(start.getMinutes()).padStart(2, "0");
  const mins = Math.max(1, Math.round(((session.endedAt || Date.now()) - session.startedAt) / 60000));
  return String(session.chain || "").toUpperCase() + " " + short + " · " + stamp + " · " + mins + "m · peak " + session.peak + (session.live ? " · live" : "");
}

function pointAt(at) {
  if (!replay || !replay.points.length) return null;
  let found = replay.points[0];
  for (const point of replay.points) {
    if (point.t > at) break;
    found = point;
  }
  return found;
}

function showReplayControls(on) {
  $("replay-session").hidden = !on;
  $("replay-play").hidden = !on;
  $("replay-live").hidden = !on;
  $("replay-speeds").hidden = !on;
  $("replay-intervals").hidden = !on;
  $("replay-scrub").hidden = !on;
  $("replay-open").hidden = on;
}

function paintReplay() {
  if (!replay) return;
  const point = pointAt(replay.at);
  let peak = null;
  for (const item of replay.points) {
    if (item.t > replay.at) break;
    if (typeof item.v === "number") peak = peak == null ? item.v : Math.max(peak, item.v);
  }
  $("stat-viewers").textContent = point ? String(point.v) : "–";
  $("stat-ours").textContent = point ? "+" + point.ours : "–";
  $("stat-max").textContent = peak == null ? "–" : String(peak);
  $("stat-lurkers").textContent = !point || point.lurkers == null ? "–" : String(point.lurkers);
  $("stat-traders").textContent = !point || point.traders == null ? "–" : String(point.traders);
  $("stat-hidden").textContent = !point || point.hidden == null ? "–" : String(point.hidden);
  const traders = !point || point.traders == null ? "–" : String(point.traders);
  const lurkers = !point || point.lurkers == null ? "–" : String(point.lurkers);
  $("stat-viewers-sub").textContent = "Replay " + clockLabel(replay.at) + " · " + replay.speed + "× · traders " + traders + " · lurkers " + lurkers;
  $("replay-clock").textContent = clockLabel(replay.at) + " / " + clockLabel(replay.end);
  $("replay-play").textContent = replay.playing ? "Pause" : (replay.at >= replay.end ? "Replay" : "Play");
  const span = Math.max(1, replay.end - replay.start);
  $("replay-scrub").value = String(Math.round(((replay.at - replay.start) / span) * 1000));
  drawHistory();
}

function stopReplay(redraw) {
  replay = null;
  if (replayTimer) clearInterval(replayTimer);
  replayTimer = null;
  showReplayControls(false);
  $("replay-clock").textContent = "";
  if (redraw && state.snap) render(state.snap);
}

function startReplayTimer() {
  if (replayTimer) clearInterval(replayTimer);
  replayTickAt = Date.now();
  replayTimer = setInterval(() => {
    if (!replay || !replay.playing) return;
    const now = Date.now();
    replay.at += (now - replayTickAt) * replay.speed;
    replayTickAt = now;
    if (replay.at >= replay.end) {
      replay.at = replay.end;
      replay.playing = false;
    }
    paintReplay();
  }, 100);
}

async function loadReplaySession(id) {
  const session = await fetch("/api/history?id=" + encodeURIComponent(id)).then(async (res) => {
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not load that session.");
    return data;
  });
  const points = (session.points || []).filter((point) => point && typeof point.t === "number" && typeof point.v === "number");
  if (!points.length) throw new Error("That session has no samples.");
  replay = {
    id: session.id,
    points,
    start: points[0].t,
    end: points[points.length - 1].t,
    at: points[0].t,
    speed: replay && replay.speed ? replay.speed : 1,
    intervalMs: replay && replay.intervalMs ? replay.intervalMs : 15 * 60 * 1000,
    playing: false
  };
  showReplayControls(true);
  startReplayTimer();
  paintReplay();
}

async function openReplay() {
  const data = await fetch("/api/history").then(async (res) => {
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || "Could not load saved sessions.");
    return body;
  });
  const sessions = data.sessions || [];
  if (!sessions.length) {
    notify("No saved session yet. Watch a token, then replay it.", false);
    return;
  }
  const select = $("replay-session");
  select.innerHTML = sessions.map((session) => '<option value="' + esc(session.id) + '">' + esc(sessionLabel(session)) + "</option>").join("");
  $("replay-speeds").querySelectorAll("[data-speed]").forEach((chip) => chip.classList.toggle("on", chip.getAttribute("data-speed") === "1"));
  $("replay-intervals").querySelectorAll("[data-interval]").forEach((chip) => chip.classList.toggle("on", chip.getAttribute("data-interval") === "900000"));
  await loadReplaySession(sessions[0].id);
}

$("replay-open").addEventListener("click", () => {
  openReplay().catch((error) => notify(error.message || "Could not start replay.", false));
});
$("replay-live").addEventListener("click", () => stopReplay(true));
$("replay-play").addEventListener("click", () => {
  if (!replay) return;
  if (replay.at >= replay.end) replay.at = replay.start;
  replay.playing = !replay.playing;
  replayTickAt = Date.now();
  paintReplay();
});
$("replay-session").addEventListener("change", () => {
  loadReplaySession($("replay-session").value).catch((error) => notify(error.message || "Could not load that session.", false));
});
$("replay-scrub").addEventListener("input", () => {
  if (!replay) return;
  const span = Math.max(1, replay.end - replay.start);
  replay.at = replay.start + (Number($("replay-scrub").value) / 1000) * span;
  replayTickAt = Date.now();
  paintReplay();
});
$("replay-speeds").addEventListener("click", (event) => {
  const button = event.target.closest("[data-speed]");
  if (!button || !replay) return;
  replay.speed = Number(button.getAttribute("data-speed")) || 1;
  replayTickAt = Date.now();
  $("replay-speeds").querySelectorAll("[data-speed]").forEach((chip) => chip.classList.toggle("on", chip === button));
  paintReplay();
});
$("replay-intervals").addEventListener("click", (event) => {
  const button = event.target.closest("[data-interval]");
  if (!button || !replay) return;
  replay.intervalMs = Number(button.getAttribute("data-interval")) || 15 * 60 * 1000;
  $("replay-intervals").querySelectorAll("[data-interval]").forEach((chip) => chip.classList.toggle("on", chip === button));
  paintReplay();
});

$("sample-history").addEventListener("click", () => {
  const snap = state.snap;
  const page = snap && snap.target && snap.target.page;
  const visiting = snap && snap.viewers && snap.viewers.visiting;
  const ours = snap && snap.ours && snap.ours.increase;
  if (!page || typeof visiting !== "number") {
    notify("Set a token url before sampling history.", false);
    return;
  }
  rememberHistory(visiting, ours);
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
$("multi-status").addEventListener("click", async (event) => {
  const page = event.target && event.target.getAttribute && event.target.getAttribute("data-stop-page");
  if (!page) return;
  try {
    await post("/api/pages/stop", { page });
    $("multi-message").textContent = "Stopped that page.";
  } catch (error) {
    $("multi-message").textContent = error.message || "Could not stop that page.";
  }
});
$("wallet-search").addEventListener("input", () => {
  state.query = $("wallet-search").value;
  state.page = 1;
  if (state.snap) render(state.snap);
});
$("page-prev").addEventListener("click", () => {
  state.page -= 1;
  if (state.snap) render(state.snap);
});
$("page-next").addEventListener("click", () => {
  state.page += 1;
  if (state.snap) render(state.snap);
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
