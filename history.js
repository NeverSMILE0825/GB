"use strict";

// Saved monitoring sessions. Counts and the token page only. No wallet keys or logins.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DIR = path.join(__dirname, "data", "history");
const SAMPLE_MS = 5000;
const MAX_SESSIONS = 40;
const MAX_POINTS = 8000;

let current = null;
let saveTimer = null;

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true });
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safeId(id) {
  return typeof id === "string" && /^[a-z0-9]{8,32}$/.test(id);
}

function fileFor(id) {
  return path.join(DIR, id + ".json");
}

function writeSession(session) {
  if (!session || !session.points.length) return;
  ensureDir();
  const body = {
    id: session.id,
    page: session.page,
    chain: session.chain,
    token: session.token,
    startedAt: session.startedAt,
    endedAt: session.endedAt || null,
    points: session.points
  };
  fs.writeFileSync(fileFor(session.id), JSON.stringify(body));
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (current) writeSession(current);
  }, 4000);
  if (saveTimer.unref) saveTimer.unref();
}

function prune() {
  ensureDir();
  const rows = [];
  for (const name of fs.readdirSync(DIR)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!safeId(id)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(fileFor(id), "utf8"));
      rows.push({ id, startedAt: data.startedAt || 0 });
    } catch (error) { /* skip a damaged session file */ }
  }
  rows.sort((a, b) => b.startedAt - a.startedAt);
  for (const row of rows.slice(MAX_SESSIONS)) {
    try { fs.unlinkSync(fileFor(row.id)); } catch (error) { /* already gone */ }
  }
}

function closeSession() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!current) return;
  if (current.points.length) {
    current.endedAt = Date.now();
    writeSession(current);
    prune();
  }
  current = null;
}

function record(pageTarget, sample, ours) {
  if (!pageTarget || !pageTarget.page || !sample || typeof sample.visiting !== "number") return;
  const now = Date.now();
  if (!current || current.page !== pageTarget.page) {
    closeSession();
    current = {
      id: crypto.randomBytes(8).toString("hex"),
      page: pageTarget.page,
      chain: pageTarget.chain || "",
      token: pageTarget.token || "",
      startedAt: now,
      endedAt: null,
      points: []
    };
  }
  const point = {
    t: now,
    v: sample.visiting,
    ours: ours && typeof ours.increase === "number" ? ours.increase : 0,
    lurkers: num(sample.lurkers),
    traders: num(sample.traders),
    hidden: num(sample.hidden),
    max: num(sample.max),
    open: ours && typeof ours.open === "number" ? ours.open : 0
  };
  const last = current.points[current.points.length - 1];
  const same = last
    && last.v === point.v
    && last.ours === point.ours
    && last.lurkers === point.lurkers
    && last.traders === point.traders
    && last.hidden === point.hidden
    && last.open === point.open;
  if (last && now - last.t < SAMPLE_MS && same) return;
  if (last && now - last.t < SAMPLE_MS) Object.assign(last, point);
  else current.points.push(point);
  if (current.points.length > MAX_POINTS) current.points.shift();
  scheduleSave();
}

function readFile(id) {
  if (!safeId(id)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(fileFor(id), "utf8"));
    if (!data || data.id !== id || !Array.isArray(data.points)) return null;
    return data;
  } catch (error) {
    return null;
  }
}

function summarize(data, live) {
  const points = data.points || [];
  if (!points.length) return null;
  let peak = 0;
  for (const point of points) {
    if (typeof point.v === "number" && point.v > peak) peak = point.v;
  }
  const last = points[points.length - 1];
  return {
    id: data.id,
    page: data.page,
    chain: data.chain || "",
    token: data.token || "",
    startedAt: data.startedAt,
    endedAt: data.endedAt || last.t,
    points: points.length,
    peak,
    live: !!live
  };
}

function listSessions() {
  ensureDir();
  const rows = [];
  const seen = new Set();
  if (current && current.points.length) {
    const row = summarize(current, true);
    if (row) {
      rows.push(row);
      seen.add(current.id);
    }
  }
  for (const name of fs.readdirSync(DIR)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (seen.has(id)) continue;
    const data = readFile(id);
    if (!data) continue;
    if (!data.endedAt && data.points.length) {
      data.endedAt = data.points[data.points.length - 1].t;
      writeSession(data);
    }
    const row = summarize(data, false);
    if (row) rows.push(row);
  }
  rows.sort((a, b) => b.startedAt - a.startedAt);
  return rows;
}

function getSession(id) {
  if (current && current.id === id) {
    return {
      id: current.id,
      page: current.page,
      chain: current.chain,
      token: current.token,
      startedAt: current.startedAt,
      endedAt: current.endedAt,
      points: current.points.slice()
    };
  }
  const data = readFile(id);
  if (!data || !data.points.length) return null;
  return {
    id: data.id,
    page: data.page,
    chain: data.chain || "",
    token: data.token || "",
    startedAt: data.startedAt,
    endedAt: data.endedAt || data.points[data.points.length - 1].t,
    points: data.points
  };
}

module.exports = { record, closeSession, listSessions, getSession };
