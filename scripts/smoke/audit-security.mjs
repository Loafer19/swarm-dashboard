// Regression smoke test for the 2026-12-30 security audit fixes (items 1-6).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { resolveTrustProxy } from "../../server/security/control-plane.js";
import { runGh } from "../../server/store/pr-review-comments.js";
import { runIntegrationGate } from "../../server/store/integration-gate.js";
import { discoverRepos } from "../../server/store/node-inventory.js";

const SECRET_PW = "audit-sec-pass-987654";
const SECRET_WTOK = "audit-worker-tok-543210";
const SECRET_TG = "999999:AUDIT_FAKE_TELEGRAM_TOKEN";
const SECRET_DB = "postgres://user:audit_secret_db@db.local/swarm";

const dirs = [];
const children = [];

function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function waitHealth(base, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(base + "/api/health");
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server failed to start at " + base);
}

async function startServer({ dataDir, env = {}, secretPipe = null }) {
  const port = await freePort();
  const baseEnv = {
    ...process.env,
    PORT: String(port),
    SWARM_DATA_DIR: dataDir,
    SWARM_ADAPTER: "local",
    SWARM_FORCE_DEMO: "0",
    ...env,
  };
  const stdio = secretPipe ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"];
  if (secretPipe) baseEnv.SWARM_SECRET_FD = "3";
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: process.cwd(),
    env: baseEnv,
    stdio,
  });
  children.push(child);
  if (secretPipe && child.stdio[3]) {
    child.stdio[3].on("error", () => {});
    child.stdio[3].end(JSON.stringify(secretPipe));
  }
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const base = "http://127.0.0.1:" + port;
  try {
    await waitHealth(base);
  } catch (e) {
    throw new Error(e.message + "\n" + stderr.slice(-500));
  }
  return { child, port, base };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, 3000);
    child.once("exit", () => { clearTimeout(t); resolve(); });
  });
}

function extractCookie(res) {
  const raw = res.headers.get("set-cookie") || "";
  return raw.split(";")[0];
}

try {
  // ---- 1. Helpers do not inherit hub secrets ----
  {
    const saved = {
      DASHBOARD_PASSWORD: process.env.DASHBOARD_PASSWORD,
      SWARM_WORKER_TOKEN: process.env.SWARM_WORKER_TOKEN,
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
      DATABASE_URL: process.env.DATABASE_URL,
      SWARM_ALLOW_COMMAND_EXEC: process.env.SWARM_ALLOW_COMMAND_EXEC,
      PATH: process.env.PATH,
      GH_TOKEN: process.env.GH_TOKEN,
      SWARM_REPOS_DIR: process.env.SWARM_REPOS_DIR,
    };
    const binDir = mkTmp("swarm-audit-bin-");
    const reposParent = mkTmp("swarm-audit-repos-");
    const repoDir = path.join(reposParent, "demo-repo");
    fs.mkdirSync(repoDir);
    const fakeGh = path.join(binDir, "gh");
    fs.writeFileSync(fakeGh, "#!/bin/sh\nenv\n", { mode: 0o755 });
    try {
      process.env.DASHBOARD_PASSWORD = SECRET_PW;
      process.env.SWARM_WORKER_TOKEN = SECRET_WTOK;
      process.env.TELEGRAM_BOT_TOKEN = SECRET_TG;
      process.env.DATABASE_URL = SECRET_DB;
      process.env.SWARM_ALLOW_COMMAND_EXEC = "1";
      process.env.GH_TOKEN = "gho_allowed_test_token";
      process.env.PATH = binDir + ":" + (saved.PATH || "");

      const ghOut = await runGh(["--version"]);
      assert.ok(!ghOut.includes(SECRET_PW), "runGh leaked DASHBOARD_PASSWORD");
      assert.ok(!ghOut.includes(SECRET_WTOK), "runGh leaked SWARM_WORKER_TOKEN");
      assert.ok(!ghOut.includes(SECRET_TG), "runGh leaked TELEGRAM_BOT_TOKEN");
      assert.ok(!ghOut.includes(SECRET_DB), "runGh leaked DATABASE_URL");
      assert.ok(ghOut.includes("GH_TOKEN=gho_allowed_test_token"), "runGh must keep GH_TOKEN");

      // Integration gate buildCmd env check
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Audit"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "audit@local"], { cwd: repoDir, stdio: "ignore" });
      fs.writeFileSync(path.join(repoDir, "a.txt"), "base\n");
      execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["checkout", "-b", "feat/x"], { cwd: repoDir, stdio: "ignore" });
      fs.writeFileSync(path.join(repoDir, "b.txt"), "branch\n");
      execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "feat"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "ignore" });

      const envDumpFile = path.join(binDir, "gate-env.txt");
      const gate = await runIntegrationGate({
        repoPath: repoDir,
        baseRef: "main",
        branches: ["feat/x"],
        buildCmd: "env > " + JSON.stringify(envDumpFile),
      });
      assert.equal(gate.status, "passed", "integration gate failed: " + gate.summary);
      const gateEnv = fs.readFileSync(envDumpFile, "utf8");
      assert.ok(!gateEnv.includes(SECRET_PW), "integration-gate leaked DASHBOARD_PASSWORD");
      assert.ok(!gateEnv.includes(SECRET_WTOK), "integration-gate leaked SWARM_WORKER_TOKEN");
      assert.ok(!gateEnv.includes(SECRET_TG), "integration-gate leaked TELEGRAM_BOT_TOKEN");
      assert.ok(!gateEnv.includes(SECRET_DB), "integration-gate leaked DATABASE_URL");

      // node-inventory discoverRepos still works with scrubbed env
      process.env.SWARM_REPOS_DIR = reposParent;
      const repos = await discoverRepos();
      assert.ok(repos.some((r) => r.path === repoDir), "discoverRepos finds temp repo");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  // ---- 2. trust proxy config + rate limit ----
  {
    assert.equal(resolveTrustProxy({}), "loopback, linklocal, uniquelocal");
    assert.equal(resolveTrustProxy({ SWARM_TRUST_PROXY: "0" }), false);
    assert.equal(resolveTrustProxy({ SWARM_TRUST_PROXY: "false" }), false);
    assert.equal(resolveTrustProxy({ SWARM_TRUST_PROXY: "1" }), 1);
    assert.equal(resolveTrustProxy({ SWARM_TRUST_PROXY: "loopback" }), "loopback");

    // 2a: Direct mode (SWARM_TRUST_PROXY=0) ignores spoofed X-Forwarded-For
    const dirNoProxy = mkTmp("swarm-audit-noproxy-");
    const sNoProxy = await startServer({
      dataDir: dirNoProxy,
      env: { DASHBOARD_PASSWORD: SECRET_PW, SWARM_TRUST_PROXY: "0" },
    });
    for (let i = 0; i < 10; i++) {
      const r = await fetch(sNoProxy.base + "/api/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100." + (i + 1) },
        body: JSON.stringify({ password: "wrong" }),
      });
      assert.equal(r.status, 401, "attempt " + i);
    }
    const blocked = await fetch(sNoProxy.base + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.99" },
      body: JSON.stringify({ password: SECRET_PW }),
    });
    assert.equal(blocked.status, 429, "spoofed X-Forwarded-For must not bypass rate limit");
    await stopChild(sNoProxy.child);

    // 2b: Default proxy mode behind loopback/Docker Traefik isolates real client IPs
    const dirProxy = mkTmp("swarm-audit-proxy-");
    const sProxy = await startServer({
      dataDir: dirProxy,
      env: { DASHBOARD_PASSWORD: SECRET_PW },
    });
    for (let i = 0; i < 10; i++) {
      const r = await fetch(sProxy.base + "/api/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.50" },
        body: JSON.stringify({ password: "wrong" }),
      });
      assert.equal(r.status, 401);
    }
    // Same client IP with spoofed left-hand header is still blocked
    const spoofBlocked = await fetch(sProxy.base + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "1.2.3.4, 203.0.113.50" },
      body: JSON.stringify({ password: SECRET_PW }),
    });
    assert.equal(spoofBlocked.status, 429, "right-most non-private IP must remain rate-limited");
    // Different real client IP is NOT locked out
    const otherIp = await fetch(sProxy.base + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.51" },
      body: JSON.stringify({ password: SECRET_PW }),
    });
    assert.equal(otherIp.status, 200, "other client IP behind proxy must not be locked out");
    await stopChild(sProxy.child);
  }

  // ---- 3. Secret pipe keeps hub secrets out of /proc/<pid>/environ ----
  // ---- 4. Server-side sessions + logout revocation + password rotation ----
  // ---- 5. Worker WebSocket rejects ?token= by default, accepts Bearer header ----
  {
    const dir = mkTmp("swarm-audit-sess-");
    const s1 = await startServer({
      dataDir: dir,
      env: { DASHBOARD_PASSWORD: "", SWARM_WORKER_TOKEN: "" },
      secretPipe: { DASHBOARD_PASSWORD: SECRET_PW, SWARM_WORKER_TOKEN: SECRET_WTOK },
    });

    // Item 3 check on Linux
    const procEnvPath = "/proc/" + s1.child.pid + "/environ";
    if (fs.existsSync(procEnvPath)) {
      const procEnv = fs.readFileSync(procEnvPath, "utf8");
      assert.ok(!procEnv.includes(SECRET_PW), "/proc/<pid>/environ must not contain DASHBOARD_PASSWORD");
      assert.ok(!procEnv.includes(SECRET_WTOK), "/proc/<pid>/environ must not contain SWARM_WORKER_TOKEN");
    }

    // Item 4: two logins issue distinct random session cookies
    const l1 = await fetch(s1.base + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: SECRET_PW }),
    });
    assert.equal(l1.status, 200);
    const c1 = extractCookie(l1);

    const l2 = await fetch(s1.base + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: SECRET_PW }),
    });
    assert.equal(l2.status, 200);
    const c2 = extractCookie(l2);
    assert.notEqual(c1, c2, "sessions must be unique random tokens, not a shared HMAC");

    // Logout revokes c1 server-side
    const out = await fetch(s1.base + "/api/logout", {
      method: "POST",
      headers: { cookie: c1 },
    });
    assert.equal(out.status, 200);
    const afterLogout = await (await fetch(s1.base + "/api/session", { headers: { cookie: c1 } })).json();
    assert.equal(afterLogout.authed, false, "revoked session must fail /api/session");
    const apiBlocked = await fetch(s1.base + "/api/local/agents", { headers: { cookie: c1 } });
    assert.equal(apiBlocked.status, 401, "revoked session must fail protected API");
    const c2StillValid = await (await fetch(s1.base + "/api/session", { headers: { cookie: c2 } })).json();
    assert.equal(c2StillValid.authed, true, "other session must remain valid");

    // Item 5: worker WS rejects ?token= and accepts Authorization: Bearer
    const queryStatus = await new Promise((resolve) => {
      const ws = new WebSocket("ws://127.0.0.1:" + s1.port + "/ws/worker?token=" + encodeURIComponent(SECRET_WTOK));
      ws.once("unexpected-response", (_req, res) => { res.resume(); resolve(res.statusCode); });
      ws.once("open", () => { ws.close(); resolve(200); });
      ws.once("error", () => {});
    });
    assert.equal(queryStatus, 401, "worker ?token= must be rejected by default");

    const headerOk = await new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:" + s1.port + "/ws/worker", {
        headers: { Authorization: "Bearer " + SECRET_WTOK },
      });
      const t = setTimeout(() => { ws.terminate(); reject(new Error("ws timeout")); }, 4000);
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "register", node: { id: "audit-w1", name: "Audit W1", maxSlots: 1 } }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "register.ok") { clearTimeout(t); ws.close(); resolve(true); }
      });
      ws.once("unexpected-response", (_req, res) => { clearTimeout(t); res.resume(); reject(new Error("http " + res.statusCode)); });
    });
    assert.equal(headerOk, true, "worker Authorization: Bearer must connect");

    await stopChild(s1.child);

    // Restart with SAME password -> c2 persists across restart
    const s2 = await startServer({
      dataDir: dir,
      env: { DASHBOARD_PASSWORD: SECRET_PW, SWARM_WORKER_TOKEN: SECRET_WTOK },
    });
    const persisted = await (await fetch(s2.base + "/api/session", { headers: { cookie: c2 } })).json();
    assert.equal(persisted.authed, true, "session must persist across restart with same password");
    await stopChild(s2.child);

    // Restart with DIFFERENT password -> c2 is invalidated
    const s3 = await startServer({
      dataDir: dir,
      env: { DASHBOARD_PASSWORD: SECRET_PW + "-rotated", SWARM_WORKER_TOKEN: SECRET_WTOK },
    });
    const rotated = await (await fetch(s3.base + "/api/session", { headers: { cookie: c2 } })).json();
    assert.equal(rotated.authed, false, "password change must invalidate old sessions");
    await stopChild(s3.child);
  }

  console.log("audit-security smoke: ok");
} finally {
  for (const c of children) { try { c.kill("SIGKILL"); } catch {} }
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}
