// Client shape for project.rules. Empty allow-lists mean unrestricted.
// The server normalizes the same object on save.

import { nodeDisplayName, nodeStatusLabel } from "../features/workerNodes.js";

export const CLI_VALUES = ["grok", "claude", "codex"];
export const NODE_SEG_MAX = 6;

export function emptyRulesForm() {
  return {
    budgetCapUsd: "",
    allowedNodes: [],
    allowedClis: [],
    branchRules: [],
    commitAuthorName: "",
    commitAuthorEmail: "",
    prDraftByDefault: false,
    conventions: "",
  };
}

function uniqueStrings(list, map) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const text = map(raw);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function budgetToField(value) {
  if (value == null || value === "") return "";
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : "";
}

export function rulesFromProject(project) {
  const rules = project?.rules;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return emptyRulesForm();
  return {
    budgetCapUsd: budgetToField(rules.budgetCapUsd),
    allowedNodes: uniqueStrings(rules.allowedNodes, (raw) => String(raw ?? "").trim()),
    allowedClis: uniqueStrings(rules.allowedClis, (raw) => {
      const cli = String(raw ?? "").trim().toLowerCase();
      return CLI_VALUES.includes(cli) ? cli : "";
    }),
    branchRules: Array.isArray(rules.branchRules)
      ? rules.branchRules.filter((row) => row && typeof row === "object").map((row) => ({
        glob: String(row.glob ?? ""),
        baseBranch: String(row.baseBranch ?? ""),
      }))
      : [],
    commitAuthorName: String(rules.commitAuthorName ?? ""),
    commitAuthorEmail: String(rules.commitAuthorEmail ?? ""),
    prDraftByDefault: rules.prDraftByDefault === true,
    conventions: String(rules.conventions ?? ""),
  };
}

export function branchRowError(row) {
  const glob = String(row?.glob ?? "").trim();
  const base = String(row?.baseBranch ?? "").trim();
  if (glob && !base) return { base: "Add a base branch" };
  if (!glob && base) return { path: "Add a path" };
  return null;
}

export function rulesFieldErrors(form) {
  const errors = {};
  const budgetRaw = String(form?.budgetCapUsd ?? "").trim();
  if (budgetRaw !== "") {
    const n = Number(budgetRaw);
    if (!Number.isFinite(n) || n < 0) errors.budget = "Use 0 or more";
  }
  const email = String(form?.commitAuthorEmail ?? "").trim();
  if (email && !email.includes("@")) errors.email = "Enter an email address";
  if ((form?.branchRules || []).some((row) => branchRowError(row))) errors.branch = "Add both a path and a base branch";
  return errors;
}

export function rulesPayload(form) {
  const budgetRaw = String(form?.budgetCapUsd ?? "").trim();
  let budgetCapUsd = null;
  if (budgetRaw !== "") {
    const n = Number(budgetRaw);
    if (Number.isFinite(n) && n >= 0) budgetCapUsd = n;
  }
  const allowedClis = uniqueStrings(form?.allowedClis, (raw) => {
    const cli = String(raw ?? "").trim().toLowerCase();
    return CLI_VALUES.includes(cli) ? cli : "";
  }).sort((a, b) => CLI_VALUES.indexOf(a) - CLI_VALUES.indexOf(b));
  const branchRules = [];
  for (const row of form?.branchRules || []) {
    const glob = String(row?.glob ?? "").trim();
    const baseBranch = String(row?.baseBranch ?? "").trim();
    if (!glob || !baseBranch) continue;
    branchRules.push({ glob, baseBranch });
  }
  return {
    budgetCapUsd,
    allowedNodes: uniqueStrings(form?.allowedNodes, (raw) => String(raw ?? "").trim()),
    allowedClis,
    branchRules,
    commitAuthorName: String(form?.commitAuthorName ?? "").trim(),
    commitAuthorEmail: String(form?.commitAuthorEmail ?? "").trim(),
    prDraftByDefault: form?.prDraftByDefault === true,
    conventions: String(form?.conventions ?? "").trim(),
  };
}

export function toggleInOrder(list, value, order) {
  const current = new Set((list || []).map((item) => String(item)));
  if (current.has(value)) current.delete(value);
  else current.add(value);
  if (Array.isArray(order) && order.length) return order.filter((item) => current.has(item));
  const next = [];
  for (const item of list || []) {
    const id = String(item);
    if (current.has(id) && !next.includes(id)) next.push(id);
  }
  if (current.has(value) && !next.includes(value)) next.push(value);
  return next;
}

export function ruleNodeChoices(nodes, selectedIds = []) {
  const options = [];
  const seen = new Set();
  for (const node of nodes || []) {
    const id = node?.id == null ? "" : String(node.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = nodeDisplayName(node);
    options.push({ value: id, label, tooltip: label + " is " + nodeStatusLabel(node) });
  }
  for (const raw of selectedIds) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = id === "local" ? "Local (Hub)" : id;
    options.push({ value: id, label, tooltip: label });
  }
  return options;
}
