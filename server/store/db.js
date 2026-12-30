// SQLite persistence for Swarm. One database file in SWARM_DATA_DIR, WAL mode,
// and a transaction around every multi-row write. JSON files are imported once
// and then left untouched so the previous release can still roll back.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { dataDir, setJsonBackend } from "./data-dir.js";

const require = createRequire(import.meta.url);

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch (err) {
  const e = new Error("swarm-dashboard: node:sqlite is required (Node.js 22+)");
  e.code = "ERR_SQLITE_UNAVAILABLE";
  e.cause = err;
  throw e;
}

export const DB_FILE = "swarm.sqlite";
export const IMPORT_MARKER = "import_complete";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  archived INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  mission_id TEXT,
  source TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workers (
  worker_key TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  mission_id TEXT,
  kind TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  mission_id TEXT,
  rel_path TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS playbooks (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pipeline_runs (
  id TEXT PRIMARY KEY,
  playbook_id TEXT,
  status TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_scopes (
  id TEXT PRIMARY KEY,
  scope_type TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_items (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  key TEXT,
  status TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  ts TEXT,
  event TEXT,
  scope_id TEXT,
  entry_id TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS trigger_runs (
  id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missions_archived ON missions(archived, position);
CREATE INDEX IF NOT EXISTS idx_memory_items_scope ON memory_items(scope_id, position);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_workers_kind ON workers(kind, mission_id);
CREATE INDEX IF NOT EXISTS idx_runs_source ON runs(source, position);
CREATE INDEX IF NOT EXISTS idx_trigger_runs_trigger ON trigger_runs(trigger_id, ts DESC);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  pw_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
`;

let database = null;
let ready = false;
let txDepth = 0;

function jsonText(value, label) {
  let body;
  try {
    body = JSON.stringify(value);
  } catch (err) {
    const e = new TypeError("swarm-dashboard: refusing to write a non-JSON value to " + label + ": " + (err && err.message ? err.message : err));
    e.code = "ECORRUPT";
    e.cause = err;
    throw e;
  }
  if (typeof body !== "string") {
    const e = new TypeError("swarm-dashboard: refusing to write a non-JSON value to " + label);
    e.code = "ECORRUPT";
    throw e;
  }
  return body;
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (err) {
    const e = new Error("swarm-dashboard: corrupt JSON in " + label + ": " + (err && err.message ? err.message : err));
    e.code = "ECORRUPT";
    e.cause = err;
    throw e;
  }
}

function importFileError(abs, err) {
  const parse = err instanceof SyntaxError || (err && err.name === "SyntaxError");
  const jsonl = String(abs).endsWith(".jsonl");
  const kind = jsonl
    ? (parse ? "corrupt JSONL" : "unreadable JSONL")
    : (parse ? "corrupt JSON" : "unreadable JSON");
  const e = new Error("swarm-dashboard: refusing to overwrite " + kind + " at " + abs + ": " + (err && err.message ? err.message : err));
  e.code = parse ? "ECORRUPT" : ((err && err.code) || "ECORRUPT");
  e.cause = err;
  return e;
}

function withTx(db, fn) {
  if (txDepth > 0) return fn();
  db.exec("BEGIN IMMEDIATE");
  txDepth += 1;
  try {
    const result = fn();
    txDepth -= 1;
    db.exec("COMMIT");
    return result;
  } catch (err) {
    txDepth -= 1;
    try { db.exec("ROLLBACK"); } catch { /* the original error is the one that matters */ }
    throw err;
  }
}

// Runs a synchronous snapshot read (and any lazy writes it needs) atomically.
export function databaseTransaction(fn) {
  return withTx(openDatabase(), fn);
}

function metaGet(db, key) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : null;
}

function metaSet(db, key, value) {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

function metaDelete(db, key) {
  db.prepare("DELETE FROM meta WHERE key = ?").run(key);
}

function presentKey(name) { return "present:" + name; }
function shapeKey(name) { return "shape:" + name; }
function envelopeKey(name) { return "envelope:" + name; }
function docKey(name) { return "doc:" + name; }

function isPresent(db, name) {
  return metaGet(db, presentKey(name)) === "1";
}

function markPresent(db, name, shape) {
  metaSet(db, presentKey(name), "1");
  metaSet(db, shapeKey(name), shape);
  if (shape !== "generic") metaDelete(db, docKey(name));
}

function readEnvelope(db, name) {
  const raw = metaGet(db, envelopeKey(name));
  if (!raw) return {};
  const parsed = parseJson(raw, name);
  return parsed && typeof parsed === "object" ? parsed : {};
}

function writeGeneric(db, name, value) {
  metaSet(db, docKey(name), jsonText(value, name));
  metaDelete(db, envelopeKey(name));
  markPresent(db, name, "generic");
}

function readGeneric(db, name, fallback) {
  if (!isPresent(db, name)) return fallback;
  const raw = metaGet(db, docKey(name));
  if (raw == null) return fallback;
  return parseJson(raw, name);
}

function selectData(db, sql, params = []) {
  return db.prepare(sql).all(...params).map((row) => parseJson(row.data, sql));
}

function artifactRel(item) {
  if (!item || typeof item !== "object") return null;
  if (item.relPath) return String(item.relPath).replace(/\\/g, "/");
  if (item.missionId && item.storedAs) return "artifacts/" + item.missionId + "/" + item.storedAs;
  return null;
}

function replaceMissionWorkers(db, mission, position) {
  const missionId = String(mission.id);
  db.prepare("DELETE FROM workers WHERE kind = 'mission' AND mission_id = ?").run(missionId);
  const workers = Array.isArray(mission.workers) ? mission.workers : [];
  const ins = db.prepare("INSERT INTO workers (worker_key, id, mission_id, kind, position, data) VALUES (?, ?, ?, 'mission', ?, ?)");
  workers.forEach((worker, index) => {
    if (!worker || typeof worker !== "object") return;
    const id = worker.id != null && String(worker.id) ? String(worker.id) : (missionId + ":" + index);
    ins.run("mission:" + missionId + ":" + id, id, missionId, position * 1000 + index, jsonText(worker, "workers"));
  });
}

function upsertMission(db, item, position, forceArchived) {
  if (!item || item.id == null || !String(item.id)) return;
  const id = String(item.id);
  const archived = forceArchived != null ? (forceArchived ? 1 : 0) : (item.archived === true ? 1 : 0);
  const stored = { ...item, id, archived: archived === 1 };
  if (archived === 1) stored.archivedAt = item.archivedAt || stored.archivedAt || null;
  db.prepare(`INSERT INTO missions (id, archived, status, position, updated_at, data)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      archived = excluded.archived,
      status = excluded.status,
      position = excluded.position,
      updated_at = excluded.updated_at,
      data = excluded.data`).run(
    id,
    archived,
    stored.status != null ? String(stored.status) : null,
    position,
    stored.updatedAt || stored.finishedAt || stored.createdAt || null,
    jsonText(stored, "missions.json"),
  );
  replaceMissionWorkers(db, stored, position);
}

function replaceMissionGroup(db, list, archived) {
  const flag = archived ? 1 : 0;
  const existing = db.prepare("SELECT id FROM missions WHERE archived = ?").all(flag);
  const del = db.prepare("DELETE FROM workers WHERE kind = 'mission' AND mission_id = ?");
  for (const row of existing) del.run(row.id);
  db.prepare("DELETE FROM missions WHERE archived = ?").run(flag);
  const items = Array.isArray(list) ? list : [];
  items.forEach((item, index) => upsertMission(db, item, index, flag));
}

function writeMissionsDoc(db, value) {
  if (!Array.isArray(value)) {
    writeGeneric(db, "missions.json", value);
    return;
  }
  replaceMissionGroup(db, value.map((item) => ({ ...item, archived: false })), 0);
  markPresent(db, "missions.json", "rows");
}

function readMissionsDoc(db, fallback) {
  if (metaGet(db, shapeKey("missions.json")) === "generic") return readGeneric(db, "missions.json", fallback);
  if (!isPresent(db, "missions.json")) return fallback;
  return selectData(db, "SELECT data FROM missions WHERE archived = 0 ORDER BY position ASC, id ASC");
}

export function readMissionArchive() {
  const db = openDatabase();
  return selectData(db, "SELECT data FROM missions WHERE archived = 1 ORDER BY position ASC, id ASC");
}

export function writeMissionArchive(list) {
  const db = openDatabase();
  const items = (Array.isArray(list) ? list : []).map((item) => ({
    ...item,
    archived: true,
    archivedAt: item && item.archivedAt ? item.archivedAt : new Date().toISOString(),
  }));
  withTx(db, () => replaceMissionGroup(db, items, 1));
}

function writeProjects(db, value) {
  if (!Array.isArray(value)) {
    writeGeneric(db, "projects.json", value);
    return;
  }
  db.prepare("DELETE FROM projects").run();
  const ins = db.prepare("INSERT INTO projects (id, position, updated_at, data) VALUES (?, ?, ?, ?)");
  value.forEach((item, index) => {
    if (!item || item.id == null || !String(item.id)) return;
    ins.run(String(item.id), index, item.updatedAt || item.createdAt || null, jsonText(item, "projects.json"));
  });
  markPresent(db, "projects.json", "rows");
}

function readProjects(db, fallback) {
  if (metaGet(db, shapeKey("projects.json")) === "generic") return readGeneric(db, "projects.json", fallback);
  if (!isPresent(db, "projects.json")) return fallback;
  return selectData(db, "SELECT data FROM projects ORDER BY position ASC, id ASC");
}

function writePlaybooks(db, value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.playbooks)) {
    writeGeneric(db, "playbooks.json", value);
    return;
  }
  db.prepare("DELETE FROM playbooks").run();
  const ins = db.prepare("INSERT INTO playbooks (id, position, data) VALUES (?, ?, ?)");
  value.playbooks.forEach((item, index) => {
    if (!item || item.id == null || !String(item.id)) return;
    ins.run(String(item.id), index, jsonText(item, "playbooks.json"));
  });
  const envelope = {};
  if (value.version != null) envelope.version = value.version;
  metaSet(db, envelopeKey("playbooks.json"), jsonText(envelope, "playbooks.json"));
  markPresent(db, "playbooks.json", "rows");
}

function readPlaybooks(db, fallback) {
  if (metaGet(db, shapeKey("playbooks.json")) === "generic") return readGeneric(db, "playbooks.json", fallback);
  if (!isPresent(db, "playbooks.json")) return fallback;
  const envelope = readEnvelope(db, "playbooks.json");
  const out = {
    version: envelope.version != null ? envelope.version : 1,
    playbooks: selectData(db, "SELECT data FROM playbooks ORDER BY position ASC, id ASC"),
  };
  return out;
}

function writePipelineRuns(db, value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.runs)) {
    writeGeneric(db, "playbook-runs.json", value);
    return;
  }
  db.prepare("DELETE FROM pipeline_runs").run();
  const ins = db.prepare("INSERT INTO pipeline_runs (id, playbook_id, status, position, data) VALUES (?, ?, ?, ?, ?)");
  value.runs.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const id = item.id != null && String(item.id) ? String(item.id) : ("pipeline-" + index);
    ins.run(id, item.playbookId != null ? String(item.playbookId) : null, item.status != null ? String(item.status) : null, index, jsonText(item, "playbook-runs.json"));
  });
  metaSet(db, envelopeKey("playbook-runs.json"), jsonText({ version: value.version != null ? value.version : 1 }, "playbook-runs.json"));
  markPresent(db, "playbook-runs.json", "rows");
}

function readPipelineRuns(db, fallback) {
  if (metaGet(db, shapeKey("playbook-runs.json")) === "generic") return readGeneric(db, "playbook-runs.json", fallback);
  if (!isPresent(db, "playbook-runs.json")) return fallback;
  const envelope = readEnvelope(db, "playbook-runs.json");
  return {
    version: envelope.version != null ? envelope.version : 1,
    runs: selectData(db, "SELECT data FROM pipeline_runs ORDER BY position ASC, id ASC"),
  };
}

function writeArtifacts(db, value) {
  const list = value && typeof value === "object" && Array.isArray(value.artifacts) ? value.artifacts : null;
  if (!list) {
    writeGeneric(db, "artifacts/index.json", value);
    return;
  }
  db.prepare("DELETE FROM artifacts").run();
  const ins = db.prepare("INSERT INTO artifacts (id, mission_id, rel_path, position, data) VALUES (?, ?, ?, ?, ?)");
  list.forEach((item, index) => {
    if (!item || item.id == null || !String(item.id)) return;
    const rel = artifactRel(item);
    const stored = { ...item };
    if (rel) stored.relPath = rel;
    ins.run(String(item.id), item.missionId != null ? String(item.missionId) : null, rel, index, jsonText(stored, "artifacts/index.json"));
  });
  markPresent(db, "artifacts/index.json", "rows");
}

function readArtifacts(db, fallback) {
  if (metaGet(db, shapeKey("artifacts/index.json")) === "generic") return readGeneric(db, "artifacts/index.json", fallback);
  if (!isPresent(db, "artifacts/index.json")) return fallback;
  const artifacts = selectData(db, "SELECT data FROM artifacts ORDER BY position ASC, id ASC").map((item) => {
    if (!item || typeof item !== "object") return item;
    const copy = { ...item };
    delete copy.relPath;
    return copy;
  });
  return { artifacts };
}

function writeMemoryScopes(db, value) {
  const asArray = Array.isArray(value);
  const scopes = asArray ? value : (value && Array.isArray(value.scopes) ? value.scopes : null);
  if (!scopes) {
    writeGeneric(db, "memory-scopes.json", value);
    return;
  }
  db.prepare("DELETE FROM memory_items").run();
  db.prepare("DELETE FROM memory_scopes").run();
  const insScope = db.prepare("INSERT INTO memory_scopes (id, scope_type, position, data) VALUES (?, ?, ?, ?)");
  const insItem = db.prepare("INSERT INTO memory_items (id, scope_id, key, status, position, data) VALUES (?, ?, ?, ?, ?, ?)");
  scopes.forEach((scope, index) => {
    if (!scope || typeof scope !== "object") return;
    const id = scope.id != null && String(scope.id) ? String(scope.id) : ("scope-" + index);
    const items = Array.isArray(scope.items) ? scope.items : [];
    const rest = { ...scope, id };
    delete rest.items;
    insScope.run(id, scope.scopeType != null ? String(scope.scopeType) : null, index, jsonText(rest, "memory-scopes.json"));
    items.forEach((item, itemIndex) => {
      if (!item || typeof item !== "object") return;
      const itemId = item.id != null && String(item.id) ? String(item.id) : (id + ":" + itemIndex);
      insItem.run(itemId, id, item.key != null ? String(item.key) : null, item.status != null ? String(item.status) : "active", itemIndex, jsonText({ ...item, id: itemId }, "memory-scopes.json"));
    });
  });
  const envelope = asArray
    ? { version: 1, missionSeq: 0, shape: "array" }
    : { version: value.version != null ? value.version : 1, missionSeq: Number(value.missionSeq || 0) || 0, shape: "object" };
  metaSet(db, envelopeKey("memory-scopes.json"), jsonText(envelope, "memory-scopes.json"));
  markPresent(db, "memory-scopes.json", "rows");
}

function readMemoryScopes(db, fallback) {
  if (metaGet(db, shapeKey("memory-scopes.json")) === "generic") return readGeneric(db, "memory-scopes.json", fallback);
  if (!isPresent(db, "memory-scopes.json")) return fallback;
  const envelope = readEnvelope(db, "memory-scopes.json");
  const scopes = selectData(db, "SELECT data FROM memory_scopes ORDER BY position ASC, id ASC").map((scope) => {
    const items = selectData(db, "SELECT data FROM memory_items WHERE scope_id = ? ORDER BY position ASC, id ASC", [String(scope.id)]);
    return { ...scope, items };
  });
  if (envelope.shape === "array") return scopes;
  return {
    version: envelope.version != null ? envelope.version : 1,
    missionSeq: Number(envelope.missionSeq || 0) || 0,
    scopes,
  };
}

function writeLocalState(db, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    writeGeneric(db, "local-state.json", value);
    return;
  }
  const runs = Array.isArray(value.runs) ? value.runs : [];
  const rest = { ...value, runs: [] };
  db.prepare("DELETE FROM runs WHERE source = 'local'").run();
  const ins = db.prepare("INSERT INTO runs (id, mission_id, source, position, data) VALUES (?, ?, 'local', ?, ?)");
  const seen = new Set();
  runs.forEach((run, index) => {
    const id = run && run.id != null && String(run.id) ? String(run.id) : ("local-" + index);
    if (seen.has(id)) return;
    seen.add(id);
    const missionId = run && (run.missionId || run.issueId) != null ? String(run.missionId || run.issueId) : null;
    ins.run(id, missionId, index, jsonText(run, "local-state.json"));
  });
  metaSet(db, envelopeKey("local-state.json"), jsonText(rest, "local-state.json"));
  markPresent(db, "local-state.json", "runs");
}

function readLocalState(db, fallback) {
  if (metaGet(db, shapeKey("local-state.json")) === "generic") return readGeneric(db, "local-state.json", fallback);
  if (!isPresent(db, "local-state.json")) return fallback;
  const rest = readEnvelope(db, "local-state.json");
  const runs = selectData(db, "SELECT data FROM runs WHERE source = 'local' ORDER BY position ASC, id ASC");
  return { ...rest, runs };
}

function writeLocalAgents(db, value) {
  const asArray = Array.isArray(value);
  const agents = asArray ? value : (value && typeof value === "object" && Array.isArray(value.agents) ? value.agents : null);
  if (!agents) {
    writeGeneric(db, "local-agents.json", value);
    return;
  }
  db.prepare("DELETE FROM workers WHERE kind = 'agent'").run();
  const ins = db.prepare("INSERT INTO workers (worker_key, id, mission_id, kind, position, data) VALUES (?, ?, NULL, 'agent', ?, ?)");
  agents.forEach((agent, index) => {
    if (!agent || typeof agent !== "object") return;
    const id = agent.id != null && String(agent.id) ? String(agent.id) : ("agent-" + index);
    ins.run("agent:" + id, id, index, jsonText(agent, "local-agents.json"));
  });
  const envelope = asArray
    ? { shape: "array" }
    : { shape: "object", version: value.version != null ? value.version : 1 };
  metaSet(db, envelopeKey("local-agents.json"), jsonText(envelope, "local-agents.json"));
  markPresent(db, "local-agents.json", "rows");
}

function readLocalAgents(db, fallback) {
  if (metaGet(db, shapeKey("local-agents.json")) === "generic") return readGeneric(db, "local-agents.json", fallback);
  if (!isPresent(db, "local-agents.json")) return fallback;
  const envelope = readEnvelope(db, "local-agents.json");
  const agents = selectData(db, "SELECT data FROM workers WHERE kind = 'agent' ORDER BY position ASC, id ASC");
  if (envelope.shape === "array") return agents;
  return { version: envelope.version != null ? envelope.version : 1, agents };
}

function drainIdsOf(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.ids)) return value.ids;
  return null;
}

function writeDrains(db, value) {
  const ids = drainIdsOf(value);
  if (!ids) {
    writeGeneric(db, "worker-drains.json", value);
    return;
  }
  db.prepare("DELETE FROM workers WHERE kind = 'drain'").run();
  const ins = db.prepare("INSERT INTO workers (worker_key, id, mission_id, kind, position, data) VALUES (?, ?, NULL, 'drain', ?, ?)");
  const seen = new Set();
  ids.forEach((id, index) => {
    const clean = String(id || "");
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    ins.run("drain:" + clean, clean, index, jsonText({ id: clean }, "worker-drains.json"));
  });
  const envelope = Array.isArray(value) ? { shape: "array" } : { shape: "object" };
  metaSet(db, envelopeKey("worker-drains.json"), jsonText(envelope, "worker-drains.json"));
  markPresent(db, "worker-drains.json", "rows");
}

function readDrains(db, fallback) {
  if (metaGet(db, shapeKey("worker-drains.json")) === "generic") return readGeneric(db, "worker-drains.json", fallback);
  if (!isPresent(db, "worker-drains.json")) return fallback;
  const envelope = readEnvelope(db, "worker-drains.json");
  const ids = db.prepare("SELECT id FROM workers WHERE kind = 'drain' ORDER BY position ASC, id ASC").all().map((row) => row.id);
  if (envelope.shape === "object") return { ids };
  return ids;
}

function importMissions(db, value) {
  if (!Array.isArray(value)) {
    writeGeneric(db, "missions.json", value);
    return;
  }
  value.forEach((item, index) => upsertMission(db, item, index, item && item.archived === true ? 1 : 0));
  markPresent(db, "missions.json", "rows");
}

function importArchive(db, rows) {
  const byId = new Map();
  for (const item of rows) {
    if (item && item.id != null && String(item.id)) byId.set(String(item.id), { ...item, archived: true });
  }
  const list = [...byId.values()].sort((a, b) =>
    String(b.archivedAt || b.finishedAt || b.createdAt || "").localeCompare(String(a.archivedAt || a.finishedAt || a.createdAt || ""))
  );
  list.forEach((item, index) => upsertMission(db, item, index, 1));
}

function importEvents(db, rows) {
  const ins = db.prepare("INSERT INTO events (id, ts, event, scope_id, entry_id, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, event = excluded.event, scope_id = excluded.scope_id, entry_id = excluded.entry_id, data = excluded.data");
  rows.forEach((row, index) => {
    if (!row || typeof row !== "object") return;
    const id = row.id != null && String(row.id) ? String(row.id) : ("mev_import_" + index);
    const stored = { ...row, id };
    ins.run(
      id,
      stored.ts != null ? String(stored.ts) : null,
      stored.event != null ? String(stored.event) : null,
      stored.scopeId != null ? String(stored.scopeId) : null,
      stored.entryId != null ? String(stored.entryId) : null,
      jsonText(stored, "memory-events.jsonl"),
    );
  });
}

const STRUCTURED = {
  "missions.json": { read: readMissionsDoc, write: writeMissionsDoc },
  "projects.json": { read: readProjects, write: writeProjects },
  "playbooks.json": { read: readPlaybooks, write: writePlaybooks },
  "playbook-runs.json": { read: readPipelineRuns, write: writePipelineRuns },
  "artifacts/index.json": { read: readArtifacts, write: writeArtifacts },
  "memory-scopes.json": { read: readMemoryScopes, write: writeMemoryScopes },
  "local-state.json": { read: readLocalState, write: writeLocalState },
  "local-agents.json": { read: readLocalAgents, write: writeLocalAgents },
  "worker-drains.json": { read: readDrains, write: writeDrains },
};

function readName(db, name, fallback) {
  const handler = STRUCTURED[name];
  if (handler) return handler.read(db, fallback);
  return readGeneric(db, name, fallback);
}

function writeName(db, name, value) {
  const handler = STRUCTURED[name];
  withTx(db, () => {
    if (handler) handler.write(db, value);
    else writeGeneric(db, name, value);
  });
}

// Only these files are Swarm state. Everything else under SWARM_DATA_DIR is a
// payload or a cache (artifact bodies under artifacts/, local-logs/,
// supervisor-scratch/, cloned repos, agent homes) and is never imported.
const KNOWN_STORE_FILES = [
  "missions.json",
  "missions-archive.jsonl",
  "memory-events.jsonl",
  "projects.json",
  "playbooks.json",
  "playbook-runs.json",
  "artifacts/index.json",
  "memory-scopes.json",
  "memory-retro.json",
  "local-state.json",
  "local-agents.json",
  "worker-drains.json",
  "topologies.json",
  "roles.json",
  "budgets.json",
  "plugins.json",
  "adapter-mode.json",
  "telegram.json",
  "telegram-sent.json",
  "telegram-context.json",
  "telegram-panel-refs.json",
  "telegram-env-health.json",
];

function listJsonFiles(dir) {
  const out = [];
  for (const rel of KNOWN_STORE_FILES) {
    const abs = path.join(dir, rel);
    let st;
    try {
      st = fs.statSync(abs);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) continue;
      throw importFileError(abs, err);
    }
    if (!st.isFile()) continue;
    out.push({ rel, abs });
  }
  return out;
}

function readImportFile(file) {
  let buf;
  try {
    buf = fs.readFileSync(file.abs);
  } catch (err) {
    throw importFileError(file.abs, err);
  }
  if (file.rel.endsWith(".jsonl")) {
    const rows = [];
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      try {
        rows.push(JSON.parse(lines[i]));
      } catch (err) {
        const lineErr = new SyntaxError("line " + (i + 1) + ": " + (err && err.message ? err.message : err));
        throw importFileError(file.abs, lineErr);
      }
    }
    return { kind: "jsonl", rows };
  }
  try {
    return { kind: "json", value: JSON.parse(buf.toString("utf8")) };
  } catch (err) {
    throw importFileError(file.abs, err);
  }
}

function applyImport(db, rel, body) {
  if (rel === "missions-archive.jsonl") {
    importArchive(db, body.rows);
    return;
  }
  if (rel === "memory-events.jsonl") {
    importEvents(db, body.rows);
    return;
  }
  if (rel === "missions.json") {
    importMissions(db, body.value);
    return;
  }
  if (body.kind === "jsonl") {
    // A known JSONL store that has no dedicated table keeps its rows as data.
    writeGeneric(db, rel, Array.isArray(body.rows) ? body.rows : []);
    return;
  }
  const handler = STRUCTURED[rel];
  if (handler) handler.write(db, body.value);
  else writeGeneric(db, rel, body.value);
}

function importAll(db) {
  const dir = dataDir();
  const files = listJsonFiles(dir);
  const loaded = files.map((file) => ({ ...file, body: readImportFile(file) }));
  loaded.sort((a, b) => {
    if (a.rel === "missions-archive.jsonl") return -1;
    if (b.rel === "missions-archive.jsonl") return 1;
    return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  });
  withTx(db, () => {
    for (const file of loaded) applyImport(db, file.rel, file.body);
    metaSet(db, IMPORT_MARKER, new Date().toISOString());
  });
}

export function databaseFilePath() {
  return path.join(dataDir(), DB_FILE);
}

export function openDatabase() {
  if (ready && database) return database;
  const dir = dataDir();
  const file = path.join(dir, DB_FILE);
  if (!database) {
    try {
      database = new DatabaseSync(file);
    } catch (err) {
      const e = new Error("swarm-dashboard: SWARM_DATA_DIR is not writable: " + dir + (err && err.message ? ": " + err.message : ""));
      e.code = (err && err.code) || "EACCES";
      e.cause = err;
      throw e;
    }
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA busy_timeout = 5000");
    database.exec(SCHEMA);
    database.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')").run();
  }
  if (metaGet(database, IMPORT_MARKER) == null) importAll(database);
  setJsonBackend({
    read(name, fallback) { return readName(openDatabase(), name, fallback); },
    write(name, value) {
      jsonText(value, name);
      writeName(openDatabase(), name, value);
    },
  });
  ready = true;
  return database;
}

export function appendEvent(rec) {
  const db = openDatabase();
  const id = rec && rec.id != null ? String(rec.id) : ("mev_" + Date.now());
  const stored = { ...rec, id };
  db.prepare("INSERT INTO events (id, ts, event, scope_id, entry_id, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, event = excluded.event, scope_id = excluded.scope_id, entry_id = excluded.entry_id, data = excluded.data").run(
    id,
    stored.ts != null ? String(stored.ts) : null,
    stored.event != null ? String(stored.event) : null,
    stored.scopeId != null ? String(stored.scopeId) : null,
    stored.entryId != null ? String(stored.entryId) : null,
    jsonText(stored, "events"),
  );
  return stored;
}

export function listEvents({ scopeId = null, entryId = null, event = null, limit = 100 } = {}) {
  const db = openDatabase();
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  let sql = "SELECT data FROM events WHERE 1 = 1";
  const params = [];
  if (scopeId) { sql += " AND scope_id = ?"; params.push(String(scopeId)); }
  if (entryId) { sql += " AND entry_id = ?"; params.push(String(entryId)); }
  if (event) { sql += " AND event = ?"; params.push(String(event)); }
  sql += " ORDER BY ts DESC, rowid DESC LIMIT ?";
  params.push(max);
  return db.prepare(sql).all(...params).map((row) => parseJson(row.data, "events"));
}

function backupTable(db, sql) {
  return db.prepare(sql).all().map((row) => {
    const data = parseJson(row.data, sql);
    return data;
  });
}

export function exportBackup() {
  const db = openDatabase();
  const missions = db.prepare("SELECT archived, data FROM missions ORDER BY archived ASC, position ASC, id ASC").all().map((row) => {
    const data = parseJson(row.data, "missions");
    data.archived = row.archived === 1;
    return data;
  });
  const artifacts = db.prepare("SELECT rel_path, data FROM artifacts ORDER BY position ASC, id ASC").all().map((row) => {
    const data = parseJson(row.data, "artifacts");
    if (data && typeof data === "object") {
      data.relPath = row.rel_path || data.relPath || null;
      delete data.bytes;
      delete data.content;
      delete data.contentBase64;
    }
    return data;
  });
  return {
    exportedAt: new Date().toISOString(),
    database: DB_FILE,
    tables: {
      projects: backupTable(db, "SELECT data FROM projects ORDER BY position ASC, id ASC"),
      missions,
      runs: backupTable(db, "SELECT data FROM runs ORDER BY source ASC, position ASC, id ASC"),
      workers: db.prepare("SELECT id, mission_id, kind, data FROM workers ORDER BY kind ASC, position ASC, id ASC").all().map((row) => {
        const data = parseJson(row.data, "workers");
        return {
          id: row.id,
          missionId: row.mission_id,
          kind: row.kind,
          ...(data && typeof data === "object" && !Array.isArray(data) ? data : { value: data }),
        };
      }),
      artifacts,
      playbooks: backupTable(db, "SELECT data FROM playbooks ORDER BY position ASC, id ASC"),
      pipeline_runs: backupTable(db, "SELECT data FROM pipeline_runs ORDER BY position ASC, id ASC"),
      memory_scopes: backupTable(db, "SELECT data FROM memory_scopes ORDER BY position ASC, id ASC"),
      memory_items: backupTable(db, "SELECT data FROM memory_items ORDER BY scope_id ASC, position ASC, id ASC"),
      events: backupTable(db, "SELECT data FROM events ORDER BY ts ASC, rowid ASC"),
      triggers: db.prepare("SELECT id, enabled, data FROM triggers ORDER BY position ASC, id ASC").all().map((row) => {
        const data = parseJson(row.data, "triggers");
        return {
          id: row.id,
          enabled: row.enabled === 1,
          ...(data && typeof data === "object" && !Array.isArray(data) ? data : { value: data }),
        };
      }),
      trigger_runs: backupTable(db, "SELECT data FROM trigger_runs ORDER BY ts DESC, rowid DESC"),
      meta: db.prepare("SELECT key, value FROM meta ORDER BY key ASC").all(),
    },
  };
}
