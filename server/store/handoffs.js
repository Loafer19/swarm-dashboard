// Cheap, defensive handoff list from activity, parent issues, and relations.

function asObj(details) {
  if (!details) return {};
  if (typeof details === "string") {
    try { return JSON.parse(details); } catch { return {}; }
  }
  if (typeof details === "object") return details;
  return {};
}

function field(row, camel, snake) {
  if (!row) return null;
  return row[camel] ?? row[snake] ?? null;
}

function agentIdOf(agent) {
  return agent?.id || null;
}

function reportsToOf(agent) {
  return agent?.reportsTo || agent?.reports_to || null;
}

export function deriveHandoffs({ activity, issues, agents, relations } = {}) {
  const out = [];
  const seen = new Set();
  const agentList = agents || [];
  const agentIds = new Set(agentList.map(agentIdOf).filter(Boolean));
  const byId = new Map(agentList.map((a) => [agentIdOf(a), a]));
  const issueById = new Map();
  for (const issue of issues || []) issueById.set(issue.id, issue);

  const push = (row) => {
    if (!row) return;
    const fromAgentId = row.fromAgentId || null;
    const toAgentId = row.toAgentId || null;
    if (!fromAgentId || !toAgentId || fromAgentId === toAgentId) return;
    if (agentIds.size && (!agentIds.has(fromAgentId) || !agentIds.has(toAgentId))) return;
    const issue = row.issueId ? issueById.get(row.issueId) : null;
    const kind = row.kind || "handoff";
    const at = row.at || null;
    const key = [fromAgentId, toAgentId, row.issueId || "", kind].join(":");
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      id: row.id || ("hof-" + (out.length + 1)),
      fromAgentId,
      toAgentId,
      issueId: issue?.id || row.issueId || null,
      issueIdentifier: issue?.identifier || row.issueIdentifier || null,
      title: issue?.title || row.title || "",
      kind,
      at,
    });
  };

  for (const row of activity || []) {
    const details = asObj(row.details);
    const action = String(row.action || "").toLowerCase();
    const interesting = /assign|delegat|handoff|subtask|review|creat/.test(action)
      || details.kind || details.fromAgentId || details.from_agent_id || details.previousAssigneeAgentId || details.previous_assignee_agent_id;
    if (!interesting) continue;
    const actorType = field(row, "actorType", "actor_type");
    const actorId = field(row, "actorId", "actor_id");
    const entityType = field(row, "entityType", "entity_type");
    const entityId = field(row, "entityId", "entity_id");
    const from = details.fromAgentId || details.from_agent_id || details.previousAssigneeAgentId || details.previous_assignee_agent_id
      || details.delegatedBy || details.createdByAgentId || (actorType === "agent" ? actorId : null);
    const issueId = details.issueId || details.issue_id || (entityType === "issue" ? entityId : null);
    const issue = issueId ? issueById.get(issueId) : null;
    const to = details.toAgentId || details.to_agent_id || details.assigneeAgentId || details.assignee_agent_id || details.assignee
      || issue?.assigneeAgentId || field(row, "agentId", "agent_id");
    let kind = "handoff";
    const hinted = String(details.kind || action);
    if (/delegat/.test(hinted)) kind = "delegation";
    else if (/review/.test(hinted)) kind = "review";
    else if (/subtask|child|creat/.test(hinted)) kind = "subtask";
    else if (/assign/.test(hinted)) kind = "delegation";
    push({
      id: "hof-act-" + (row.id || out.length),
      fromAgentId: from,
      toAgentId: to,
      issueId,
      issueIdentifier: details.identifier || details.issue || null,
      title: details.title || action,
      kind,
      at: field(row, "createdAt", "created_at"),
    });
  }

  for (const child of issues || []) {
    if (!child.parentId) continue;
    const parent = issueById.get(child.parentId);
    if (!parent?.assigneeAgentId || !child.assigneeAgentId) continue;
    if (parent.assigneeAgentId === child.assigneeAgentId) continue;
    const childAgent = byId.get(child.assigneeAgentId);
    let kind = "subtask";
    if (/review/i.test(child.title || "") || child.status === "in_review") kind = "review";
    else if (childAgent && reportsToOf(childAgent) === parent.assigneeAgentId) kind = "delegation";
    push({
      id: "hof-sub-" + child.id,
      fromAgentId: parent.assigneeAgentId,
      toAgentId: child.assigneeAgentId,
      issueId: child.id,
      kind,
      at: child.updatedAt || child.createdAt || null,
    });
  }

  for (const rel of relations || []) {
    const type = String(rel.type || "").toLowerCase();
    if (!/review|delegat|handoff|subtask/.test(type)) continue;
    const left = issueById.get(rel.issueId);
    const right = issueById.get(rel.relatedIssueId);
    if (!left?.assigneeAgentId || !right?.assigneeAgentId) continue;
    let kind = "handoff";
    if (/review/.test(type)) kind = "review";
    else if (/delegat/.test(type)) kind = "delegation";
    else if (/sub/.test(type)) kind = "subtask";
    push({
      id: "hof-rel-" + (rel.issueId || "") + "-" + (rel.relatedIssueId || ""),
      fromAgentId: left.assigneeAgentId,
      toAgentId: right.assigneeAgentId,
      issueId: right.id,
      kind,
      at: right.updatedAt || right.createdAt || null,
    });
  }

  return out.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0)).slice(0, 80);
}

export function mergeHandoffs(primary, extra) {
  const seen = new Set();
  const out = [];
  for (const row of [...(primary || []), ...(extra || [])]) {
    if (!row?.fromAgentId || !row?.toAgentId) continue;
    const key = [row.fromAgentId, row.toAgentId, row.issueId || "", row.kind || "handoff"].join(":");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0)).slice(0, 80);
}
