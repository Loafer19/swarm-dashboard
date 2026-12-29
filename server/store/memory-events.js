// Append-only event log for memory lifecycle (create, update, supersede, use, stale, retro_*).
// Rows live in the sqlite events table. memory-events.jsonl is only the import backup.
import crypto from "node:crypto";
import { appendEvent, listEvents } from "./db.js";

const uid = () => "mev_" + crypto.randomBytes(5).toString("hex");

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
    appendEvent(rec);
  } catch {
    // Non-fatal: event log must never break primary memory operations.
  }
  return rec;
}

export function readMemoryEvents(opts = {}) {
  try {
    return listEvents(opts);
  } catch {
    return [];
  }
}
