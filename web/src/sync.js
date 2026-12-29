// Client side of the server sync log. Every journaled WS message carries a
// monotonically increasing seq. We keep lastSeq; on reconnect, or when a seq
// gap shows a missed event, we fetch GET /api/events?since=lastSeq and replay
// the missed events in order. If the server answers reset (since older than
// retention), subscribers take one full light snapshot.
import { api, setSnapshotObserver } from "./api.js";
import { emitWsMessage } from "./wsBus.js";

let lastSeq = 0;
let started = false;
let catching = null;
let pendingHello = null;
let initialSeq = null;
let baseSeq = 0;
let startTimer = null;
let waitTimer = null;
let waitExpired = false;
let catchAgain = false;
const initialPending = new Set();
const queued = [];

// Events delivered to views since the initial cursor. A REST snapshot that
// arrives after a newer event must not silently overwrite that event.
const delivered = new Map();
const MAX_DELIVERED = 2000;
let staleEvents = new Map();
let staleTimer = null;

export function getLastSeq() {
  return lastSeq;
}

function parseSeq(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function remember(ev) {
  if (ev?.seq == null) return;
  delivered.set(Number(ev.seq), ev);
  while (delivered.size > MAX_DELIVERED) {
    const first = delivered.keys().next().value;
    delivered.delete(first);
  }
}

function emitReplay(events) {
  for (const ev of events) {
    remember(ev);
    emitWsMessage({ type: "sync_replay", event: ev, entity: ev.entity, entityId: ev.entityId, eventType: ev.type });
  }
}

function entityOf(m) {
  if (m.entity) return m.entity;
  const t = m.type;
  if (t === "mission" || t === "mission_deleted" || t === "missions_cleared") return "mission";
  if (t === "playbook_run" || t === "playbook_run_deleted" || t === "playbook_runs_cleared") return "playbook_run";
  if (t === "playbooks") return "playbook";
  if (t === "trigger" || t === "trigger_deleted" || t === "trigger_run" || t === "triggers_settings") return "trigger";
  if (t === "state" || t === "workers") return t;
  if (typeof t === "string" && /^(project|memory|artifact|approval|pipeline|topology|budget)/.test(t)) return t.split("_")[0];
  return null;
}

function queueStale(events) {
  for (const ev of events) staleEvents.set(Number(ev.seq), ev);
  if (!staleEvents.size || staleTimer) return;
  // Let the caller apply its snapshot before notifying views.
  staleTimer = setTimeout(() => {
    staleTimer = null;
    const events = [...staleEvents.values()].sort((a, b) => Number(a.seq) - Number(b.seq));
    staleEvents = new Map();
    // One invalidation per entity is enough for a stale snapshot.
    const byEntity = new Map();
    for (const ev of events) byEntity.set(ev.entity, ev);
    for (const ev of byEntity.values()) {
      emitWsMessage({ type: "sync_replay", event: ev, entity: ev.entity, entityId: ev.entityId, eventType: ev.type });
    }
  }, 0);
}

async function recoverStale(seq) {
  try {
    let since = seq;
    for (let guard = 0; guard < 50; guard++) {
      const res = await api("/api/events?since=" + encodeURIComponent(since));
      if (res?.reset) {
        lastSeq = Number(res.seq || 0);
        clearDelivered(lastSeq);
        emitWsMessage({ type: "sync_reset", seq: lastSeq });
        return;
      }
      const events = Array.isArray(res?.events) ? res.events : [];
      queueStale(events);
      if (!events.length || !res?.more) return;
      const next = Number(events[events.length - 1].seq);
      if (next <= since) return;
      since = next;
    }
  } catch {
    /* socket fallback polling covers a failed catch-up */
  }
}

function clearDelivered(seq) {
  delivered.clear();
  baseSeq = seq;
}

function noteSnapshot(value) {
  const seq = parseSeq(value);
  if (seq == null) return;
  if (!started) {
    initialSeq = initialSeq == null ? seq : Math.min(initialSeq, seq);
    scheduleStart();
    return;
  }
  let earliest = baseSeq;
  if (delivered.size >= MAX_DELIVERED) {
    earliest = Math.max(earliest, delivered.keys().next().value - 1);
  }
  if (seq < earliest) {
    void recoverStale(seq);
    return;
  }
  const missed = [];
  for (const ev of delivered.values()) {
    if (Number(ev.seq) > seq) missed.push(ev);
  }
  if (missed.length) queueStale(missed);
}

function scheduleStart() {
  if (started || !pendingHello || initialSeq == null) return;
  if (initialPending.size && !waitExpired) {
    // Include every in-flight initial snapshot in the minimum, so one catch-up
    // request covers all of them. A slow request must not block live sync forever.
    if (!waitTimer) {
      waitTimer = setTimeout(() => {
        waitTimer = null;
        waitExpired = true;
        scheduleStart();
      }, 2000);
    }
    return;
  }
  if (startTimer) return;
  startTimer = setTimeout(() => {
    startTimer = null;
    if (started || !pendingHello || initialSeq == null) return;
    if (initialPending.size && !waitExpired) {
      scheduleStart();
      return;
    }
    started = true;
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = null;
    initialPending.clear();
    lastSeq = initialSeq;
    baseSeq = initialSeq;
    const hello = pendingHello;
    pendingHello = null;
    queued.length = 0;
    const head = Number(hello.seq || 0);
    if (head < lastSeq) {
      // Server restarted with a fresh log.
      lastSeq = head;
      clearDelivered(head);
      emitWsMessage({ type: "sync_reset", seq: head });
      return;
    }
    // Always ask from the snapshots' cursor; the answer is empty if nothing changed.
    catchUp();
  }, 0);
}

setSnapshotObserver({
  begin() {
    const token = {};
    if (!started) initialPending.add(token);
    return token;
  },
  loaded(seq) {
    noteSnapshot(seq);
  },
  end(token) {
    if (initialPending.delete(token)) scheduleStart();
    else if (!started) scheduleStart();
  },
});

export function catchUp() {
  if (catching) {
    catchAgain = true;
    return catching;
  }
  catching = (async () => {
    try {
      for (let guard = 0; guard < 50; guard++) {
        catchAgain = false;
        const res = await api("/api/events?since=" + encodeURIComponent(lastSeq));
        if (res?.reset) {
          lastSeq = Number(res.seq || 0);
          clearDelivered(lastSeq);
          emitWsMessage({ type: "sync_reset", seq: lastSeq });
          return;
        }
        const events = Array.isArray(res?.events) ? res.events : [];
        emitReplay(events);
        if (events.length) lastSeq = Math.max(lastSeq, Number(events[events.length - 1].seq));
        if (!res?.more) {
          if (Number(res?.seq) > lastSeq && !events.length) lastSeq = Number(res.seq);
          if (catchAgain) continue;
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
      // Wait until the views have a snapshot; its cursor is where catch-up starts.
      pendingHello = m;
      scheduleStart();
      return;
    }
    if (head < lastSeq) {
      // Server restarted with a fresh log.
      lastSeq = head;
      clearDelivered(head);
      emitWsMessage({ type: "sync_reset", seq: head });
      return;
    }
    if (head > lastSeq) catchUp();
    return;
  }
  // Initial connection snapshot sent by the server right after sync_hello.
  if (m.type === "state" && m.seq == null && m.syncSeq != null) {
    if (!started) noteSnapshot(m.syncSeq);
    return;
  }
  if (m.seq == null) return;
  const seq = Number(m.seq);
  if (!started) {
    queued.push(m);
    return;
  }
  if (seq <= lastSeq) {
    // A live event may overlap a catch-up; remember it for snapshots still in flight.
    if (!delivered.has(seq) && seq > baseSeq) {
      remember({ seq, type: m.eventType || m.type, entity: entityOf(m), entityId: m.entityId ?? m.mission?.id ?? null });
    }
    return;
  }
  if (seq > lastSeq + 1) {
    catchUp();
    return;
  }
  lastSeq = seq;
  remember({ seq, type: m.eventType || m.type, entity: entityOf(m), entityId: m.entityId ?? m.mission?.id ?? null });
}
