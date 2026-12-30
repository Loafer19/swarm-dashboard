// Host facts, CLI detection, and git repo discovery shared by the hub registry
// and the standalone swarm-worker daemon. Empty results are valid.
import { execFile } from "node:child_process";
import { buildAgentEnv } from "./agent-env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CLI_NAMES = ["grok", "claude", "codex"];

export function reposRoot() {
  const raw = String(process.env.SWARM_REPOS_DIR || "").trim();
  const picked = raw || path.join(os.homedir(), "repos");
  if (picked === "~") return os.homedir();
  if (picked.startsWith("~/")) return path.join(os.homedir(), picked.slice(2));
  return picked;
}

export function hostFacts() {
  const cpus = Math.max(1, (os.cpus() || []).length || 1);
  return {
    hostname: os.hostname(),
    os: os.type() + " " + os.release(),
    cpus,
    memGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
  };
}

let prevCpu = null;

function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function sampleCpuPercent() {
  let cpus = [];
  try { cpus = os.cpus() || []; } catch { cpus = []; }
  if (!cpus.length) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu && cpu.times ? cpu.times : {};
    for (const key of ["user", "nice", "sys", "idle", "irq"]) {
      const part = times[key];
      if (Number.isFinite(part) && part > 0) total += part;
    }
    if (Number.isFinite(times.idle) && times.idle > 0) idle += times.idle;
  }
  if (total <= 0) return null;
  if (!prevCpu || total < prevCpu.total) {
    prevCpu = { idle, total };
    let load1 = null;
    try { load1 = os.loadavg()[0]; } catch { load1 = null; }
    if (!Number.isFinite(load1)) return null;
    return clampPercent((load1 / cpus.length) * 100);
  }
  const idleDelta = idle - prevCpu.idle;
  const totalDelta = total - prevCpu.total;
  prevCpu = { idle, total };
  if (totalDelta <= 0) return null;
  return clampPercent((1 - idleDelta / totalDelta) * 100);
}

function roundGb(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return Math.round((bytes / (1024 ** 3)) * 10) / 10;
}

// Live host metrics for heartbeats and the built-in local node.
// cpuPercent, loadAvg, memUsedGb, or memTotalGb is null when it cannot be read.
export function hostMetrics() {
  let loadAvg = null;
  try {
    const load = os.loadavg();
    if (Array.isArray(load) && load.length >= 3 && load.slice(0, 3).every((n) => Number.isFinite(n) && n >= 0)) {
      loadAvg = load.slice(0, 3).map((n) => Math.round(n * 100) / 100);
    }
  } catch {
    loadAvg = null;
  }
  let memTotalGb = null;
  let memUsedGb = null;
  try {
    const total = os.totalmem();
    const free = os.freemem();
    memTotalGb = roundGb(total);
    memUsedGb = memTotalGb == null || !Number.isFinite(free) ? null : roundGb(Math.max(0, total - free));
  } catch {
    memTotalGb = null;
    memUsedGb = null;
  }
  let cpuPercent = null;
  try { cpuPercent = sampleCpuPercent(); } catch { cpuPercent = null; }
  return { cpuPercent, loadAvg, memUsedGb, memTotalGb };
}

function candidateBins(name) {
  const home = process.env.HOME || os.homedir();
  return [
    process.env.GROK_HOME ? path.join(process.env.GROK_HOME, "bin", name) : null,
    path.join(home, ".local", "bin", name),
    path.join(home, ".local", "share", "mise", "shims", name),
    path.join(home, ".grok", "bin", name),
    path.join(home, ".claude", "local", name),
    path.join(home, ".claude", "bin", name),
    path.join(home, ".codex", "bin", name),
  ].filter(Boolean);
}

function execFileAsync(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 2500, maxBuffer: 512 * 1024, env: buildAgentEnv({ baseEnv: process.env }), ...opts }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(String(stderr || err.message || file + " failed").trim().slice(0, 300));
        reject(e);
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

async function detectOne(name) {
  let binPath = null;
  try {
    const found = await execFileAsync("which", [name], { timeout: 2000 });
    binPath = found.stdout.split("\n").map((line) => line.trim()).find(Boolean) || null;
  } catch {
    binPath = null;
  }
  if (!binPath) {
    for (const candidate of candidateBins(name)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        binPath = candidate;
        break;
      } catch { /* next candidate */ }
    }
  }
  if (!binPath) return { id: name, available: false, path: null, version: null, outputFormat: null };
  let version = null;
  try {
    const reported = await execFileAsync(binPath, ["--version"], { timeout: 2500 });
    version = (reported.stdout || reported.stderr).trim().split("\n")[0].slice(0, 160) || null;
  } catch {
    version = null;
  }
  let outputFormat = null;
  if (name === "grok") {
    outputFormat = "stream-json";
    try {
      const help = await execFileAsync(binPath, ["--help"], { timeout: 2500 });
      const text = help.stdout + "\n" + help.stderr;
      if (!/stream-json/.test(text) && /plain/.test(text)) outputFormat = "plain";
    } catch { /* keep stream-json */ }
  }
  return { id: name, available: true, path: binPath, version, outputFormat };
}

export async function detectClis() {
  try {
    return await Promise.all(CLI_NAMES.map((name) => detectOne(name)));
  } catch {
    return [];
  }
}

function gitText(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile("git", args, {
      cwd,
      timeout: 4000,
      maxBuffer: 256 * 1024,
      env: { ...buildAgentEnv({ baseEnv: process.env }), GIT_TERMINAL_PROMPT: "0" },
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || "git failed").trim().slice(0, 200)));
      else resolve(String(stdout || ""));
    });
  });
}

async function inspectRepo(repoPath) {
  try {
    if (!fs.existsSync(path.join(repoPath, ".git"))) {
      const inside = await gitText(repoPath, ["rev-parse", "--is-inside-work-tree"]);
      if (inside.trim() !== "true") return null;
    }
    const branch = await gitText(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
    const currentBranch = branch.trim() && branch.trim() !== "HEAD" ? branch.trim().slice(0, 120) : null;
    return {
      name: path.basename(repoPath).slice(0, 120),
      path: repoPath,
      currentBranch,
    };
  } catch {
    return null;
  }
}

export async function discoverRepos() {
  try {
    const root = reposRoot();
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
    const candidates = [];
    if (fs.existsSync(path.join(root, ".git"))) candidates.push(root);
    else {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        candidates.push(path.join(root, entry.name));
      }
    }
    const inspected = await Promise.all(candidates.slice(0, 40).map((repoPath) => inspectRepo(repoPath)));
    return inspected.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}
