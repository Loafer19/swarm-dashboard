// CI gate before approval: when a mission waits for a human and has linked PRs, look up the
// PRs' GitHub check status (cached by github-prs.js) and apply the project's gate mode.
//   off   - no check
//   warn  - approve allowed, UI/Telegram show a warning (default)
//   block - approve refused with 409 while any PR check is failing or pending
import { pullStates as defaultPullStates } from "./github-prs.js";
import { workerBaseType } from "./roles.js";

export const CI_GATE_MODES = ["off", "warn", "block"];
export const DEFAULT_CI_GATE = "warn";

export function normalizeCiGate(value) {
  const v = String(value || "").toLowerCase();
  return CI_GATE_MODES.includes(v) ? v : DEFAULT_CI_GATE;
}

const PR_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+\/?$/;

export function missionPrUrls(m) {
  if (!m) return [];
  const urls = [m.prUrl, ...(m.workers || []).filter((w) => workerBaseType(w) !== "review").map((w) => w.prUrl)]
    .map((u) => String(u || "").trim().replace(/\/$/, ""))
    .filter((u) => PR_RE.test(u));
  return [...new Set(urls)].slice(0, 10);
}

// Worst status wins: failing > pending > unknown > passing > none.
export function rollupCi(states) {
  const list = states.filter(Boolean);
  if (!list.length) return "none";
  if (list.some((s) => s === "failing")) return "failing";
  if (list.some((s) => s === "pending")) return "pending";
  if (list.some((s) => s === "unknown")) return "unknown";
  if (list.some((s) => s === "passing")) return "passing";
  return "none";
}

export function decideGate(mode, ci) {
  const m = normalizeCiGate(mode);
  const risky = ci === "failing" || ci === "pending";
  return { blocked: m === "block" && risky, warn: m === "warn" && risky };
}

// The app registers its gate here so Telegram cards can show the cached CI status.
let registered = null;
export function registerCiGate(gate) { registered = gate; }
export function getCiGate() { return registered; }

export function createCiGate({ missions, projects, pullStates = defaultPullStates } = {}) {
  function modeFor(m) {
    let ids = Array.isArray(m?.projectIds) ? m.projectIds.map(String) : [];
    if (projects && typeof projects.inferProjectIdsForMission === "function") {
      try { ids = projects.inferProjectIdsForMission(m) || ids; } catch {}
    }
    // Several projects: the strictest mode wins.
    const rank = { off: 0, warn: 1, block: 2 };
    let mode = null;
    let projectId = null;
    for (const id of ids) {
      let p = null;
      try { p = projects?.get?.(id); } catch {}
      if (!p) continue;
      const pm = normalizeCiGate(p.ciGate);
      if (mode == null || rank[pm] > rank[mode]) { mode = pm; projectId = id; }
    }
    return { mode: mode || DEFAULT_CI_GATE, projectId: projectId || ids[0] || null };
  }

  const last = new Map(); // missionId -> { at, gate }

  async function evaluate(missionId) {
    const gate = await evaluateRaw(missionId);
    last.set(String(missionId), { at: Date.now(), gate });
    return gate;
  }

  // Last evaluation if younger than maxAgeMs (for sync renderers such as Telegram cards).
  function peek(missionId, maxAgeMs = 10 * 60 * 1000) {
    const hit = last.get(String(missionId));
    return hit && Date.now() - hit.at < maxAgeMs ? hit.gate : null;
  }

  async function evaluateRaw(missionId) {
    const m = missions.get(missionId);
    const { mode, projectId } = modeFor(m);
    const urls = missionPrUrls(m);
    const base = { missionId: m.id, mode, projectId, waiting: m.status === "waiting_human", prs: [], ci: "none", blocked: false, warn: false };
    if (mode === "off" || !urls.length) return base;
    let states = {};
    try { states = await pullStates(urls); } catch { states = {}; }
    const prs = urls.map((url) => {
      const s = states[url] || {};
      // Never echo gh error text: it can include command lines or auth hints.
      return { url, state: s.state || "unknown", ci: s.ci || "unknown", checks: Number(s.checks || 0) };
    });
    // Closed/merged PRs no longer gate approval.
    const open = prs.filter((p) => p.state !== "merged" && p.state !== "closed");
    // Every linked PR already merged/closed: nothing left to gate.
    const ci = !open.length && prs.some((p) => p.state === "merged" || p.state === "closed") ? "passing" : rollupCi(open.map((p) => p.ci));
    return { ...base, prs, ci, ...decideGate(mode, ci) };
  }

  // Throws 409 when the gate blocks. Returns the evaluation otherwise (null when not applicable).
  async function assertApprovable(missionId) {
    let m;
    try { m = missions.get(missionId); } catch { return null; }
    if (!m || m.status !== "waiting_human") return null;
    const gate = await evaluate(missionId);
    if (gate.blocked) {
      const e = new Error("CI gate: PR checks are " + gate.ci + ". Fix the checks or set the project CI gate to warn.");
      e.status = 409;
      e.code = "ci_gate_blocked";
      e.gate = gate;
      throw e;
    }
    return gate;
  }

  return { evaluate, assertApprovable, modeFor, peek };
}

const CI_ICON = { passing: "🟢", failing: "🔴", pending: "🟡", none: "⚪", unknown: "⚪" };

// One HTML line for Telegram approval cards, or "" when the gate does not apply.
export function ciGateTelegramLine(gate) {
  if (!gate || gate.mode === "off" || !(gate.prs || []).length) return "";
  const label = { passing: "passing", failing: "failing", pending: "pending", none: "no checks", unknown: "unknown" }[gate.ci] || gate.ci;
  const prs = gate.prs.map((p) => "#" + ((String(p.url).match(/\/pull\/(\d+)/) || [])[1] || "PR")).join(" ");
  let tail = " · gate " + gate.mode;
  if (gate.blocked) tail = " · approve blocked (gate: block)";
  else if (gate.warn) tail = " · approve with care (gate: warn)";
  return (CI_ICON[gate.ci] || "⚪") + " CI " + label + (prs ? " · " + prs : "") + tail;
}
