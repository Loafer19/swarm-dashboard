#!/usr/bin/env node
// Starts as root so a named volume at SWARM_DATA_DIR is writable, then
// drops to the image's node user (uid 1000) before the server.
import { spawn } from "node:child_process";
import { chownSync, mkdirSync } from "node:fs";

const dir = process.env.SWARM_DATA_DIR || "/data";
try { mkdirSync(dir, { recursive: true }); } catch { /* created later if possible */ }

const cmd = process.argv.slice(2);
const run = cmd.length ? cmd : ["node", "server/index.js"];
const NODE_UID = 1000;

function spawnCmd(uid) {
  const nodeBin = run[0] === "node";
  const bin = nodeBin ? process.execPath : run[0];
  const args = run.slice(1);
  const child = spawn(bin, args, {
    stdio: "inherit",
    env: process.env,
    ...(uid != null ? { uid, gid: uid } : {}),
  });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

const rootUser = typeof process.getuid === "function" && process.getuid() === 0;
if (rootUser) {
  try { chownSync(dir, NODE_UID, NODE_UID); } catch (err) {
    console.warn("swarm-dashboard: could not chown " + dir + ": " + err.message);
  }
  spawnCmd(NODE_UID);
} else if (run.length === 2 && run[0] === "node" && run[1].endsWith("server/index.js")) {
  await import(new URL("../server/index.js", import.meta.url));
} else {
  spawnCmd(null);
}
