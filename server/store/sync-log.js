// Append-only sync log with a monotonically increasing seq.
//
// Every dashboard state change that is broadcast over /ws is recorded here and
// the WS message carries its seq. Clients keep lastSeq; after a reconnect or a
// gap they call GET /api/events?since=<seq>. If `since` is older than what the
// log still holds, the answer is { reset: true } and the client takes one full
// (light) snapshot instead.
//
// The existing `events` table holds memory-scope events (memory-events.jsonl,
// upserted by id), so the sync log lives in its own `sync_events` table.
import { openDatabase } from "./db.js";

export const SYNC_RETENTION = Number(process.env.SWARM_SYNC_RETENTION || 5000);

let ready = false;

function db() {
  const d = openDatabase();
  if (!ready) {
    d.exec(`CREATE TABLE IF NOT EXISTS sync_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      type TEXT NOT NULL,
      entity TEXT,
      entity_id TEXT,
      data TEXT
    )`);
    d.exec("CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
    d.prepare("INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('pruned_seq', 0)").run();
    ready = true;
  }
  return d;
}

export function appendSyncEvent({ type, entity = null, entityId = null, data = null }) {
  const d = db();
  const ts = new Date().toISOString();
  const res = d.prepare("INSERT INTO sync_events (ts, type, entity, entity_id, data) VALUES (?, ?, ?, ?, ?)")
    .run(ts, String(type), entity == null ? null : String(entity), entityId == null ? null : String(entityId), data == null ? null : JSON.stringify(data));
  const seq = Number(res.lastInsertRowid);
  if (seq > SYNC_RETENTION) prune(d);
  return { seq, ts, type: String(type), entity, entityId: entityId == null ? null : String(entityId), ...(data == null ? {} : { data }) };
}

function prune(d) {
  const max = d.prepare("SELECT MAX(seq) AS m FROM sync_events").get()?.m;
  if (max == null) return;
  const cutoff = Number(max) - SYNC_RETENTION;
  if (cutoff <= 0) return;
  const pruned = Number(d.prepare("SELECT value FROM sync_meta WHERE key = 'pruned_seq'").get()?.value || 0);
  if (cutoff <= pruned) return;
  d.prepare("DELETE FROM sync_events WHERE seq <= ?").run(cutoff);
  d.prepare("UPDATE sync_meta SET value = ? WHERE key = 'pruned_seq'").run(cutoff);
}

export function syncHead() {
  const d = db();
  const row = d.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_events'").get();
  return Number(row?.seq || 0);
}

function prunedSeq(d) {
  return Number(d.prepare("SELECT value FROM sync_meta WHERE key = 'pruned_seq'").get()?.value || 0);
}

export function readSyncSince(since, limit = 1000) {
  const d = db();
  const from = Math.max(0, Number(since) || 0);
  const head = syncHead();
  const pruned = prunedSeq(d);
  // Events from..pruned were deleted: the client cannot replay, it must resnapshot.
  if (from < pruned) return { reset: true, seq: head, prunedSeq: pruned, events: [] };
  if (from > head) return { reset: true, seq: head, reason: "ahead", events: [] };
  const cap = Math.max(1, Math.min(2000, Number(limit) || 1000));
  const rows = d.prepare("SELECT seq, ts, type, entity, entity_id, data FROM sync_events WHERE seq > ? ORDER BY seq ASC LIMIT ?").all(from, cap);
  const events = rows.map((r) => ({
    seq: Number(r.seq),
    ts: r.ts,
    type: r.type,
    entity: r.entity,
    entityId: r.entity_id,
    ...(r.data ? { data: JSON.parse(r.data) } : {}),
  }));
  const last = events.length ? events[events.length - 1].seq : from;
  return { reset: false, seq: head, events, more: last < head };
}

// Time-based retention: drop events older than `cutoffIso`. pruned_seq moves to
// the highest deleted seq so clients holding an older seq get { reset: true }.
export function pruneSyncEventsBefore(cutoffIso) {
  const d = db();
  const row = d.prepare("SELECT MAX(seq) AS m, COUNT(*) AS n FROM sync_events WHERE ts < ?").get(String(cutoffIso));
  const n = Number(row?.n || 0);
  if (!n || row?.m == null) return 0;
  d.prepare("DELETE FROM sync_events WHERE ts < ?").run(String(cutoffIso));
  // Everything below the oldest surviving seq is gone (or below head if empty).
  const minLeft = d.prepare("SELECT MIN(seq) AS m FROM sync_events").get()?.m;
  const gone = minLeft == null ? syncHead() : Number(minLeft) - 1;
  const pruned = prunedSeq(d);
  if (gone > pruned) d.prepare("UPDATE sync_meta SET value = ? WHERE key = 'pruned_seq'").run(gone);
  return n;
}

export function syncEventStats() {
  const d = db();
  const row = d.prepare("SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM sync_events").get();
  return { count: Number(row?.n || 0), oldest: row?.oldest || null, head: syncHead(), prunedSeq: prunedSeq(d) };
}
