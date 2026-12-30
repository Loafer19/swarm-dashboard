// Stability alerts to Telegram.
//
// Watches missions / playbook runs / local runs, mission workers, worker
// machines, trigger runs and the database + disk, and sends one rich card per
// incident through the existing Telegram notify gate (enabled, mute, category
// toggles in 🔔 Notify). Dedupe: every incident has a stable key that is sent
// once per SWARM_ALERT_REPEAT_HOURS. Rate limit: at most
// SWARM_ALERT_MAX_PER_WINDOW cards per SWARM_ALERT_WINDOW_MIN minutes; the rest
// are folded into one summary card when the window frees up.
import { openDatabase, databaseFilePath } from "../store/db.js";
import { dataDir, readJson, writeJson } from "../store/data-dir.js";
import { diskStats } from "../store/retention.js";
import { listNodes } from "../store/workers.js";
import { ICONS, renderRichCard, esc, kyivTime, btn as uiBtn, urlBtn as uiUrlBtn } from "../adapters/telegram-ui.js";

const STATE_FILE = "stability-alerts.json";
const MIN = 60000;

function envNum(name, fallback, min = 0, max = 100000) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
}

export function alertConfig() {
  return {
    enabled: process.env.SWARM_ALERTS_ENABLED !== "0",
    intervalSec: envNum("SWARM_ALERT_INTERVAL_SEC", 30, 5, 3600),
    repeatHours: envNum("SWARM_ALERT_REPEAT_HOURS", 6, 0, 8760),
    maxPerWindow: envNum("SWARM_ALERT_MAX_PER_WINDOW", 6, 1, 1000),
    windowMin: envNum("SWARM_ALERT_WINDOW_MIN", 10, 1, 1440),
    workerStuckMin: envNum("SWARM_ALERT_WORKER_STUCK_MIN", 15, 1, 10080),
    machineOfflineMin: envNum("SWARM_ALERT_MACHINE_OFFLINE_MIN", 2, 0, 10080),
    diskMinFreePct: envNum("SWARM_ALERT_DISK_MIN_FREE_PCT", 10, 0, 100),
    diskMinFreeMb: envNum("SWARM_ALERT_DISK_MIN_FREE_MB", 1024, 0, 1e7),
  };
}

// Toggle ids live in telegram DEFAULT_ALERTS so 🔔 Notify and Settings can flip them.
export const ALERT_CATEGORIES = Object.freeze({
  missionFailed: "missionFailed",
  workerHealth: "workerHealth",
  machines: "machines",
  triggerFailures: "triggerFailures",
  storage: "storage",
});

const ACTIVE_MISSION = new Set(["running", "waiting_human"]);
const ACTIVE_WORKER = new Set(["pending", "running", "starting", "queued", "in_progress", "stuck"]);
const FAILED_RUN = new Set(["failed", "error", "timed_out"]);

function dashboardUrl() {
  return (process.env.SWARM_PUBLIC_URL || "https://swarm.popelyshyn.art").replace(/\/$/, "");
}

function openRow(params, label) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v != null && v !== "") qs.set(k, String(v));
  const url = dashboardUrl() + "/?" + qs.toString();
  return [uiUrlBtn(ICONS.open + " " + label + " ↗", url), uiBtn(ICONS.home + " Home", "cp:menu")];
}

function fmtMin(ms) {
  const m = Math.max(0, Math.round(ms / MIN));
  return m < 60 ? m + "m" : Math.floor(m / 60) + "h " + (m % 60) + "m";
}

function fmtBytes(n) {
  if (n == null || !Number.isFinite(Number(n))) return "—";
  const v = Number(n);
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(1) + " GB";
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + " MB";
  if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
  return v + " B";
}

export function buildAlertCard(a) {
  return renderRichCard({
    icon: a.icon,
    title: a.title,
    id: a.id || "",
    subtitle: a.subtitle || "",
    lines: a.lines || [],
    quote: a.quote || "",
    footer: a.footer || kyivTime(),
    buttons: a.buttons || [],
  });
}

function loadState() {
  const raw = readJson(STATE_FILE, null);
  const s = raw && typeof raw === "object" ? raw : {};
  return {
    sent: s.sent && typeof s.sent === "object" ? s.sent : {},
    window: Array.isArray(s.window) ? s.window : [],
    pending: Array.isArray(s.pending) ? s.pending : [],
    machines: s.machines && typeof s.machines === "object" ? s.machines : {},
    primed: Boolean(s.primed),
    dbFailStreak: Number(s.dbFailStreak || 0),
  };
}

function saveState(s) {
  try { writeJson(STATE_FILE, s); } catch (e) { console.warn("stability alerts: " + (e?.message || e)); }
}

export function createStabilityAlerts({ telegram, missions, playbooks, local = null, triggers = null, now = () => Date.now() } = {}) {
  const cfg = alertConfig();

  function tgConfig() {
    try { return telegram?.status?.() || null; } catch { return null; }
  }

  // ---------- detectors: each returns [{ key, category, ...card }] ----------
  function detectMissions(t, out) {
    if (!missions?.list) return;
    let list = [];
    try { list = missions.list({}) || []; } catch { return; }
    for (const m of list) {
      if (m.status === "failed" || m.status === "error") {
        out.push({
          key: "mission-failed:" + m.id + ":" + (m.finishedAt || ""),
          category: "missionFailed",
          icon: ICONS.failed,
          title: "MISSION FAILED",
          id: m.id,
          subtitle: m.title || m.goal || "",
          quote: m.error || m.summary || "",
          buttons: [openRow({ view: "missions", mission: m.id }, "Open mission")],
        });
      }
      if (!ACTIVE_MISSION.has(m.status)) continue;
      for (const w of m.workers || []) {
        const label = w.role ? w.role + (w.title ? " · " + w.title : "") : (w.title || w.id);
        if (FAILED_RUN.has(w.status)) {
          out.push({
            key: "worker-crashed:" + m.id + ":" + w.id + ":" + (w.finishedAt || "") + ":" + (w.iteration || 1),
            category: "workerHealth",
            icon: ICONS.down,
            title: "WORKER CRASHED",
            id: m.id,
            subtitle: m.title || "",
            lines: ["Worker: <b>" + esc(label) + "</b>", w.nodeId ? ICONS.machines + " " + esc(w.nodeId) : null],
            quote: w.error || "",
            buttons: [openRow({ view: "missions", mission: m.id }, "Open mission")],
          });
          continue;
        }
        if (!ACTIVE_WORKER.has(w.status)) continue;
        const last = Date.parse(w.lastActivityAt || w.startedAt || "");
        if (!Number.isFinite(last)) continue;
        const silent = t - last;
        if (silent < cfg.workerStuckMin * MIN && w.status !== "stuck") continue;
        out.push({
          key: "worker-stuck:" + m.id + ":" + w.id + ":" + (w.startedAt || "") + ":" + (w.iteration || 1),
          category: "workerHealth",
          icon: ICONS.warn,
          title: "WORKER STUCK",
          id: m.id,
          subtitle: m.title || "",
          lines: ["Worker: <b>" + esc(label) + "</b>", "No output for <b>" + fmtMin(silent) + "</b> (threshold " + cfg.workerStuckMin + "m)"],
          buttons: [openRow({ view: "missions", mission: m.id }, "Open mission")],
        });
      }
    }
  }

  function missionRunIds() {
    const ids = new Set();
    try {
      for (const m of missions?.list?.({}) || []) for (const w of m.workers || []) if (w.runId) ids.add(String(w.runId));
    } catch { /* ignore */ }
    return ids;
  }

  function detectRuns(out) {
    try {
      const runs = playbooks?.listRuns ? (playbooks.listRuns(100)?.runs || []) : [];
      for (const r of runs) {
        if (r.status !== "failed") continue;
        out.push({
          key: "playbook-failed:" + r.id,
          category: "missionFailed",
          icon: ICONS.failed,
          title: "PLAYBOOK RUN FAILED",
          id: r.id,
          subtitle: (r.playbookName || "") + (r.task ? " · " + String(r.task).slice(0, 120) : ""),
          quote: r.error || "",
          buttons: [openRow({ view: "playbooks" }, "Open playbooks")],
        });
      }
    } catch { /* ignore */ }
    try {
      const runs = local?.peekRuns ? local.peekRuns() : [];
      const owned = missionRunIds();
      for (const r of runs) {
        if (r.status !== "failed") continue;
        // Runs that belong to a mission are reported through the mission worker.
        if (r.missionId || owned.has(String(r.id))) continue;
        out.push({
          key: "run-failed:" + r.id,
          category: "missionFailed",
          icon: ICONS.failed,
          title: "RUN FAILED",
          id: r.id,
          subtitle: r.issueTitle || r.issueIdentifier || "",
          quote: r.error || (r.exitCode != null ? "exit code " + r.exitCode : ""),
          buttons: [openRow({ view: "nodes", sub: "agents" }, "Open agents")],
        });
      }
    } catch { /* ignore */ }
  }

  function detectTriggers(out) {
    if (!triggers?.listRuns) return;
    let runs = [];
    try { runs = triggers.listRuns(null, 100) || []; } catch { return; }
    for (const r of runs) {
      if (r.status !== "error") continue;
      out.push({
        key: "trigger-error:" + r.id,
        category: "triggerFailures",
        icon: ICONS.triggers,
        title: "TRIGGER FAILED",
        id: r.triggerId,
        subtitle: r.triggerName || "",
        lines: [r.kind ? "Kind: " + esc(r.kind) : null],
        quote: r.reason || r.error || "",
        buttons: [openRow({ view: "triggers" }, "Open triggers")],
      });
    }
  }

  // Machines: alert once a remote node has been offline for the grace period,
  // and once more when it comes back (only if the offline alert went out).
  function detectMachines(t, state, out) {
    let nodes = [];
    try { nodes = listNodes().filter((n) => n.id !== "local"); } catch { return; }
    const seen = new Set();
    for (const n of nodes) {
      seen.add(n.id);
      const prev = state.machines[n.id] || { status: n.status, offlineSince: null, alertedOffline: false };
      if (n.status === "offline") {
        if (prev.status !== "offline" || !prev.offlineSince) prev.offlineSince = t;
        prev.status = "offline";
        const downFor = t - prev.offlineSince;
        if (!prev.alertedOffline && downFor >= cfg.machineOfflineMin * MIN) {
          prev.alertedOffline = true;
          out.push({
            key: "machine-offline:" + n.id + ":" + prev.offlineSince,
            category: "machines",
            icon: ICONS.offline,
            title: "MACHINE OFFLINE",
            id: n.id,
            subtitle: n.name || n.hostname || "",
            lines: ["Offline for <b>" + fmtMin(downFor) + "</b>", n.lastHeartbeatAt ? "Last heartbeat: " + esc(kyivTime(new Date(n.lastHeartbeatAt))) : null],
            buttons: [openRow({ view: "nodes" }, "Open machines")],
          });
        }
      } else {
        if (prev.status === "offline" && prev.alertedOffline) {
          out.push({
            key: "machine-online:" + n.id + ":" + t,
            category: "machines",
            icon: ICONS.online,
            title: "MACHINE BACK ONLINE",
            id: n.id,
            subtitle: n.name || n.hostname || "",
            lines: [prev.offlineSince ? "Was offline for <b>" + fmtMin(t - prev.offlineSince) + "</b>" : null],
            buttons: [openRow({ view: "nodes" }, "Open machines")],
            recovery: true,
          });
        }
        prev.status = "online";
        prev.offlineSince = null;
        prev.alertedOffline = false;
      }
      state.machines[n.id] = prev;
    }
    for (const id of Object.keys(state.machines)) if (!seen.has(id)) delete state.machines[id];
  }

  function detectStorage(state, out) {
    // DB: quick_check must return ok, and a write probe must succeed.
    let dbProblem = null;
    try {
      const db = openDatabase();
      const row = db.prepare("PRAGMA quick_check(1)").get();
      const verdict = row ? String(Object.values(row)[0]) : "";
      if (verdict.toLowerCase() !== "ok") dbProblem = "quick_check: " + verdict.slice(0, 300);
      else db.prepare("SELECT COUNT(*) AS n FROM meta").get();
    } catch (e) {
      dbProblem = String(e?.message || e).slice(0, 300);
    }
    state.dbFailStreak = dbProblem ? state.dbFailStreak + 1 : 0;
    const day = new Date(now()).toISOString().slice(0, 13);
    if (dbProblem) {
      out.push({
        key: "db-problem:" + day,
        category: "storage",
        critical: true,
        icon: ICONS.down,
        title: "DATABASE PROBLEM",
        lines: ["File: <code>" + esc(databaseFilePath().split("/").pop()) + "</code>"],
        quote: dbProblem,
        buttons: [openRow({ view: "settings" }, "Open settings")],
      });
    }
    const disk = diskStats(dataDir());
    if (disk.freeBytes != null) {
      const freeMb = disk.freeBytes / (1024 * 1024);
      const low = (cfg.diskMinFreePct > 0 && disk.freePct != null && disk.freePct < cfg.diskMinFreePct)
        || (cfg.diskMinFreeMb > 0 && freeMb < cfg.diskMinFreeMb);
      if (low) {
        out.push({
          key: "disk-low:" + day,
          category: "storage",
          critical: true,
          icon: ICONS.warn,
          title: "DISK SPACE LOW",
          lines: ["Free: <b>" + fmtBytes(disk.freeBytes) + "</b> of " + fmtBytes(disk.totalBytes) + (disk.freePct != null ? " (" + disk.freePct + "%)" : "")],
          buttons: [openRow({ view: "settings" }, "Open settings")],
        });
      }
    }
  }

  function collect(t, state) {
    const out = [];
    detectMissions(t, out);
    detectRuns(out);
    detectTriggers(out);
    detectMachines(t, state, out);
    detectStorage(state, out);
    return out;
  }

  async function deliver(state, alerts, t) {
    const windowMs = cfg.windowMin * MIN;
    state.window = state.window.filter((ts) => t - ts < windowMs);
    let sentCount = 0;
    for (const a of alerts) {
      if (state.window.length >= cfg.maxPerWindow && !a.critical) {
        state.pending.push({ title: a.title, id: a.id || "", category: a.category });
        state.sent[a.key] = t;
        continue;
      }
      const card = buildAlertCard(a);
      let ok = false;
      try { ok = await telegram.notify(card.html, card.rows, { category: a.category, critical: Boolean(a.critical) }); } catch { ok = false; }
      state.sent[a.key] = t;
      if (ok) { state.window.push(t); sentCount++; }
    }
    if (state.pending.length && state.window.length < cfg.maxPerWindow) {
      const items = state.pending.splice(0, 50);
      const counts = {};
      for (const it of items) counts[it.title] = (counts[it.title] || 0) + 1;
      const card = buildAlertCard({
        icon: ICONS.notify,
        title: "ALERTS SUPPRESSED",
        lines: [items.length + " more alert(s) were folded to avoid spam:"].concat(Object.entries(counts).map(([k, n]) => "• " + esc(k) + " × " + n)),
        buttons: [openRow({}, "Open Swarm")],
      });
      try { await telegram.notify(card.html, card.rows, { category: null }); state.window.push(t); } catch { /* ignore */ }
    }
    return sentCount;
  }

  async function tick() {
    if (!cfg.enabled || !telegram?.notify) return { skipped: "disabled" };
    const t = now();
    const state = loadState();
    const found = collect(t, state);
    const repeatMs = cfg.repeatHours * 3600000;
    // Forget dedupe keys older than the repeat window (or 7 days when repeat is 0).
    const forget = t - Math.max(repeatMs, 7 * 86400000);
    for (const [k, ts] of Object.entries(state.sent)) if (ts < forget) delete state.sent[k];
    if (!state.primed) {
      // First scan after install: remember what already happened, do not replay history.
      for (const a of found) if (!a.recovery) state.sent[a.key] = t;
      state.primed = true;
      saveState(state);
      return { primed: true, found: found.length };
    }
    const fresh = found.filter((a) => {
      const prev = state.sent[a.key];
      if (prev == null) return true;
      // Storage problems repeat at most hourly while they persist.
      if (a.category === "storage") return t - prev >= 3600000;
      return repeatMs > 0 && t - prev >= repeatMs;
    });
    const tg = tgConfig();
    if (!tg || !tg.configured || tg.enabled === false) {
      // Nothing can be delivered: remember current incidents so enabling later does not replay them.
      for (const a of found) state.sent[a.key] = t;
      saveState(state);
      return { skipped: "telegram", found: found.length };
    }
    const sent = fresh.length ? await deliver(state, fresh, t) : 0;
    if (!fresh.length && state.pending.length) await deliver(state, [], t);
    saveState(state);
    return { found: found.length, fresh: fresh.length, sent };
  }

  let timer = null;
  function start() {
    if (!cfg.enabled || timer) return;
    const run = () => tick().catch((e) => console.warn("stability alerts: " + (e?.message || e)));
    const first = setTimeout(run, 15000);
    first.unref?.();
    timer = setInterval(run, cfg.intervalSec * 1000);
    timer.unref?.();
  }

  return { tick, start, collect: () => collect(now(), loadState()) };
}
