// Periodic retention for Swarm storage.
//
// Prunes growth-only data: the sync_events log, local CLI log files, bulky
// outputs of old finished runs, and old trigger runs. Missions, projects,
// playbooks and triggers themselves are never deleted; only large text inside
// old finished records is trimmed. Every window is env-configurable; 0 disables
// that particular rule.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, databaseFilePath } from "./db.js";
import { dataDir, readJson, writeJson } from "./data-dir.js";
import { pruneSyncEventsBefore, syncEventStats } from "./sync-log.js";

const DAY = 86400000;
const STATE_FILE = "retention-state.json";

function envNum(name, fallback, { min = 0, max = 3650 } = {}) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
}

export function retentionConfig() {
  return {
    enabled: process.env.SWARM_RETENTION_ENABLED !== "0",
    intervalMin: envNum("SWARM_RETENTION_INTERVAL_MIN", 60, { min: 1, max: 10080 }),
    syncDays: envNum("SWARM_RETENTION_SYNC_DAYS", 14),
    logDays: envNum("SWARM_RETENTION_LOG_DAYS", 14),
    outputDays: envNum("SWARM_RETENTION_OUTPUT_DAYS", 30),
    triggerRunDays: envNum("SWARM_RETENTION_TRIGGER_RUN_DAYS", 30),
    vacuumHours: envNum("SWARM_RETENTION_VACUUM_HOURS", 168, { max: 87600 }),
  };
}

function fileSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

function dirStats(dir) {
  let bytes = 0;
  let files = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { bytes, files }; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = dirStats(p);
      bytes += sub.bytes;
      files += sub.files;
    } else if (e.isFile()) {
      bytes += fileSize(p);
      files += 1;
    }
  }
  return { bytes, files };
}

export function diskStats(dir = dataDir()) {
  try {
    const s = fs.statfsSync(dir);
    const totalBytes = Number(s.blocks) * Number(s.bsize);
    const freeBytes = Number(s.bavail) * Number(s.bsize);
    return { totalBytes, freeBytes, freePct: totalBytes > 0 ? Math.round((freeBytes / totalBytes) * 1000) / 10 : null };
  } catch {
    return { totalBytes: null, freeBytes: null, freePct: null };
  }
}

function tableCount(db, table) {
  try { return Number(db.prepare("SELECT COUNT(*) AS n FROM " + table).get()?.n || 0); } catch { return null; }
}

export function loadRetentionState() {
  const raw = readJson(STATE_FILE, null);
  return raw && typeof raw === "object" ? raw : {};
}

export function storageStats() {
  const dir = dataDir();
  const db = openDatabase();
  const file = databaseFilePath();
  const logs = dirStats(path.join(dir, "local-logs"));
  const artifacts = dirStats(path.join(dir, "artifacts"));
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size || 0);
  const freelist = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count || 0);
  const state = loadRetentionState();
  return {
    dataDir: dir,
    database: {
      bytes: fileSize(file),
      walBytes: fileSize(file + "-wal"),
      shmBytes: fileSize(file + "-shm"),
      reclaimableBytes: pageSize * freelist,
    },
    logs: { bytes: logs.bytes, files: logs.files },
    artifacts: { bytes: artifacts.bytes, files: artifacts.files },
    disk: diskStats(dir),
    rows: {
      syncEvents: syncEventStats().count,
      triggerRuns: tableCount(db, "trigger_runs"),
      missions: tableCount(db, "missions"),
      pipelineRuns: tableCount(db, "pipeline_runs"),
      localRuns: tableCount(db, "runs"),
      memoryEvents: tableCount(db, "events"),
    },
    retention: retentionConfig(),
    lastPruneAt: state.lastPruneAt || null,
    lastVacuumAt: state.lastVacuumAt || null,
    lastResult: state.lastResult || null,
  };
}

function pruneTriggerRuns(days, now) {
  if (!(days > 0)) return 0;
  const cutoff = new Date(now - days * DAY).toISOString();
  const db = openDatabase();
  const res = db.prepare("DELETE FROM trigger_runs WHERE ts < ? AND status NOT IN ('waiting_approval', 'approving')").run(cutoff);
  return Number(res.changes || 0);
}

function pruneLogFiles(days, now, activeRunIds) {
  if (!(days > 0)) return { files: 0, bytes: 0 };
  const dir = path.join(dataDir(), "local-logs");
  let files = 0;
  let bytes = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return { files, bytes }; }
  const cutoff = now - days * DAY;
  for (const name of names) {
    if (!name.endsWith(".log")) continue;
    const id = name.slice(0, -4);
    if (activeRunIds && activeRunIds.has(id)) continue;
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs >= cutoff) continue;
      fs.unlinkSync(p);
      files += 1;
      bytes += st.size;
    } catch { /* ignore a file that vanished */ }
  }
  return { files, bytes };
}

const VACUUM_SCRIPT = fileURLToPath(new URL("./vacuum-child.js", import.meta.url));
let vacuumChild = null;

// VACUUM takes an exclusive lock. Run it in a child so the request path and
// the retention timer only do the incremental deletes above.
function maybeVacuum(cfg, state, now, force = false) {
  if (!(cfg.vacuumHours > 0) && !force) return null;
  const last = state.lastVacuumAt ? Date.parse(state.lastVacuumAt) : 0;
  if (!force && Number.isFinite(last) && now - last < cfg.vacuumHours * 3600000) return null;
  if (vacuumChild && vacuumChild.exitCode == null && vacuumChild.signalCode == null) {
    return { mode: "child", started: false, reason: "already_running" };
  }
  const file = databaseFilePath();
  const child = spawn(process.execPath, [VACUUM_SCRIPT], {
    env: { SWARM_VACUUM_DB: file },
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();
  vacuumChild = child;
  state.lastVacuumAt = new Date(now).toISOString();
  return { mode: "child", started: true };
}

// engines: { missions, playbooks, local }
export function runRetention({ missions = null, playbooks = null, local = null, now = Date.now(), vacuum = false } = {}) {
  const cfg = retentionConfig();
  const state = loadRetentionState();
  const result = { at: new Date(now).toISOString(), syncEvents: 0, logFiles: 0, logBytes: 0, triggerRuns: 0, missionOutputs: 0, playbookOutputs: 0, localOutputs: 0, vacuum: null };
  if (cfg.syncDays > 0) result.syncEvents = pruneSyncEventsBefore(new Date(now - cfg.syncDays * DAY).toISOString());
  result.triggerRuns = pruneTriggerRuns(cfg.triggerRunDays, now);
  let activeRunIds = null;
  try { activeRunIds = local && typeof local.activeRunIds === "function" ? local.activeRunIds() : null; } catch { activeRunIds = null; }
  const logs = pruneLogFiles(cfg.logDays, now, activeRunIds);
  result.logFiles = logs.files;
  result.logBytes = logs.bytes;
  if (cfg.outputDays > 0) {
    const cutoff = now - cfg.outputDays * DAY;
    try { if (missions?.pruneOldOutputs) result.missionOutputs = missions.pruneOldOutputs(cutoff); } catch (e) { result.missionError = String(e?.message || e); }
    try { if (playbooks?.pruneOldOutputs) result.playbookOutputs = playbooks.pruneOldOutputs(cutoff); } catch (e) { result.playbookError = String(e?.message || e); }
    try { if (local?.pruneOldOutputs) result.localOutputs = local.pruneOldOutputs(cutoff); } catch (e) { result.localError = String(e?.message || e); }
  }
  try { result.vacuum = maybeVacuum(cfg, state, now, vacuum); } catch (e) { result.vacuumError = String(e?.message || e); }
  state.lastPruneAt = result.at;
  state.lastResult = result;
  writeJson(STATE_FILE, state);
  return result;
}

export function startRetention(engines, { log = console } = {}) {
  const cfg = retentionConfig();
  if (!cfg.enabled) return null;
  const run = () => {
    try {
      const r = runRetention(engines);
      const touched = r.syncEvents + r.logFiles + r.triggerRuns + r.missionOutputs + r.playbookOutputs + r.localOutputs;
      if (touched || r.vacuum) log.log("retention: " + JSON.stringify(r));
    } catch (e) {
      log.warn("retention: " + (e?.message || e));
    }
  };
  const first = setTimeout(run, 60000);
  first.unref?.();
  const timer = setInterval(run, cfg.intervalMin * 60000);
  timer.unref?.();
  return timer;
}
