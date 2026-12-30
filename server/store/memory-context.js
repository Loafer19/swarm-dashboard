// Context budget assembly (Memory v1):
// - Strategy C (Supervisor): compact ~2k-token relevant context assembled by server.
// - Strategy B (Workers w/ tools): always-on rules + role handbook + contracts + short catalog (~3-4k tokens) + memory_search/memory_read tools.
// - Strategy A (Fallback w/o tools): always-on rules + role handbook + contracts + top-K full entries by BM25 under budget.
// Hidden entry metadata (timestamps, author, source, status, useCount, tags) is never injected into agent prompts.
import { fitSections } from "./prompt-cap.js";
import { mintMemoryReadToken, memoryApiBase } from "./memory-token.js";

const CHARS_PER_TOKEN = 4;

export function memoryBudgetConfig() {
  const supervisorTokens = Math.max(500, Number(process.env.SWARM_MEMORY_SUPERVISOR_BUDGET_TOKENS || 2000));
  const workerTokens = Math.max(1000, Number(process.env.SWARM_MEMORY_WORKER_BUDGET_TOKENS || 3500));
  const fallbackTopK = Math.max(3, Math.min(30, Number(process.env.SWARM_MEMORY_FALLBACK_TOP_K || 12)));
  return { supervisorTokens, workerTokens, fallbackTopK };
}

export function estimateTokens(text) {
  return Math.ceil(String(text || "").length / CHARS_PER_TOKEN);
}

// Extract likely file paths from a prompt/goal for domain-glob matching.
export function extractFileHints(text) {
  const s = String(text || "");
  const matches = s.match(/(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+|\b[a-zA-Z0-9_.-]+\.(?:js|jsx|ts|tsx|css|json|md|py|sh|sql)\b/g) || [];
  return [...new Set(matches)].slice(0, 40);
}

export function supportsMemoryTools(adapterMode, agent = null) {
  if (process.env.SWARM_MEMORY_FORCE_FALLBACK === "1") return false;
  if (agent && agent.supportsTools === false) return false;
  // localCli and paperclip agents have shell/tool access; demo adapter has no live tools.
  return adapterMode === "local" || adapterMode === "paperclip";
}

function activeItemsOf(scope) {
  return (scope?.items || []).filter((it) => (it.status || "active") === "active" && it.type !== "check");
}

function formatEntryLine(scope, it) {
  const prefix = it.type && it.type !== "fact" ? "[" + it.type + "] " : "";
  return "- " + prefix + (it.key ? it.key + ": " : "") + it.text;
}

function formatCatalogLine(scope, it) {
  const snippet = String(it.text || "").replace(/\s+/g, " ").slice(0, 76);
  const ellipsis = String(it.text || "").length > 76 ? "…" : "";
  return "- [" + it.id + "] (" + scope.id + "/" + (it.type || "fact") + ") " + it.key + " — " + snippet + ellipsis;
}

// Resolve accessible scopes for an actor (respecting topology links + dynamic role handbook + project bindings).
export function resolveActorScopes({ memoryScopes, describedMemories = null, mission = null, projects = null, role = null, textHint = "" }) {
  if (!memoryScopes) return [];
  const all = memoryScopes.list();
  const byId = new Map(all.map((s) => [s.id, s]));
  const result = new Map(); // scopeId -> { scope, access }

  const addScope = (id, access = "R") => {
    const sc = byId.get(id);
    if (!sc) return;
    const prev = result.get(sc.id);
    result.set(sc.id, { scope: sc, access: prev?.access === "RW" || access === "RW" ? "RW" : "R" });
  };

  if (Array.isArray(describedMemories) && describedMemories.length) {
    for (const mem of describedMemories) {
      if (mem.scopeType === "mission") continue;
      addScope(mem.scopeId, mem.access || "R");
    }
  } else {
    // No topology restriction: attach global + mission project scopes + matching domain scopes
    addScope("global", "R");
  }

  // Bind mission project scopes (single or multi-project from PR #21)
  if (mission?.projectScopeId) addScope(mission.projectScopeId, "R");
  if (projects && Array.isArray(mission?.projectIds)) {
    for (const pid of mission.projectIds) {
      try {
        const p = projects.get(pid);
        if (p?.memoryScopeId) addScope(p.memoryScopeId, "R");
      } catch {}
    }
  }

  // Dynamic workers receive their role handbook (and assigned topology node's role handbook when distinct)
  const roleList = Array.isArray(role) ? role : (role ? [role] : []);
  for (const r of roleList) {
    if (!r) continue;
    for (const hb of memoryScopes.getHandbooksForRole(r)) {
      addScope(hb.id, "R");
    }
  }

  // Domain scopes matched by file globs in mission goal / worker prompt
  const hints = extractFileHints(textHint || ((mission?.title || "") + " " + (mission?.goal || "")));
  if (hints.length) {
    for (const dom of memoryScopes.findMatchingDomainScopes(hints)) {
      addScope(dom.id, "R");
    }
  }

  return [...result.values()];
}

// Strategy C: Compact supervisor context (~2k tokens) assembled by server from relevant entries.
export function buildSupervisorMemoryContext({ memoryScopes, resolvedScopes, mission, budgetTokens = null }) {
  const cfg = memoryBudgetConfig();
  const limitTokens = budgetTokens || cfg.supervisorTokens;
  const maxChars = limitTokens * CHARS_PER_TOKEN;
  const allowedScopeIds = resolvedScopes.map((r) => r.scope.id);
  const accessById = new Map(resolvedScopes.map((r) => [r.scope.id, r.access]));

  if (!allowedScopeIds.length) {
    return { text: "", strategy: "C", estimatedTokens: 0, chars: 0, budgetTokens: limitTokens, allowedScopeIds: [], includedIds: [] };
  }

  const queryParts = [
    mission?.title || "",
    mission?.goal || "",
    ...(Array.isArray(mission?.blackboard?.decisions) ? mission.blackboard.decisions.slice(-4).map((x) => typeof x === "string" ? x : x.text || "") : []),
    ...(Array.isArray(mission?.blackboard?.contracts) ? mission.blackboard.contracts.slice(-4).map((x) => typeof x === "string" ? x : x.text || "") : []),
  ].join(" ");

  const ranked = memoryScopes.search({
    query: queryParts,
    allowedScopeIds,
    status: "active",
    limit: 30,
    includeMeta: false,
  });
  const rankOrder = new Map(ranked.results.map((r, i) => [r.entry.id, i]));

  const sections = [];
  const includedIds = [];

  // 1. High-priority rules & contracts
  const alwaysLines = ["MEMORY CONTEXT (Strategy C · compact supervisor view):"];
  const accessSummary = resolvedScopes.map((r) => r.scope.id + " [" + (r.access === "RW" ? "RW" : "R") + "]").join(", ");
  alwaysLines.push("Accessible scopes: " + accessSummary);
  sections.push({ lines: alwaysLines, priority: 100, keep: "head", minLines: 2 });

  const rulesAndContracts = [];
  const others = [];
  for (const { scope } of resolvedScopes) {
    for (const it of activeItemsOf(scope)) {
      const rec = { scope, item: it, rank: rankOrder.has(it.id) ? rankOrder.get(it.id) : 999 };
      if (it.type === "rule" || it.type === "contract" || scope.scopeType === "handbook") {
        rulesAndContracts.push(rec);
      } else {
        others.push(rec);
      }
    }
  }

  if (rulesAndContracts.length) {
    rulesAndContracts.sort((a, b) => a.rank - b.rank);
    const lines = ["Core rules & contracts:"];
    for (const rec of rulesAndContracts) {
      lines.push(formatEntryLine(rec.scope, rec.item) + " (" + rec.scope.id + ")");
      includedIds.push(rec.item.id);
    }
    sections.push({ lines, priority: 90, keep: "head", minLines: 2 });
  }

  if (others.length) {
    others.sort((a, b) => a.rank - b.rank);
    const lines = ["Relevant project & domain memory:"];
    for (const rec of others.slice(0, 18)) {
      lines.push(formatEntryLine(rec.scope, rec.item) + " (" + rec.scope.id + ")");
      includedIds.push(rec.item.id);
    }
    sections.push({ lines, priority: 70, keep: "head", minLines: 1 });
  }

  const rwScopes = resolvedScopes.filter((r) => r.access === "RW").map((r) => r.scope.id);
  if (rwScopes.length) {
    sections.push({
      lines: ["Writable scopes (via write_memory): " + rwScopes.join(", ") + ". Save only new, verified, self-contained knowledge that will help different future missions; keep progress and mission-specific instructions on the mission blackboard."],
      priority: 85,
      keep: "head",
      minLines: 1,
    });
  }

  const text = fitSections(sections, maxChars, "\n\n");
  return {
    text,
    strategy: "C",
    estimatedTokens: estimateTokens(text),
    chars: text.length,
    budgetTokens: limitTokens,
    allowedScopeIds,
    includedIds,
    rwScopes,
    accessById: Object.fromEntries(accessById),
  };
}

// Strategy B (workers w/ tools) with Strategy A fallback (top-K by BM25 when tools unavailable).
export function buildWorkerMemoryContext({
  memoryScopes,
  resolvedScopes,
  role = "coder",
  mission = null,
  taskPrompt = "",
  toolsAvailable = true,
  budgetTokens = null,
  topK = null,
  apiBaseUrl = null,
}) {
  const cfg = memoryBudgetConfig();
  const limitTokens = budgetTokens || cfg.workerTokens;
  const maxChars = limitTokens * CHARS_PER_TOKEN;
  const k = topK || cfg.fallbackTopK;
  const strategy = toolsAvailable ? "B" : "A";
  const allowedScopeIds = resolvedScopes.map((r) => r.scope.id);

  if (!allowedScopeIds.length) {
    return { text: "", strategy, estimatedTokens: 0, chars: 0, budgetTokens: limitTokens, allowedScopeIds: [], includedIds: [], catalogCount: 0 };
  }

  const alwaysRules = [];
  const handbookSteps = [];
  const contracts = [];
  const remaining = [];

  for (const { scope } of resolvedScopes) {
    for (const it of activeItemsOf(scope)) {
      const rec = { scope, item: it };
      if (scope.scopeType === "handbook") {
        handbookSteps.push(rec);
      } else if (it.type === "rule" && (scope.scopeType === "global" || scope.scopeType === "project" || scope.scopeType === "domain")) {
        alwaysRules.push(rec);
      } else if (it.type === "contract") {
        contracts.push(rec);
      } else {
        remaining.push(rec);
      }
    }
  }

  const sections = [];
  const includedIds = [];

  sections.push({
    lines: [
      "MEMORY CONTEXT (Strategy " + strategy + " · role=" + role + " · budget≈" + limitTokens + " tokens):",
      "Allowed scopes: " + resolvedScopes.map((r) => r.scope.id + " [" + r.access + "]").join(", "),
    ],
    priority: 100,
    keep: "head",
    minLines: 2,
  });

  if (alwaysRules.length) {
    const lines = ["ALWAYS-ON RULES:"];
    for (const r of alwaysRules) {
      lines.push(formatEntryLine(r.scope, r.item));
      includedIds.push(r.item.id);
    }
    sections.push({ lines, priority: 95, keep: "head", minLines: 2 });
  }

  if (handbookSteps.length) {
    const lines = ["ROLE HANDBOOK (" + role + "):"];
    for (const r of handbookSteps) {
      lines.push(formatEntryLine(r.scope, r.item));
      includedIds.push(r.item.id);
    }
    sections.push({ lines, priority: 92, keep: "head", minLines: 2 });
  }

  if (contracts.length) {
    const lines = ["ACTIVE CONTRACTS:"];
    for (const r of contracts) {
      lines.push(formatEntryLine(r.scope, r.item));
      includedIds.push(r.item.id);
    }
    sections.push({ lines, priority: 88, keep: "head", minLines: 2 });
  }

  let catalogCount = 0;
  if (strategy === "B") {
    // Strategy B: short catalog of remaining entries + memory_search / memory_read tool instructions
    if (remaining.length) {
      const lines = ["MEMORY CATALOG (use memory_read or memory_search to pull full entries):"];
      for (const r of remaining) {
        lines.push(formatCatalogLine(r.scope, r.item));
        catalogCount++;
      }
      sections.push({ lines, priority: 70, keep: "head", minLines: 2 });
    }
    const base = apiBaseUrl || memoryApiBase();
    const mParam = mission?.id ? "&missionId=" + encodeURIComponent(mission.id) : "";
    const rParam = role ? "&role=" + encodeURIComponent(role) : "";
    // Scoped run token for this mission: lets the worker pass the dashboard auth gate
    // without ever seeing DASHBOARD_PASSWORD. Read-only for memory; artifacts of this mission only.
    const token = mission?.id ? mintMemoryReadToken({ missionId: mission.id, role, kind: "worker" }) : null;
    const auth = token ? ' -H "Authorization: Bearer ' + token + '"' : "";
    sections.push({
      lines: [
        "MEMORY TOOLS (access filtered by topology" + (token ? "; run token scoped to this mission" : "") + "):",
        "- memory_search: curl -sS" + auth + ' "' + base + "/api/memory-scopes/search?q=<query>" + mParam + rParam + '"' + " (BM25 search across allowed scopes)",
        "- memory_read:   curl -sS" + auth + ' "' + base + "/api/memory-scopes/entries/<entryId>?1=1" + mParam + rParam + '"' + " (fetch full entry by id from catalog/search)",
      ],
      priority: 80,
      keep: "head",
      minLines: 3,
    });
  } else {
    // Strategy A fallback: inject top-K full entries by BM25 under the budget
    const query = [mission?.title || "", mission?.goal || "", taskPrompt || ""].join(" ");
    const remainingIds = new Set(remaining.map((r) => r.item.id));
    const searchRes = memoryScopes.search({
      query,
      allowedScopeIds,
      status: "active",
      limit: k * 2,
      includeMeta: false,
    });
    const picked = [];
    for (const hit of searchRes.results) {
      if (!remainingIds.has(hit.entry.id)) continue;
      picked.push(hit);
      if (picked.length >= k) break;
    }
    // If query had fewer hits than remaining, pad with first few remaining items
    if (picked.length < Math.min(k, remaining.length)) {
      const pickedSet = new Set(picked.map((p) => p.entry.id));
      for (const r of remaining) {
        if (pickedSet.has(r.item.id)) continue;
        picked.push({ scopeId: r.scope.id, entry: r.item, score: 0 });
        if (picked.length >= k) break;
      }
    }
    if (picked.length) {
      const lines = ["RELEVANT MEMORY (Strategy A BM25 fallback, top-" + picked.length + "):"];
      for (const p of picked) {
        lines.push("- [" + (p.entry.type || "fact") + "] " + p.entry.key + " (" + p.scopeId + "): " + p.entry.text);
        includedIds.push(p.entry.id);
      }
      sections.push({ lines, priority: 75, keep: "head", minLines: 2 });
    }
  }

  const text = fitSections(sections, maxChars, "\n\n");
  return {
    text,
    strategy,
    estimatedTokens: estimateTokens(text),
    chars: text.length,
    budgetTokens: limitTokens,
    allowedScopeIds,
    includedIds,
    catalogCount,
  };
}
