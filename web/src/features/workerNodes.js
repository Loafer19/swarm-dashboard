// Shared shaping for GET /api/workers. The connect command is shown only when it
// keeps the literal $SWARM_WORKER_TOKEN placeholder and does not embed a real token.

export const WORKERS_POLL_MS = 5000;
const PLACEHOLDER = "$SWARM_WORKER_TOKEN";

export function isNodeOnline(node) {
  return String(node?.status || "").trim().toLowerCase() === "online";
}

export function nodeStatusLabel(node) {
  return isNodeOnline(node) ? "online" : "offline";
}

export function textList(value) {
  const list = Array.isArray(value) ? value : value == null || value === "" ? [] : [value];
  const out = [];
  for (const item of list) {
    if (item == null || item === "") continue;
    if (typeof item === "string" || typeof item === "number") {
      const text = String(item).trim();
      if (text) out.push(text);
      continue;
    }
    if (typeof item === "object") {
      const text = String(item.name || item.id || item.path || item.bin || item.cmd || "").trim();
      if (text) out.push(text);
    }
  }
  return out;
}

export function slotCounts(node) {
  const active = Number(node?.activeRuns);
  const max = Number(node?.maxSlots);
  return {
    active: Number.isFinite(active) ? Math.max(0, Math.round(active)) : 0,
    max: Number.isFinite(max) ? Math.max(0, Math.round(max)) : 0,
  };
}

export function nodeDisplayName(node) {
  const name = String(node?.name || "").trim();
  if (name) return name;
  if (String(node?.id || "") === "local") return "Local (Hub)";
  return String(node?.id || "Node");
}

// Auto first, then one option per node. id "local" is always labeled Local (Hub).
export function targetNodeOptions(nodes) {
  const options = [{ value: "auto", label: "Auto" }];
  const seen = new Set(["auto"]);
  for (const node of nodes || []) {
    const id = node?.id == null ? "" : String(node.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (id === "local") options.push({ value: "local", label: "Local (Hub)" });
    else options.push({ value: id, label: nodeDisplayName(node) + " · " + nodeStatusLabel(node) });
  }
  return options;
}

function assignedSecrets(line) {
  const re = /(?:SWARM_WORKER_TOKEN=|[?&]token=|bearer\s+)(?:"([^"]*)"|'([^']*)'|([^\s"'&]+))/gi;
  const values = [];
  let match;
  while ((match = re.exec(line))) values.push(match[1] ?? match[2] ?? match[3] ?? "");
  return values;
}

export function safeConnectCommand(raw) {
  const line = String(raw ?? "")
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean) || "";
  if (!line.includes(PLACEHOLDER)) return "";
  const secrets = assignedSecrets(line);
  if (secrets.some((value) => value !== PLACEHOLDER)) return "";
  return line;
}
