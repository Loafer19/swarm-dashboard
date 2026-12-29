// Client side of the server sync log. Every journaled WS message carries a
// monotonically increasing seq. We keep lastSeq; on reconnect, or when a seq
// gap shows a missed event, we fetch GET /api/events?since=lastSeq and replay
// the missed events in order. If the server answers reset (since older than
// retention), subscribers take one full light snapshot.
import { api } from "./api.js";
import { emitWsMessage } from "./wsBus.js";

let lastSeq = 0;
let started = false;
let catching = null;
let pendingHello = null;

export function getLastSeq() {
  return lastSeq;
}

function emitReplay(events) {
  for (const ev of events) {
    emitWsMessage({ type: "sync_replay", event: ev, entity: ev.entity, entityId: ev.entityId, eventType: ev.type });
  }
}

export function catchUp() {
  if (catching) return catching;
  catching = (async () => {
    try {
      for (let guard = 0; guard < 50; guard++) {
        const res = await api("/api/events?since=" + encodeURIComponent(lastSeq));
        if (res?.reset) {
          lastSeq = Number(res.seq || 0);
          emitWsMessage({ type: "sync_reset", seq: lastSeq });
          return;
        }
        const events = Array.isArray(res?.events) ? res.events : [];
        emitReplay(events);
        if (events.length) lastSeq = Number(events[events.length - 1].seq);
        if (!res?.more) {
          if (Number(res?.seq) > lastSeq && !events.length) lastSeq = Number(res.seq);
          return;
        }
      }
    } catch {
      /* socket fallback polling covers a failed catch-up */
    }
  })().finally(() => { catching = null; });
  return catching;
}

// Called by App for every WS message before it is fanned out.
export function noteWsMessage(m) {
  if (!m || typeof m !== "object") return;
  if (m.type === "sync_hello") {
    const head = Number(m.seq || 0);
    if (!started) {
      // Views load their snapshots around connect time; replaying the retained
      // log once (small invalidations) covers anything that changed in between.
      started = true;
      // The server sends the current snapshot right after sync_hello, so history
      // before this point is already covered. Start at the head instead of
      // replaying the whole retained log (pages of 1000) on every page load.
      lastSeq = head;
      return;
    }
    if (head < lastSeq) {
      // Server restarted with a fresh log.
      lastSeq = head;
      emitWsMessage({ type: "sync_reset", seq: head });
      return;
    }
    if (head > lastSeq) catchUp();
    return;
  }
  if (m.seq == null) return;
  const seq = Number(m.seq);
  if (!started) { started = true; lastSeq = seq; return; }
  if (seq <= lastSeq) return;
  if (seq > lastSeq + 1) {
    catchUp();
    return;
  }
  lastSeq = seq;
}
