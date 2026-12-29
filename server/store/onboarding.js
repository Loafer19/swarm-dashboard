// Onboarding: completion flag (meta) and the "Getting started" checklist,
// derived from real state on every request.
import { openDatabase } from "./db.js";
import { readJson } from "./data-dir.js";
import { listNodes } from "./workers.js";

const COMPLETED_KEY = "onboarding_completed_at";
const BACKUP_KEY = "backup_downloaded_at";

function metaGet(key) {
  const row = openDatabase().prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? String(row.value) : null;
}

function metaSet(key, value) {
  openDatabase().prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

function count(sql) {
  try { return Number(openDatabase().prepare(sql).get()?.n || 0); } catch { return 0; }
}

export function markBackupDownloaded() {
  try { metaSet(BACKUP_KEY, new Date().toISOString()); } catch { /* checklist is best effort */ }
}

export function completeOnboarding() {
  const existing = metaGet(COMPLETED_KEY);
  if (!existing) metaSet(COMPLETED_KEY, new Date().toISOString());
  return metaGet(COMPLETED_KEY);
}

export function onboardingStatus({ telegram = null } = {}) {
  const projects = count("SELECT COUNT(*) AS n FROM projects");
  const missions = count("SELECT COUNT(*) AS n FROM missions");
  const pipelineRuns = count("SELECT COUNT(*) AS n FROM pipeline_runs");
  const triggers = count("SELECT COUNT(*) AS n FROM triggers");
  let telegramConnected = false;
  try {
    const st = telegram && typeof telegram.status === "function" ? telegram.status() : null;
    telegramConnected = Boolean(st && st.configured && st.enabled !== false);
  } catch { telegramConnected = false; }
  let remoteNodes = 0;
  try { remoteNodes = listNodes().filter((n) => n && n.id !== "local" && !n.local && n.kind !== "local" && n.role !== "hub").length; } catch { remoteNodes = 0; }
  const backupAt = metaGet(BACKUP_KEY);
  const checklist = [
    { id: "repo", label: "Connect a repo", hint: "Create a project with its repository.", done: projects > 0, view: "projects" },
    { id: "run", label: "Run a first mission or playbook", hint: "Describe a goal, or run a playbook.", done: missions + pipelineRuns > 0, view: "missions" },
    { id: "telegram", label: "Connect Telegram", hint: "Approvals and alerts in chat.", done: telegramConnected, view: "telegram" },
    { id: "trigger", label: "Create a trigger", hint: "Schedule, webhook, or event chain.", done: triggers > 0, view: "triggers" },
    { id: "node", label: "Add a remote node", hint: "Optional: another machine over Tailscale.", done: remoteNodes > 0, optional: true, view: "nodes" },
    { id: "backup", label: "Download a backup", hint: "Settings → Backup.", done: Boolean(backupAt), view: "settings" },
  ];
  const required = checklist.filter((c) => !c.optional);
  const completedAt = metaGet(COMPLETED_KEY);
  return {
    completedAt,
    completed: Boolean(completedAt),
    checklist,
    doneCount: required.filter((c) => c.done).length,
    totalCount: required.length,
    allDone: required.every((c) => c.done),
    fresh: projects === 0 && missions === 0,
  };
}
