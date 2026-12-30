#!/usr/bin/env node
// P0-1 / P1-9: empty-password bind, Compose host port, sh -lc, customCommand, Secure cookie.
import {
  COMPOSE_HOST_IP_EXPR,
  composeHostIp,
  commandExecAllowed,
  requestIsHttps,
  resolveListen,
  sessionCookieHeader,
} from "../../server/security/control-plane.js";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// CJS lookup after the guard is installed. A static ESM import of execFile is
// snapshotted before module bodies run, so it would miss the patch.
const { execFile, execFileSync, spawn } = createRequire(import.meta.url)("node:child_process");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const children = [];
const dirs = [];
let passed = 0;

function check(name, cond, detail = "") {
  assert.ok(cond, "FAILED: " + name + (detail ? " (" + detail + ")" : ""));
  passed++;
  console.log("  [ok] " + name);
}

function savedEnv() {
  return {
    DASHBOARD_PASSWORD: process.env.DASHBOARD_PASSWORD,
    DASHBOARD_ALLOW_EMPTY_PASSWORD: process.env.DASHBOARD_ALLOW_EMPTY_PASSWORD,
    SWARM_ALLOW_COMMAND_EXEC: process.env.SWARM_ALLOW_COMMAND_EXEC,
  };
}

function restoreEnv(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
}

function clearControlEnv() {
  delete process.env.DASHBOARD_PASSWORD;
  delete process.env.DASHBOARD_ALLOW_EMPTY_PASSWORD;
  delete process.env.SWARM_ALLOW_COMMAND_EXEC;
}

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(fn, ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = await fn();
    if (value) return value;
    await wait(40);
  }
  return null;
}

function waitExit(child, ms) {
  if (child.exitCode != null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function childEnv(extra) {
  const env = { ...process.env };
  delete env.DASHBOARD_PASSWORD;
  delete env.DASHBOARD_ALLOW_EMPTY_PASSWORD;
  delete env.SWARM_ALLOW_COMMAND_EXEC;
  delete env.DATABASE_URL;
  delete env.PAPERCLIP_API_URL;
  delete env.PAPERCLIP_API_KEY;
  delete env.TELEGRAM_BOT_TOKEN;
  delete env.TELEGRAM_CHAT_ID;
  delete env.TELEGRAM_WEBHOOK_SECRET;
  return {
    ...env,
    SWARM_FORCE_DEMO: "1",
    SWARM_ADAPTER: "demo",
    ...extra,
  };
}

function listeningIps(port) {
  const hexPort = Number(port).toString(16).toUpperCase().padStart(4, "0");
  const ips = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const [ip, p] = String(parts[1] || "").split(":");
      if (!p || p.toUpperCase() !== hexPort) continue;
      if (parts[3] !== "0A") continue;
      ips.push(String(ip || "").toUpperCase());
    }
  }
  return ips;
}

function spawnServer(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-cp-"));
  dirs.push(dir);
  const port = 20000 + Math.floor(Math.random() * 25000);
  const logs = { out: "", err: "" };
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: root,
    env: childEnv({ PORT: String(port), SWARM_DATA_DIR: dir, ...extra }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout.on("data", (buf) => { logs.out += buf.toString(); });
  child.stderr.on("data", (buf) => { logs.err += buf.toString(); });
  return { child, port, dir, logs };
}

async function stopChild(child) {
  if (!child || child.exitCode != null) return;
  try { child.kill("SIGTERM"); } catch { /* already gone */ }
  const code = await waitExit(child, 3000);
  if (code == null) {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

function cookieList(res) {
  if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie();
  const one = res.headers.get("set-cookie");
  return one ? [one] : [];
}

function hasSecure(cookies) {
  return cookies.some((cookie) => /(?:^|;)\s*Secure(?:;|$)/i.test(cookie));
}

function initRepo(dir) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "smoke@local"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Smoke"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "README"), "smoke\n");
  execFileSync("git", ["add", "README"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["branch", "gate-smoke"], { cwd: dir, stdio: "pipe" });
}

function interpolateHostIp(password) {
  const value = password == null ? "" : String(password);
  return COMPOSE_HOST_IP_EXPR.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:\+|:-)([^}]*)\}/g, (_all, _name, op, repl) => {
    const empty = value === "";
    if (op === ":+") return empty ? "" : repl;
    return empty ? repl : "";
  });
}

async function runExec(command) {
  return new Promise((resolve) => {
    execFile("sh", ["-lc", command], (err) => {
      resolve({ blocked: Boolean(err), message: err ? err.message : "" });
    });
  });
}

const saved = savedEnv();
try {
  clearControlEnv();

  const refused = resolveListen({ DASHBOARD_PASSWORD: "" });
  check("empty password refuses startup", refused.refuse === true && refused.host === "127.0.0.1");
  check("opt-out true is not the flag", resolveListen({ DASHBOARD_ALLOW_EMPTY_PASSWORD: "true" }).refuse === true);
  const opted = resolveListen({ DASHBOARD_ALLOW_EMPTY_PASSWORD: "1" });
  check("opt-out binds loopback and does not refuse", opted.refuse === false && opted.host === "127.0.0.1");
  const locked = resolveListen({ DASHBOARD_PASSWORD: "secret", DASHBOARD_ALLOW_EMPTY_PASSWORD: "1" });
  check("password keeps 0.0.0.0 even if opt-out is set", locked.refuse === false && locked.host === "0.0.0.0");

  check("command exec default closed", commandExecAllowed({ DASHBOARD_PASSWORD: "secret" }) === false);
  check("flag without password stays closed on the hub", commandExecAllowed({ SWARM_ALLOW_COMMAND_EXEC: "1" }) === false);
  check("flag plus password opens the hub", commandExecAllowed({ DASHBOARD_PASSWORD: "secret", SWARM_ALLOW_COMMAND_EXEC: "1" }) === true);
  check("worker still needs the flag", commandExecAllowed({ SWARM_WORKER_TOKEN: "tok" }, { worker: true }) === false);
  check("worker flag opens without the dashboard password", commandExecAllowed({ SWARM_ALLOW_COMMAND_EXEC: "1" }, { worker: true }) === true);

  const httpReq = { secure: false, protocol: "http", headers: {} };
  const forwarded = { secure: false, protocol: "http", headers: { "x-forwarded-proto": "https" } };
  const forwardedList = { secure: false, headers: { "x-forwarded-proto": "https, http" } };
  const plainForward = { secure: false, headers: { "x-forwarded-proto": "http" } };
  check("plain HTTP is not treated as HTTPS", requestIsHttps(httpReq) === false);
  check("X-Forwarded-Proto=https is HTTPS", requestIsHttps(forwarded) === true && requestIsHttps(forwardedList) === true);
  check("X-Forwarded-Proto=http is not HTTPS", requestIsHttps(plainForward) === false);
  const httpCookie = sessionCookieHeader("abc", httpReq, { maxAge: 2592000 });
  const httpsCookie = sessionCookieHeader("abc", forwarded, { maxAge: 2592000 });
  check("Secure absent on HTTP", !httpCookie.includes("Secure") && httpCookie.includes("HttpOnly") && httpCookie.includes("SameSite=Lax"));
  check("Secure present for forwarded HTTPS", httpsCookie.includes("Secure") && httpsCookie.includes("HttpOnly"));
  const logout = sessionCookieHeader("", httpReq, { maxAge: 0, sameSite: false });
  check("HTTP logout cookie is not Secure", logout.startsWith("swarm_session=;") && !logout.includes("Secure") && !logout.includes("SameSite"));

  const compose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  check("compose uses the password host_ip expression", compose.includes('host_ip: "' + COMPOSE_HOST_IP_EXPR + '"'));
  check("compose has no unconditional 3000:3000 publish", !/^\s+-\s+["']?3000:3000["']?\s*$/m.test(compose));
  check("empty password does not publish an open host", interpolateHostIp("") === "127.0.0.1" && composeHostIp("") === "127.0.0.1");
  check("set password publishes 0.0.0.0", interpolateHostIp("secret") === "0.0.0.0" && composeHostIp("secret") === "0.0.0.0");

  const indexSrc = fs.readFileSync(path.join(root, "server/index.js"), "utf8");
  const firstImport = indexSrc.split("\n").find((line) => line.startsWith("import "));
  check("process entry installs the guard before other imports", firstImport === 'import "./security/control-plane.js";');
  const localSrc = fs.readFileSync(path.join(root, "server/adapters/localCli.js"), "utf8");
  const workerSrc = fs.readFileSync(path.join(root, "worker/index.js"), "utf8");
  check("local CLI and worker gate customCommand", localSrc.includes("commandExecAllowed()") && workerSrc.includes("commandExecAllowed(process.env, { worker: true })"));

  const marker = path.join(os.tmpdir(), "swarm-cp-marker-" + process.pid);
  try { fs.rmSync(marker, { force: true }); } catch { /* absent */ }
  const blockedExec = await runExec("touch " + shQuote(marker));
  check("sh -lc is blocked by default", blockedExec.blocked && blockedExec.message.includes("command execution is disabled") && !fs.existsSync(marker));
  const gitVersion = await new Promise((resolve) => {
    execFile("git", ["--version"], (err, stdout) => resolve({ err, stdout: String(stdout || "") }));
  });
  check("git execFile still runs", !gitVersion.err && /git version/.test(gitVersion.stdout));

  process.env.DASHBOARD_PASSWORD = "secret";
  process.env.SWARM_ALLOW_COMMAND_EXEC = "1";
  const allowedExec = await runExec("touch " + shQuote(marker));
  check("sh -lc runs when flag and password are set", !allowedExec.blocked && fs.existsSync(marker));
  clearControlEnv();
  try { fs.rmSync(marker, { force: true }); } catch { /* absent */ }

  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-cp-gate-"));
  dirs.push(gateDir);
  initRepo(gateDir);
  const gateMarker = path.join(gateDir, "should-not-exist");
  const { runIntegrationGate } = await import("../../server/store/integration-gate.js");
  const blockedGate = await runIntegrationGate({
    repoPath: gateDir,
    baseRef: "HEAD",
    branches: ["gate-smoke"],
    buildCmd: "touch " + shQuote(gateMarker),
    adapterMode: "local",
  });
  check("integration gate does not run buildCmd by default", blockedGate.buildOk === false && blockedGate.status === "failed" && !fs.existsSync(gateMarker), blockedGate.summary || "");

  process.env.DASHBOARD_PASSWORD = "secret";
  process.env.SWARM_ALLOW_COMMAND_EXEC = "1";
  const allowMarker = path.join(gateDir, "did-run");
  const allowedGate = await runIntegrationGate({
    repoPath: gateDir,
    baseRef: "HEAD",
    branches: ["gate-smoke"],
    buildCmd: "touch " + shQuote(allowMarker),
    adapterMode: "local",
  });
  check("integration gate buildCmd runs only when explicitly enabled", allowedGate.buildOk === true && fs.existsSync(allowMarker), allowedGate.summary || "");
  clearControlEnv();

  const refusedProc = spawnServer({});
  const refusedCode = await waitExit(refusedProc.child, 15000);
  check("process refuses to start without a password", refusedCode === 1 && /DASHBOARD_ALLOW_EMPTY_PASSWORD=1/.test(refusedProc.logs.err) && !/listening on/.test(refusedProc.logs.out), refusedProc.logs.err.slice(-400));

  const fakeOpt = spawnServer({ DASHBOARD_ALLOW_EMPTY_PASSWORD: "true" });
  const fakeCode = await waitExit(fakeOpt.child, 15000);
  check("only DASHBOARD_ALLOW_EMPTY_PASSWORD=1 opts out", fakeCode === 1 && !/listening on/.test(fakeOpt.logs.out), fakeOpt.logs.err.slice(-400));

  const loop = spawnServer({ DASHBOARD_ALLOW_EMPTY_PASSWORD: "1" });
  const loopBind = await waitUntil(() => {
    const match = loop.logs.out.match(/listening on (\S+)/);
    return match ? match[1] : null;
  }, 20000);
  check("opt-out listens on 127.0.0.1", loopBind === "127.0.0.1:" + loop.port, loop.logs.err.slice(-500) || loop.logs.out.slice(-500));
  const loopIps = listeningIps(loop.port);
  check("opt-out socket is loopback only", loopIps.includes("0100007F") && !loopIps.includes("00000000"), loopIps.join(","));
  const loopHealth = await fetch("http://127.0.0.1:" + loop.port + "/api/health");
  check("opt-out health check answers on loopback", loopHealth.ok);
  await stopChild(loop.child);

  const password = "cp-smoke-password";
  const secureSrv = spawnServer({ DASHBOARD_PASSWORD: password, DASHBOARD_ALLOW_EMPTY_PASSWORD: "1" });
  const secureBind = await waitUntil(() => {
    const match = secureSrv.logs.out.match(/listening on (\S+)/);
    return match ? match[1] : null;
  }, 20000);
  check("password binds 0.0.0.0 even with the opt-out set", secureBind === "0.0.0.0:" + secureSrv.port, secureSrv.logs.err.slice(-500) || secureSrv.logs.out.slice(-500));
  const openIps = listeningIps(secureSrv.port);
  check("password socket is the wildcard host", openIps.includes("00000000"), openIps.join(","));
  const base = "http://127.0.0.1:" + secureSrv.port;

  const loginHttp = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  const httpCookies = cookieList(loginHttp);
  check("login on plain HTTP omits Secure", loginHttp.ok && httpCookies.length === 1 && !hasSecure(httpCookies) && /HttpOnly/i.test(httpCookies[0]));

  const loginHttps = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
    body: JSON.stringify({ password }),
  });
  const httpsCookies = cookieList(loginHttps);
  check("login behind X-Forwarded-Proto=https sets Secure", loginHttps.ok && hasSecure(httpsCookies) && /HttpOnly/i.test(httpsCookies[0]));

  const logoutHttp = await fetch(base + "/api/logout", { method: "POST" });
  const logoutCookies = cookieList(logoutHttp);
  check("logout on plain HTTP omits Secure", logoutHttp.ok && logoutCookies.length === 1 && !hasSecure(logoutCookies));

  const session = httpCookies[0].split(";")[0];
  const authHeaders = { "content-type": "application/json", cookie: session };
  const noAuth = await fetch(base + "/api/local/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cli: "custom", customCommand: "/bin/true" }),
  });
  check("customCommand without a session is unauthorized", noAuth.status === 401);
  const customDenied = await fetch(base + "/api/local/agents", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ name: "Unsafe", cli: "custom", customCommand: "/bin/true", repoPath: "/tmp" }),
  });
  const customBody = await customDenied.json();
  check("authenticated customCommand stays closed without the flag", customDenied.status === 403 && /disabled/.test(customBody.error || ""));
  const gateDenied = await fetch(base + "/api/missions/missing/integration-gate", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ buildCmd: "true" }),
  });
  const gateBody = await gateDenied.json();
  check("authenticated buildCmd stays closed without the flag", gateDenied.status === 403 && /disabled/.test(gateBody.error || ""));
  const missionDenied = await fetch(base + "/api/missions", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ title: "no shell", goal: "do not run", buildCmd: "true" }),
  });
  check("mission create rejects buildCmd without the flag", missionDenied.status === 403);
  await stopChild(secureSrv.child);

  const openSrv = spawnServer({ DASHBOARD_PASSWORD: password, SWARM_ALLOW_COMMAND_EXEC: "1" });
  const openBind = await waitUntil(() => /listening on /.test(openSrv.logs.out), 20000);
  check("explicit command exec still starts", Boolean(openBind), openSrv.logs.err.slice(-500));
  const openBase = "http://127.0.0.1:" + openSrv.port;
  const openLogin = await fetch(openBase + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  const openCookie = cookieList(openLogin)[0].split(";")[0];
  const created = await fetch(openBase + "/api/local/agents", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: openCookie },
    body: JSON.stringify({ name: "Allowed", cli: "custom", customCommand: "/bin/true", repoPath: "/tmp" }),
  });
  const createdBody = await created.json();
  check("customCommand can be saved when flag and password are set", created.status === 201 && createdBody.agent?.cli === "custom", JSON.stringify(createdBody).slice(0, 300));
  await stopChild(openSrv.child);

  console.log("\nALL " + passed + " CONTROL PLANE CHECKS PASSED");
} finally {
  restoreEnv(saved);
  for (const child of children) {
    if (child.exitCode == null) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}
