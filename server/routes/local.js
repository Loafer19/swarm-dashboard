// Local CLI agents, host CLI detection, git repo discovery, and per-run worktree diffs.
// Mounted behind the same /api auth gate as the other control routes.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { adapterMeta, configuredMode, getActiveAdapter, getRegistry, setAdapterMode } from "../adapters/registry.js";
import { FORCE_DEMO } from "../config.js";
import { commandExecAllowed } from "../security/control-plane.js";
import { authed } from "./auth.js";
import { buildAgentEnv } from "../store/agent-env.js";

function local() {
  return getRegistry().local;
}

function assertCustomCommand(req, body) {
  const cli = String(body?.cli || "");
  const custom = String(body?.customCommand || "");
  if (cli !== "custom" && !custom.trim()) return;
  if (!commandExecAllowed()) {
    const err = new Error("command execution is disabled");
    err.status = 403;
    throw err;
  }
  if (!authed(req)) {
    const err = new Error("auth_required");
    err.status = 401;
    throw err;
  }
}

const DEFAULT_REPOS_DIR = process.env.SWARM_REPOS_DIR || "/data/repos";

function gitSafe(cwd, args, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 256 * 1024, env: { ...buildAgentEnv({ baseEnv: process.env }), GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

async function inspectGitRepo(repoPath) {
  try {
    const inside = await gitSafe(repoPath, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.stdout.trim() !== "true") return null;
    const [headRes, brRes] = await Promise.all([
      gitSafe(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ({ stdout: "HEAD" })),
      gitSafe(repoPath, ["branch", "-a", "--format=%(refname:short)"]).catch(() => ({ stdout: "" })),
    ]);
    const currentBranch = headRes.stdout.trim() || "main";
    const seen = new Set();
    const branches = [];
    const addBranch = (b) => {
      const clean = String(b || "").trim().replace(/^origin\//, "");
      if (!clean || clean === "HEAD" || clean === "origin" || seen.has(clean)) return;
      seen.add(clean);
      branches.push(clean);
    };
    if (currentBranch && currentBranch !== "HEAD") addBranch(currentBranch);
    for (const line of brRes.stdout.split(/\r?\n/)) addBranch(line);
    // Prioritize currentBranch, main, master
    const priority = (b) => (b === currentBranch ? 0 : b === "main" ? 1 : b === "master" ? 2 : 3);
    branches.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
    return {
      name: path.basename(repoPath),
      path: repoPath,
      currentBranch,
      branches: branches.slice(0, 60),
    };
  } catch {
    return null;
  }
}

const DEMO_REPOS = [
  {
    name: "swarm-dashboard",
    path: "/data/repos/swarm-dashboard",
    currentBranch: "main",
    branches: ["main", "feat/watchdog-resume", "fix/token-budget"],
  },
  {
    name: "platform",
    path: "/data/repos/platform",
    currentBranch: "feat/multimodal",
    branches: ["feat/multimodal", "main", "develop", "feat/axapta-vehicles"],
  },
  {
    name: "api-gateway",
    path: "/data/repos/api-gateway",
    currentBranch: "main",
    branches: ["main", "release/2.4", "chore/otel-traces"],
  },
];

async function discoverRepos() {
  const candidates = new Set();
  const root = DEFAULT_REPOS_DIR;
  try {
    if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
      // Check if root itself is a git repo
      if (fs.existsSync(path.join(root, ".git"))) {
        candidates.add(root);
      } else {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          candidates.add(path.join(root, entry.name));
        }
      }
    }
  } catch {}

  // Also include any unique workDirs from configured local agents
  try {
    for (const a of local().listAgents()) {
      if (a.workDir && fs.existsSync(a.workDir)) candidates.add(a.workDir);
    }
  } catch {}

  const list = [...candidates].slice(0, 40);
  const inspected = (await Promise.all(list.map((p) => inspectGitRepo(p)))).filter(Boolean);
  inspected.sort((a, b) => a.name.localeCompare(b.name));

  if (!inspected.length) {
    let mode = "demo";
    try { mode = getActiveAdapter().id; } catch {}
    if (mode === "demo" || FORCE_DEMO) {
      return { repos: DEMO_REPOS, reposDir: root, demo: true };
    }
  }
  return { repos: inspected, reposDir: root, demo: false };
}

export function mountLocal(app) {
  app.get("/api/repos", async (_req, res) => {
    try {
      res.json(await discoverRepos());
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message || "repo discovery failed" });
    }
  });

  app.get("/api/local/repos", async (_req, res) => {
    try {
      res.json(await discoverRepos());
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message || "repo discovery failed" });
    }
  });

  app.get("/api/local/status", async (_req, res) => {
    try {
      const detected = await local().detectClis();
      res.json({
        adapter: adapterMeta(),
        configured: configuredMode(),
        detected,
        agentCount: local().listAgents().length,
        forceDemo: FORCE_DEMO,
      });
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message || "status failed" });
    }
  });

  app.put("/api/local/adapter", (req, res) => {
    try {
      const out = setAdapterMode(req.body?.mode || req.body?.id);
      res.json({ ok: true, ...out, adapter: adapterMeta() });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.get("/api/local/agents", (_req, res) => {
    try { res.json({ agents: local().listAgents() }); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });

  app.post("/api/local/agents", (req, res) => {
    try {
      assertCustomCommand(req, req.body || {});
      const agent = local().createAgent(req.body || {});
      res.status(201).json({ ok: true, agent });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.patch("/api/local/agents/:id", (req, res) => {
    try {
      assertCustomCommand(req, req.body || {});
      const agent = local().updateAgent(req.params.id, req.body || {});
      res.json({ ok: true, agent });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.delete("/api/local/agents/:id", async (req, res) => {
    try {
      const out = await local().deleteAgent(req.params.id);
      res.json({ ok: true, ...out });
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.get("/api/local/runs/:runId", async (req, res) => {
    try {
      res.json(await local().getRunDetail(req.params.runId));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  });

  app.get("/api/local/runs/:runId/diff", async (req, res) => {
    try {
      res.json(await local().getRunDiff(req.params.runId));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  });
}
