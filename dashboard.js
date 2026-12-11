"use strict";

const state = { filter: "all", snap: null };

const labels = {
  idle: "Idle",
  queued: "Queued",
  starting: "Opening",
  holding: "Checking",
  increasing: "Increasing",
  flat: "Not increasing",
  reconnecting: "Reconnecting",
  stopped: "Stopped",
  error: "Error"
};

const active = new Set(["queued", "starting", "holding", "reconnecting"]);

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

function viewersCell(wallet) {
  if (wallet.before == null) return "–";
  const after = wallet.after == null ? "…" : String(wallet.after);
  const own = wallet.added || 0;
  return wallet.before + " → " + after + (own > 0 ? " +" + own : "");
}

function visible(wallet) {
  if (state.filter === "all") return true;
  if (state.filter === "increasing") return wallet.status === "increasing";
  if (state.filter === "flat") return wallet.status === "flat";
  if (state.filter === "active") return active.has(wallet.status);
  if (state.filter === "idle") return wallet.status === "idle" || wallet.status === "stopped";
  return true;
}

let sessionPeak = null;

function render(snap) {
  state.snap = snap;
  const viewers = snap.viewers || {};
  const seen = [sessionPeak, viewers.max, viewers.visiting].filter((value) => typeof value === "number");
  sessionPeak = seen.length ? Math.max(...seen) : null;
  $("stat-viewers").textContent = viewers.visiting == null ? "–" : String(viewers.visiting);
  $("stat-max").textContent = sessionPeak == null ? "–" : String(sessionPeak);
  $("stat-max-sub").textContent = viewers.visiting == null
    ? "Highest count reached"
    : "Now " + viewers.visiting + " · highest " + sessionPeak;
  $("stat-viewers-sub").textContent = viewers.error
    ? viewers.error
    : (viewers.lurkers == null ? "Waiting for a target url" : "Lurkers " + viewers.lurkers + " · traders " + viewers.traders);
  $("stat-wallets").textContent = String(snap.totals.wallets);
  $("stat-create").textContent = snap.lastCreate
    ? "Last batch: " + snap.lastCreate.count + " in " + snap.lastCreate.ms + " ms"
    : "None created this session";
  $("stat-up").textContent = String(snap.totals.increasing);
  $("stat-flat").textContent = String(snap.totals.flat);
  $("stat-busy").textContent = String(snap.totals.holding);
  $("stat-queue").textContent = snap.totals.queued
    ? snap.totals.queued + " waiting to connect"
    : (snap.running ? "Sessions stay connected" : "Queue empty");

  const metrics = snap.metrics || {};
  $("perf-create").textContent = metrics.createMs == null ? "–" : ms(metrics.createMs);
  $("perf-create-sub").textContent = metrics.createCount
    ? metrics.createCount + " wallets in the last batch"
    : "Time to create the last batch";
  $("perf-login").textContent = metrics.loginAvgMs == null ? "–" : ms(metrics.loginAvgMs);
  $("perf-login-sub").textContent = metrics.loginCount
    ? metrics.loginCount + " logins · " + ms(metrics.loginMinMs) + " to " + ms(metrics.loginMaxMs)
    : "Average per wallet";
  $("perf-rise").textContent = metrics.increaseAvgMs == null ? "–" : ms(metrics.increaseAvgMs);
  $("perf-rise-sub").textContent = metrics.increaseCount
    ? metrics.increaseCount + " wallets moved the count"
    : "Average time until the count moves";
  $("perf-limit").textContent = metrics.maxAddedPerWallet == null ? "–" : String(metrics.maxAddedPerWallet);
  $("perf-limit-sub").textContent = metrics.maxAddedPerWallet == null
    ? "Most viewers one wallet added"
    : "Highest rise caused by a single wallet";

  const rows = $("rows");
  const wrap = document.querySelector(".table-wrap");
  const shown = snap.wallets.filter(visible);
  let html;
  if (!shown.length) {
    html = '<tr class="empty"><td colspan="9">' + (snap.wallets.length ? "Nothing in this filter." : "Create wallets to see them here.") + "</td></tr>";
  } else {
    const lines = [];
    for (const wallet of shown) {
      const stop = active.has(wallet.status) || wallet.status === "increasing"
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
  $("create-result").textContent = "Creating " + count + " wallets…";
  try {
    const result = await post("/api/wallets", { count });
    $("create-result").textContent = "Created " + result.count + " wallets in " + result.ms + " ms.";
  } catch (error) {
    $("create-result").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$("visit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector(".primary");
  button.disabled = true;
  $("visit-result").textContent = "Starting visits…";
  try {
    const result = await post("/api/visits", {
      url: $("target-url").value,
      count: Number($("visit-count").value)
    });
    $("visit-result").textContent = "Connecting " + result.queued + " wallets. Each one stays signed in.";
  } catch (error) {
    $("visit-result").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$("stop-all").addEventListener("click", async () => {
  try {
    await post("/api/visits/stop", {});
    $("visit-result").textContent = "Stopped the open visits.";
  } catch (error) {
    $("visit-result").textContent = error.message;
  }
});

$("rows").addEventListener("click", async (event) => {
  const id = event.target && event.target.getAttribute && event.target.getAttribute("data-stop");
  if (!id) return;
  try { await post("/api/visits/stop", { id }); } catch (error) { $("visit-result").textContent = error.message; }
});

document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll(".chip").forEach((item) => item.classList.remove("on"));
    chip.classList.add("on");
    state.filter = chip.getAttribute("data-filter");
    if (state.snap) render(state.snap);
  });
});

async function refreshViewers() {
  try { await post("/api/watch", { url: $("target-url").value }); } catch (error) { /* the visit form reports url errors */ }
}

$("target-url").addEventListener("change", refreshViewers);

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
refreshViewers();
