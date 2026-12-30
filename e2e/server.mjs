// Boots the dashboard for Playwright: temp data dir, seeded missions/projects,
// password auth, local adapter with no agents, Telegram disabled.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-e2e-"));
const port = Number(process.env.E2E_PORT || 4177);
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();

const missions = [1, 2, 3].map((i) => ({
  id: "msn_e2e_" + i,
  title: "E2E mission " + i,
  goal: "Seeded goal " + i,
  status: i === 3 ? "failed" : "done",
  adapterMode: "local",
  createdAt: ago(60 * i),
  startedAt: ago(60 * i),
  finishedAt: ago(60 * i - 5),
  summary: "Seeded summary " + i,
  lastSupervisorOutput: "## Report " + i,
  workers: [],
  decisions: [],
  childMissionIds: [],
}));
fs.writeFileSync(path.join(dir, "missions.json"), JSON.stringify(missions));
fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify([
  { id: "prj_e2e_alpha", name: "E2E Alpha", createdAt: ago(500) },
  { id: "prj_e2e_beta", name: "E2E Beta", createdAt: ago(400) },
]));

const child = spawn(process.execPath, [path.join(root, "server", "index.js")], {
  cwd: root,
  env: {
    ...process.env,
    SWARM_DATA_DIR: dir,
    PORT: String(port),
    HOST: "127.0.0.1",
    NODE_ENV: "test",
    DASHBOARD_PASSWORD: process.env.E2E_PASSWORD || "e2e-pass",
    SWARM_ADAPTER: "local",
    SWARM_FORCE_DEMO: "",
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_CHAT_ID: "",
    TELEGRAM_POLLING: "",
    SWARM_ALERTS_ENABLED: "0",
    PAPERCLIP_API_URL: "",
    PAPERCLIP_API_KEY: "",
  },
  stdio: "inherit",
});
const stop = () => { try { child.kill("SIGTERM"); } catch {} };
process.on("SIGTERM", () => { stop(); process.exit(0); });
process.on("SIGINT", () => { stop(); process.exit(0); });
child.on("exit", (code) => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(code ?? 0); });
