"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { createDesk } = require("./engine");
const history = require("./history");

const PORT = Number(process.env.PORT) || 8787;
const desk = createDesk();
const FILES = {
  "/": ["dashboard.html", "text/html; charset=utf-8"],
  "/dashboard.css": ["dashboard.css", "text/css; charset=utf-8"],
  "/dashboard.js": ["dashboard.js", "text/javascript; charset=utf-8"],
  "/guide": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/base58.js": ["base58.js", "text/javascript; charset=utf-8"],
  "/vendor/nacl.min.js": ["vendor/nacl.min.js", "text/javascript; charset=utf-8"],
  "/gmgn-logo.svg": ["gmgn-logo.svg", "image/svg+xml; charset=utf-8"],
  "/gmgn-logo.png": ["gmgn-logo.png", "image/png"],
  "/favicon.ico": ["favicon.ico", "image/x-icon"]
};

function send(res, status, body, type) {
  const payload = Buffer.from(body);
  res.writeHead(status, {
    "Content-Type": type || "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store"
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1e6) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch (error) { reject(new Error("invalid json")); }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  try {
    if (req.method === "GET" && url.pathname === "/api/state") {
      return send(res, 200, JSON.stringify(desk.snapshot()));
    }
    if (req.method === "GET" && url.pathname === "/api/history") {
      const id = url.searchParams.get("id");
      if (id) {
        const session = history.getSession(id);
        if (!session) return send(res, 404, JSON.stringify({ error: "That session is not saved." }));
        return send(res, 200, JSON.stringify(session));
      }
      return send(res, 200, JSON.stringify({ sessions: history.listSessions() }));
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "Connection": "keep-alive"
      });
      const unsubscribe = desk.subscribe((snap) => {
        res.write("data: " + JSON.stringify(snap) + "\n\n");
      });
      req.on("close", unsubscribe);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/wallets") {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify(await desk.createWallets(body.count)));
    }
    if (req.method === "POST" && url.pathname === "/api/watch") {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify(await desk.watch(body.url, body.move)));
    }
    if (req.method === "POST" && url.pathname === "/api/logins") {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify(desk.startLogins(body.url, body.count)));
    }
    if (req.method === "POST" && url.pathname === "/api/hides") {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify(desk.startHides(body.url, body.count)));
    }
    if (req.method === "POST" && url.pathname === "/api/visits") {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify(desk.startVisits(body.url, body.count, body.windows)));
    }
    if (req.method === "POST" && url.pathname === "/api/auto") {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify(desk.setAuto(body)));
    }
    if (req.method === "POST" && url.pathname === "/api/visits/stop") {
      const body = await readBody(req);
      if (body.id) desk.stopOne(body.id);
      else desk.stopAll();
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && url.pathname === "/api/pages") {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify(desk.startMulti(body.pages)));
    }
    if (req.method === "POST" && url.pathname === "/api/pages/stop") {
      const body = await readBody(req);
      if (body.page) return send(res, 200, JSON.stringify(desk.stopMultiPage(body.page)));
      desk.stopMulti();
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && url.pathname === "/api/pages/auto") {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify(desk.setMultiAuto(body)));
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      desk.logoutAll();
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    const file = FILES[url.pathname];
    if (req.method === "GET" && file) {
      const disk = path.join(__dirname, file[0]);
      return send(res, 200, fs.readFileSync(disk), file[1]);
    }
    send(res, 404, JSON.stringify({ error: "not found" }));
  } catch (error) {
    send(res, 400, JSON.stringify({ error: error.message || "request failed" }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("dashboard http://127.0.0.1:" + PORT + "/");
});

let closing = false;
function halt() {
  if (closing) return;
  closing = true;
  try { desk.shutdown(); } catch (error) { /* the browser is already gone */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGINT", halt);
process.on("SIGTERM", halt);
