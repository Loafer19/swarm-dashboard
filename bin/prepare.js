#!/usr/bin/env node
// Builds the web app when a packed or git install has no web/dist yet.
// Docker and CI set SWARM_SKIP_PREPARE=1. A missing web/ tree is a no-op
// so `npm ci` in the deps image does not fail.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.SWARM_SKIP_PREPARE === "1") process.exit(0);

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const webDir = join(root, "web");
if (!existsSync(join(webDir, "package.json"))) process.exit(0);
if (existsSync(join(webDir, "dist", "index.html"))) process.exit(0);

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const env = { ...process.env, SWARM_SKIP_PREPARE: "1" };
const installed = existsSync(join(root, "node_modules", "vite")) || existsSync(join(webDir, "node_modules", "vite"));
if (!installed) {
  const ci = spawnSync(npm, ["ci", "--no-audit", "--no-fund"], { cwd: root, stdio: "inherit", env });
  if (ci.status) process.exit(ci.status ?? 1);
}
const build = spawnSync(npm, ["run", "build"], { cwd: root, stdio: "inherit", env });
process.exit(build.status ?? 1);
