// Post-mission retro: generates <=5 proposed memory changes (add/update/supersede) on mission done.
// Proposals stay pending until explicitly approved or rejected by the owner.
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";
import { appendMemoryEvent } from "./memory-events.js";
import { memoryProblem, memoryKey, findDuplicateMemory, isRecentRejected, uniqueMemoryKey, hasExplicitMemoryKey } from "./memory-quality.js";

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
    if (proposals.length > MAX_HISTORY) {
      // Retain pending and recently rejected proposals so earlier owner decisions still dedupe.
      let excess = proposals.length - MAX_HISTORY;
      proposals = proposals.filter((p) => {
        if (excess > 0 && p.status !== "pending" && !isRecentRejected(p)) {
          excess--;
          return false;
        }
        return true;
      });
    }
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

    // Only lessons explicitly selected by the supervisor are proposed, for every mission type
    // (including read-only reviews). Coordination notes and mission summaries never become memory.
    const bb = mission.blackboard || {};
    const lessons = Array.isArray(bb.lessons) ? bb.lessons : [];
    const candidates = [];
    for (const item of lessons.slice(-10)) {
      if (!item || typeof item !== "object" || typeof item.text !== "string") continue;
      const text = item.text.trim();
      if (memoryProblem(text, { key: item.key || "" })) continue;
      const entryType = ["rule", "contract", "decision", "fact", "gotcha"].includes(item.type) ? item.type : "fact";
      const why = typeof item.why === "string" ? item.why.trim() : "";
      const explicitKey = item.keyProvided === true
        || (item.keyProvided === undefined && hasExplicitMemoryKey(item.key, text));
      candidates.push({
        entryType,
        key: memoryKey(text, item.key),
        explicitKey,
        correction: explicitKey && item.correction === true,
        text,
        reason: why || "Durable lesson selected for future missions",
      });
    }

    const created = [];
    const seenKeys = new Set(existingForMission.map((p) => String(p.key || "").toLowerCase()));

    for (const c of candidates) {
      if (existingForMission.length + created.length >= MAX_PROPOSALS_PER_MISSION) break;
      if (findDuplicateMemory({ scope: target, text: c.text, key: c.key, history: existing, correction: c.correction })) continue;

      // Only an explicitly chosen key updates an existing entry. Stale entries can be corrected too.
      let op = "add";
      let targetEntryId = null;
      const keyLow = c.key.toLowerCase();
      const match = (it) => it.type !== "check" && String(it.key || "").toLowerCase() === keyLow;
      const sameKey = c.explicitKey
        ? (activeItems.find(match) || [...(target.items || [])].reverse().find((it) => it.status === "stale" && match(it)))
        : null;
      const usedKeys = [
        ...(target.items || []).map((it) => it.key),
        ...existing.filter((p) => p.targetScopeId === target.id && p.status === "pending").map((p) => p.key),
        ...seenKeys,
      ];
      if (sameKey) {
        if (seenKeys.has(keyLow) || existing.some((p) => p.status === "pending" && p.targetScopeId === target.id && p.targetEntryId === sameKey.id)) continue;
        op = c.entryType === "decision" || c.entryType === "contract" || sameKey.status === "stale" ? "supersede" : "update";
        targetEntryId = sameKey.id;
        c.key = sameKey.key;
      } else {
        c.key = uniqueMemoryKey(c.key, c.text, usedKeys);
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
        text: c.text,
        ...(c.correction ? { correction: true } : {}),
        targetEntryId,
        reason: c.reason,
        source: { missionId: mission.id, prUrl },
        status: "pending",
        createdAt: nowIso(),
        resolvedAt: null,
      };

      existing.push(proposal);
      created.push(proposal);
      seenKeys.add(c.key.toLowerCase());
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
    const problem = memoryProblem(p.text, { key: p.key });
    if (problem) bad("This proposal is not durable project memory (" + problem + "). Reject it, or add a rewritten entry manually.", 422);
    const scope = memoryScopes.get(p.targetScopeId);
    const duplicate = findDuplicateMemory({ scope, text: p.text, key: p.key, history: all, includePending: false, correction: p.correction === true });
    if (duplicate) bad("This proposal duplicates " + duplicate.kind + " memory. Reject the duplicate.", 409);

    let appliedItem = null;
    const author = { kind: "retro", name: "Mission Retro" };
    if (p.op === "supersede" && p.targetEntryId) {
      const res = memoryScopes.supersedeItem(p.targetScopeId, p.targetEntryId, {
        key: p.key,
        type: p.entryType,
        text: p.text,
        author,
        correction: p.correction === true,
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
        correction: p.correction === true,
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
        correction: p.correction === true,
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

  // Changes to existing memory requested through write_memory wait for the owner.
  function proposeChange(mission, { scopeId, key, text, entryType = null, why = "" }) {
    const scope = memoryScopes.get(scopeId);
    const problem = memoryProblem(text, { key });
    if (problem) bad("Memory lesson not saved: " + problem, 422);
    const all = load();
    const dup = findDuplicateMemory({ scope, text, key, history: all, correction: true });
    if (dup) bad("duplicate of " + dup.kind + " memory", 409);
    const match = (it) => it.type !== "check" && String(it.key || "").toLowerCase() === String(key).toLowerCase();
    const target = (scope.items || []).find((it) => (it.status || "active") === "active" && match(it))
      || [...(scope.items || [])].reverse().find((it) => it.status === "stale" && match(it));
    if (!target) bad("memory entry to correct was not found", 404);
    if (all.some((p) => p.status === "pending" && p.targetScopeId === scope.id && p.targetEntryId === target.id)) {
      bad("a change to this memory entry is already awaiting owner approval", 409);
    }
    if (all.filter((p) => p.missionId === mission.id && p.status === "pending").length >= MAX_PROPOSALS_PER_MISSION) {
      bad("this mission already has the maximum number of pending memory proposals", 409);
    }
    const type = ["fact", "rule", "contract", "decision", "gotcha", "handbook-step", "note"].includes(entryType) ? entryType : target.type;
    const proposal = {
      id: uid(),
      missionId: mission.id,
      missionTitle: mission.title || mission.id,
      projectId: (Array.isArray(mission.projectIds) && mission.projectIds[0]) || scope.projectId || null,
      targetScopeId: scope.id,
      targetScopeName: scope.name,
      op: ["decision", "contract"].includes(type) || target.status === "stale" ? "supersede" : "update",
      entryType: type,
      key: target.key,
      text,
      correction: true,
      targetEntryId: target.id,
      reason: typeof why === "string" && why.trim() ? why.trim().slice(0, 300) : "Correction of existing memory proposed by a mission",
      source: { missionId: mission.id, prUrl: missionPrUrl(mission) },
      status: "pending",
      createdAt: nowIso(),
      resolvedAt: null,
    };
    all.push(proposal);
    save();
    appendMemoryEvent({
      event: "retro_propose", scopeId: scope.id, entryId: target.id, key: proposal.key,
      actor: "retro", missionId: mission.id, detail: proposal.op + ":" + proposal.id,
    });
    return copy(proposal);
  }

  return { list, generateForMission, proposeChange, approve, reject };
}
