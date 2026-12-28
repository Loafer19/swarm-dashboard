// Append-only event log for memory lifecycle (create, update, supersede, use, stale, retro_*).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dataDir } from "./data-dir.js";

const FILE = "memory-events.jsonl";
const uid = () => "mev_" + crypto.randomBytes(5).toString("hex");

function logPath() {
  return path.join(dataDir(), FILE);
}

export function appendMemoryEvent(evt = {}) {
  const rec = {
    id: uid(),
    ts: new Date().toISOString(),
    event: String(evt.event || "update").slice(0, 40),
    scopeId: evt.scopeId ? String(evt.scopeId).slice(0, 80) : null,
    entryId: evt.entryId ? String(evt.entryId).slice(0, 80) : null,
    key: evt.key ? String(evt.key).slice(0, 80) : null,
    actor: evt.actor ? String(evt.actor).slice(0, 120) : null,
    missionId: evt.missionId ? String(evt.missionId).slice(0, 80) : null,
    detail: evt.detail ? String(evt.detail).slice(0, 300) : null,
  };
  try {
    fs.appendFileSync(logPath(), JSON.stringify(rec) + "\n");
  } catch {
    // Non-fatal: event log must never break primary memory operations.
  }
  return rec;
}

export function readMemoryEvents({ scopeId = null, entryId = null, event = null, limit = 100 } = {}) {
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  let raw = "";
  try {
    raw = fs.readFileSync(logPath(), "utf8");
  } catch {
    return [];
  }
  const lines = raw.split("\n").filter(Boolean);
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    if (scopeId && rec.scopeId !== scopeId) continue;
    if (entryId && rec.entryId !== entryId) continue;
    if (event && rec.event !== event) continue;
    out.push(rec);
  }
  return out;
}
