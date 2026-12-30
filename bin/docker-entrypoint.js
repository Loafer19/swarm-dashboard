#!/usr/bin/env node
// Starts as root so a named volume at SWARM_DATA_DIR is writable, then
// drops to the image's node user (uid 1000) before the server.
// When starting the hub server as root, blocked hub secrets are passed over
// pipe fd 3 instead of execve env so they never appear in /proc/<pid>/environ.
import { spawn } from "node:child_process";
import { chownSync, mkdirSync } from "node:fs";
import path from "node:path";
import { isBlockedEnvKey } from "../server/store/agent-env.js";

const dir = process.env.SWARM_DATA_DIR || "/data";
const homeDir = process.env.HOME && process.env.HOME !== "/root" ? process.env.HOME : path.join(dir, "home");
const binDir = path.join(dir, "bin");
const reposDir = path.join(dir, "repos");

for (const d of [dir, homeDir, binDir, reposDir]) {
  try { mkdirSync(d, { recursive: true }); } catch { /* created later if possible */ }
}

const cmd = process.argv.slice(2);
const run = cmd.length ? cmd : ["node", "server/index.js"];
const NODE_UID = 1000;
const isHubServer = run.length >= 2 && run[0] === "node" && run[1].endsWith("server/index.js");

function childEnv() {
  const env = { ...process.env, HOME: homeDir };
  const currentPath = String(env.PATH || "");
  if (!currentPath.split(":").includes(binDir)) {
    env.PATH = binDir + (currentPath ? ":" + currentPath : "");
  }
  return env;
}

function splitSecretEnv(env) {
  const publicEnv = {};
  const secretEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === null) continue;
    if (isBlockedEnvKey(k)) secretEnv[k] = String(v);
    else publicEnv[k] = String(v);
  }
  return { publicEnv, secretEnv };
}

function spawnCmd(uid, useSecretPipe = false) {
  const nodeBin = run[0] === "node";
  const bin = nodeBin ? process.execPath : run[0];
  const args = run.slice(1);
  const fullEnv = childEnv();
  let env = fullEnv;
  let secretPayload = null;
  let stdio = "inherit";
  if (useSecretPipe) {
    const split = splitSecretEnv(fullEnv);
    env = { ...split.publicEnv, SWARM_SECRET_FD: "3" };
    secretPayload = JSON.stringify(split.secretEnv);
    stdio = ["inherit", "inherit", "inherit", "pipe"];
  }
  const child = spawn(bin, args, {
    stdio,
    env,
    ...(uid != null ? { uid, gid: uid } : {}),
  });
  if (secretPayload !== null && child.stdio[3]) {
    child.stdio[3].on("error", () => { /* child exited early */ });
    child.stdio[3].end(secretPayload);
  }
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      try { child.kill(sig); } catch { /* already gone */ }
    });
  }
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

const rootUser = typeof process.getuid === "function" && process.getuid() === 0;
if (rootUser) {
  for (const d of [dir, homeDir, binDir, reposDir]) {
    try { chownSync(d, NODE_UID, NODE_UID); } catch (err) {
      console.warn("swarm-dashboard: could not chown " + d + ": " + err.message);
    }
  }
  spawnCmd(NODE_UID, isHubServer);
} else if (isHubServer && run.length === 2) {
  process.env.HOME = homeDir;
  if (!String(process.env.PATH || "").split(":").includes(binDir)) {
    process.env.PATH = binDir + (process.env.PATH ? ":" + process.env.PATH : "");
  }
  await import(new URL("../server/index.js", import.meta.url));
} else {
  spawnCmd(null, false);
}
