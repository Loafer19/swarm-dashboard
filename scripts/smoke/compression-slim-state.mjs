#!/usr/bin/env node
// Compression: text/JSON responses are gzip/brotli encoded when the client accepts it.
// Slim state: /api/state?slim=1 and the dashboard socket drop issue descriptions and
// run result/tails; the default /api/state keeps them. Issue detail is on demand.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { slimState } from "../../server/store/slim-state.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on("error", reject);
  });
}

async function startServer(dir) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "server", "index.js")], {
    cwd: root,
    env: { ...process.env, SWARM_DATA_DIR: dir, DASHBOARD_PASSWORD: "smoke-pass", PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "test", SWARM_ADAPTER: "local" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error("server exited " + child.exitCode + ": " + log);
    try { if ((await fetch("http://127.0.0.1:" + port + "/api/health")).ok) return { child, port }; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill("SIGKILL");
  throw new Error("server did not become healthy: " + log);
}

// unit: slim keeps everything except the heavy fields
{
  const full = {
    issues: [{ id: "i1", title: "t", description: "x".repeat(5000) }, { id: "i2", title: "u", description: "" }],
    runs: [{ id: "r1", status: "succeeded", result: "y".repeat(4000), stdoutTail: "z".repeat(4000), stderrTail: "e" }],
    agents: [{ id: "a" }],
  };
  const slim = slimState(full);
  assert.equal(slim.issues[0].description, undefined);
  assert.equal(slim.issues[0].hasDescription, true);
  assert.equal(slim.issues[1].hasDescription, false);
  assert.equal(slim.issues[0].title, "t");
  assert.equal(slim.runs[0].result, undefined);
  assert.equal(slim.runs[0].stdoutTail, undefined);
  assert.equal(slim.runs[0].stderrTail, undefined);
  assert.equal(slim.runs[0].status, "succeeded");
  assert.equal(full.issues[0].description.length, 5000, "input not mutated");
  assert.ok(JSON.stringify(slim).length < JSON.stringify(full).length / 4);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-compress-"));
let server;
try {
  server = await startServer(tmp);
  const base = "http://127.0.0.1:" + server.port;
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-pass" }) });
  assert.equal(login.status, 200);
  const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];

  // Raw request so fetch does not transparently decode.
  const raw = (p, encoding) => new Promise((resolve, reject) => {
    const req = net.connect(server.port, "127.0.0.1", () => {
      req.write("GET " + p + " HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nCookie: " + cookie + "\r\n" + (encoding ? "Accept-Encoding: " + encoding + "\r\n" : "Accept-Encoding: identity\r\n") + "\r\n");
    });
    const bufs = [];
    req.on("data", (d) => bufs.push(d));
    req.on("end", () => {
      const all = Buffer.concat(bufs);
      const idx = all.indexOf("\r\n\r\n");
      const head = all.subarray(0, idx).toString();
      let body = all.subarray(idx + 4);
      if (/transfer-encoding: chunked/i.test(head)) {
        const parts = [];
        let off = 0;
        while (off < body.length) {
          const nl = body.indexOf("\r\n", off);
          const size = parseInt(body.subarray(off, nl).toString(), 16);
          if (!size) break;
          parts.push(body.subarray(nl + 2, nl + 2 + size));
          off = nl + 2 + size + 2;
        }
        body = Buffer.concat(parts);
      }
      const enc = (head.match(/content-encoding: *(\S+)/i) || [])[1] || null;
      resolve({ head, enc, body });
    });
    req.on("error", reject);
  });

  const plain = await raw("/api/state", null);
  assert.equal(plain.enc, null, "no encoding when client does not accept it");
  const gz = await raw("/api/state", "gzip");
  assert.equal(gz.enc, "gzip", "gzip when accepted");
  assert.equal(zlib.gunzipSync(gz.body).toString(), plain.body.toString(), "gzip roundtrip");
  const br = await raw("/api/state", "br, gzip");
  assert.equal(br.enc, "br", "brotli preferred");
  assert.equal(zlib.brotliDecompressSync(br.body).toString(), plain.body.toString(), "brotli roundtrip");

  const assets = fs.existsSync(path.join(root, "web", "dist", "assets")) ? fs.readdirSync(path.join(root, "web", "dist", "assets")).filter((f) => f.endsWith(".js")) : [];
  if (assets.length) {
    const js = await raw("/assets/" + assets[0], "gzip");
    assert.equal(js.enc, "gzip", "static js compressed");
  }
  const small = await raw("/api/session", "gzip");
  assert.equal(small.enc, null, "tiny responses stay uncompressed");

  const full = JSON.parse(plain.body.toString());
  const slimRes = await fetch(base + "/api/state?slim=1", { headers: { cookie } });
  const slim = await slimRes.json();
  assert.equal(slim.slim, true);
  for (const i of slim.issues || []) assert.equal(i.description, undefined, "slim issues carry no description");
  for (const r of slim.runs || []) {
    assert.equal(r.result, undefined, "slim runs carry no result");
    assert.equal(r.stdoutTail, undefined, "slim runs carry no stdoutTail");
  }
  assert.equal(full.slim, undefined, "default state unchanged");
  assert.ok(JSON.stringify(slim).length <= JSON.stringify(full).length + 200, "slim not larger than full");

  const missing = await fetch(base + "/api/issues/does-not-exist", { headers: { cookie } });
  assert.equal(missing.status, 404);
  if ((full.issues || []).length) {
    const one = await fetch(base + "/api/issues/" + encodeURIComponent(full.issues[0].id), { headers: { cookie } });
    assert.equal(one.status, 200);
    const issue = await one.json();
    assert.equal(issue.id, full.issues[0].id);
    assert.ok("description" in issue);
  }
  assert.equal((await fetch(base + "/api/issues/x")).status, 401, "issue detail requires auth");

  // Dashboard socket sends the slim snapshot.
  const wsState = await new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace("http", "ws") + "/ws", { headers: { cookie } });
    const timer = setTimeout(() => reject(new Error("ws timeout")), 10000);
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString());
      if (m.type === "state") { clearTimeout(timer); ws.close(); resolve(m.state); }
    });
    ws.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
  assert.equal(wsState.slim, true, "socket state is slim");
  for (const r of wsState.runs || []) assert.equal(r.stdoutTail, undefined);

  console.log("compression-slim-state smoke ok");
} finally {
  if (server) server.child.kill("SIGTERM");
  fs.rmSync(tmp, { recursive: true, force: true });
}
