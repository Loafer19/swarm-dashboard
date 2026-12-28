// Post-mission retro: generates <=5 proposed memory changes (add/update/supersede) on mission done.
// Proposals stay pending until explicitly approved or rejected by the owner.
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";
import { appendMemoryEvent } from "./memory-events.js";

const FILE = "memory-retro.json";
const MAX_PROPOSALS_PER_MISSION = 5;
const MAX_HISTORY = 200;

const nowIso = () => new Date().toISOString();
const uid = () => "retro_" + crypto.randomBytes(4).toString("hex");

function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  throw e;
}

function copy(v) {
  return JSON.parse(JSON.stringify(v));
}

function bbText(item) {
  if (!item) return "";
  if (typeof item === "string") return item.trim();
  return String(item.text || item.title || "").trim();
}

function bbKey(item, fallbackPrefix, idx) {
  if (item && typeof item === "object" && item.key) return String(item.key).trim().slice(0, 60);
  const text = bbText(item);
  const colon = text.match(/^([a-zA-Z0-9_-]{2,40}):\s+/);
  if (colon) return colon[1].toLowerCase();
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return (fallbackPrefix + "-" + (slug || idx)).slice(0, 60);
}

function normTokens(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\u0400-\u04ff]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 3)
  );
}

function overlap(a, b) {
  const sa = normTokens(a);
  const sb = normTokens(b);
  if (!sa.size || !sb.size) return 0;
  let n = 0;
  for (const t of sa) if (sb.has(t)) n++;
  return n / Math.min(sa.size, sb.size);
}

function pickTargetScope(mission, memoryScopes, projects) {
  if (mission.projectScopeId) {
    try { return memoryScopes.get(mission.projectScopeId); } catch {}
  }
  if (projects && Array.isArray(mission.projectIds)) {
    for (const pid of mission.projectIds) {
      try {
        const p = projects.get(pid);
        if (p?.memoryScopeId) return memoryScopes.get(p.memoryScopeId);
      } catch {}
    }
  }
  const scopes = memoryScopes.list();
  return scopes.find((s) => s.scopeType === "project") || scopes.find((s) => s.id === "global") || null;
}

function missionPrUrl(m) {
  for (const w of [...(m.workers || [])].reverse()) {
    if (w.prUrl) return w.prUrl;
  }
  return m.prCheck?.url || null;
}

export function createMemoryRetro({ memoryScopes, projects = null } = {}) {
  let proposals = null;

  function load() {
    if (proposals) return proposals;
    const raw = readJson(FILE, []);
    proposals = Array.isArray(raw) ? raw : [];
    return proposals;
  }

  function save() {
    if (!proposals) return;
    if (proposals.length > MAX_HISTORY) proposals = proposals.slice(-MAX_HISTORY);
    writeJson(FILE, proposals);
  }

  function list({ status = null, projectId = null, missionId = null } = {}) {
    return load()
      .filter((p) => {
        if (status && status !== "all" && p.status !== status) return false;
        if (projectId && p.projectId !== projectId) return false;
        if (missionId && p.missionId !== missionId) return false;
        return true;
      })
      .slice()
      .reverse()
      .map(copy);
  }

  function generateForMission(mission) {
    if (!mission || !memoryScopes) return [];
    const target = pickTargetScope(mission, memoryScopes, projects);
    if (!target) return [];

    const existing = load();
    // Avoid duplicating pending proposals for the same mission
    const existingForMission = existing.filter((p) => p.missionId === mission.id && p.status === "pending");
    if (existingForMission.length >= MAX_PROPOSALS_PER_MISSION) {
      return existingForMission.map(copy);
    }

    const activeItems = (target.items || []).filter((it) => (it.status || "active") === "active");
    const prUrl = missionPrUrl(mission);
    const projectId = (Array.isArray(mission.projectIds) && mission.projectIds[0]) || target.projectId || null;

    const candidates = [];
    const bb = mission.blackboard || {};

    // 1. Contracts (highest value)
    for (const [i, item] of (bb.contracts || []).slice(-6).entries()) {
      const text = bbText(item);
      if (text.length < 15) continue;
      candidates.push({ entryType: "contract", key: bbKey(item, "contract", i + 1), text, reason: "Contract agreed during mission" });
    }
    // 2. Decisions
    for (const [i, item] of (bb.decisions || []).slice(-6).entries()) {
      const text = bbText(item);
      if (text.length < 15) continue;
      candidates.push({ entryType: "decision", key: bbKey(item, "decision", i + 1), text, reason: "Architectural or scope decision from mission" });
    }
    // 3. Findings / gotchas (filter out noisy server auto-notes)
    for (const [i, item] of (bb.findings || []).slice(-8).entries()) {
      const text = bbText(item);
      if (text.length < 20) continue;
      if (/^Worker .+ (finished|failed|skipped|cancelled)/i.test(text)) continue;
      const isGotcha = /gotcha|bug|avoid|never|conflict|broke|caveat|pitfall|fix/i.test(text);
      candidates.push({
        entryType: isGotcha ? "gotcha" : "fact",
        key: bbKey(item, isGotcha ? "gotcha" : "finding", i + 1),
        text,
        reason: isGotcha ? "Pitfall discovered during mission" : "Reusable finding from mission",
      });
    }
    // 4. File lock conflict gotcha
    if (Array.isArray(mission.fileLockConflicts) && mission.fileLockConflicts.length) {
      const files = [...new Set(mission.fileLockConflicts.map((c) => c.file).filter(Boolean))].slice(0, 4);
      if (files.length) {
        candidates.push({
          entryType: "gotcha",
          key: "lock-hotspot",
          text: "Parallel workers had file-lock contention on: " + files.join(", ") + ". Coordinate ownership before spawning parallel coders.",
          reason: "File lock contention observed during mission",
        });
      }
    }
    // 5. Mission summary fallback if blackboard was sparse
    if (!candidates.length && mission.summary && String(mission.summary).trim().length >= 20) {
      candidates.push({
        entryType: "decision",
        key: "mission-" + String(mission.id).slice(-6),
        text: String(mission.title || "Mission") + ": " + String(mission.summary).trim().slice(0, 400),
        reason: "Mission completion summary",
      });
    }

    const created = [];
    const seenKeys = new Set(existingForMission.map((p) => p.key.toLowerCase()));

    for (const c of candidates) {
      if (existingForMission.length + created.length >= MAX_PROPOSALS_PER_MISSION) break;
      const keyLow = c.key.toLowerCase();
      if (seenKeys.has(keyLow)) continue;

      // Classify add vs update vs supersede against active entries in target scope
      let op = "add";
      let targetEntryId = null;
      const sameKey = activeItems.find((it) => it.key.toLowerCase() === keyLow);
      if (sameKey) {
        const sim = overlap(sameKey.text, c.text);
        if (sim >= 0.85) continue; // Already known identically
        op = c.entryType === "decision" || c.entryType === "contract" ? "supersede" : "update";
        targetEntryId = sameKey.id;
      } else {
        const nearDup = activeItems.find((it) => overlap(it.text, c.text) >= 0.8);
        if (nearDup) continue; // Already covered
      }

      const proposal = {
        id: uid(),
        missionId: mission.id,
        missionTitle: mission.title || mission.id,
        projectId,
        targetScopeId: target.id,
        targetScopeName: target.name,
        op,
        entryType: c.entryType,
        key: c.key,
        text: c.text.slice(0, 1200),
        targetEntryId,
        reason: c.reason,
        source: { missionId: mission.id, prUrl },
        status: "pending",
        createdAt: nowIso(),
        resolvedAt: null,
      };

      existing.push(proposal);
      created.push(proposal);
      seenKeys.add(keyLow);
      appendMemoryEvent({
        event: "retro_propose",
        scopeId: target.id,
        entryId: targetEntryId,
        key: proposal.key,
        actor: "retro",
        missionId: mission.id,
        detail: op + ":" + proposal.id,
      });
    }

    if (created.length) save();
    return created.map(copy);
  }

  function approve(id, { actor = "owner" } = {}) {
    const all = load();
    const p = all.find((x) => x.id === id);
    if (!p) bad("retro proposal not found", 404);
    if (p.status !== "pending") bad("proposal is already " + p.status, 409);

    let appliedItem = null;
    const author = { kind: "retro", name: "Mission Retro" };
    if (p.op === "supersede" && p.targetEntryId) {
      const res = memoryScopes.supersedeItem(p.targetScopeId, p.targetEntryId, {
        key: p.key,
        type: p.entryType,
        text: p.text,
        author,
        source: p.source,
        projectId: p.projectId,
        tags: ["retro", p.entryType],
      });
      appliedItem = res.item;
    } else if (p.op === "update" && p.targetEntryId) {
      appliedItem = memoryScopes.updateItem(p.targetScopeId, p.targetEntryId, {
        key: p.key,
        type: p.entryType,
        text: p.text,
        author,
        source: p.source,
        projectId: p.projectId,
        actor,
      });
    } else {
      appliedItem = memoryScopes.appendItem(p.targetScopeId, {
        key: p.key,
        type: p.entryType,
        text: p.text,
        author,
        source: p.source,
        projectId: p.projectId,
        tags: ["retro", p.entryType],
      });
    }

    p.status = "approved";
    p.resolvedAt = nowIso();
    p.appliedEntryId = appliedItem?.id || null;
    save();
    appendMemoryEvent({
      event: "retro_approve",
      scopeId: p.targetScopeId,
      entryId: appliedItem?.id || null,
      key: p.key,
      actor,
      missionId: p.missionId,
      detail: p.id,
    });
    return { proposal: copy(p), item: appliedItem, scope: memoryScopes.get(p.targetScopeId) };
  }

  function reject(id, { reason = null, actor = "owner" } = {}) {
    const all = load();
    const p = all.find((x) => x.id === id);
    if (!p) bad("retro proposal not found", 404);
    if (p.status !== "pending") bad("proposal is already " + p.status, 409);
    p.status = "rejected";
    p.rejectReason = reason ? String(reason).slice(0, 200) : null;
    p.resolvedAt = nowIso();
    save();
    appendMemoryEvent({
      event: "retro_reject",
      scopeId: p.targetScopeId,
      entryId: p.targetEntryId,
      key: p.key,
      actor,
      missionId: p.missionId,
      detail: p.id,
    });
    return { proposal: copy(p) };
  }

  return { list, generateForMission, approve, reject };
}
