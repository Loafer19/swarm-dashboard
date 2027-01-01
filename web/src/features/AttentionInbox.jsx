import React, { useState, useEffect } from "react";
import { BellRing, CheckCircle2 } from "lucide-react";
import { ago, fmtCost } from "../App.jsx";
import { Btn, StuckBadge, FailedBadge, useAction } from "../views/CardsView.jsx";
import { DrawerShell, EmptyState } from "../ui/index.js";
import { useCiGate, CiGateBadge, ciGateBlocks } from "../ui/CiGate.jsx";

function approvalText(a) {
  const p = a.payload || {};
  return p.summary || p.title || p.reason || a.type || "approval";
}


function MissionEscalationItem({ escItem, busy, run }) {
  const gate = useCiGate(escItem.missionId, true);
  const [confirm, setConfirm] = useState(false);
  const approve = () => {
    if (gate?.warn && !confirm) { setConfirm(true); return; }
    setConfirm(false);
    run("approve", "/api/missions/" + encodeURIComponent(escItem.missionId) + "/approve", { note: "Approved from Attention Inbox" });
  };
  return (
              <div className="inbox-card" data-inbox-mission={escItem.missionId}>
                <div className="flex items-center gap-1.5 text-xs min-w-0">
                  <span className="mono inbox-kicker status-waiting shrink-0">Supervisor</span>
                  <span className="text-white/90 font-medium truncate">{escItem.title}</span>
                </div>
                <div className="text-[11px] text-white/70 mt-0.5">{escItem.question}</div>
                <div className="mono text-[10px] text-white/40 mt-0.5">
                  Cycle {escItem.cycle}/{escItem.maxCycles} · waiting since {ago(escItem.since)} · ${Number(escItem.costUsd || 0).toFixed(2)}{escItem.budgetCapUsd ? " / $" + Number(escItem.budgetCapUsd).toFixed(2) : ""}
                </div>
                <CiGateBadge gate={gate} compact />
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={!!busy || ciGateBlocks(gate)} onClick={approve}>{busy === "approve" ? "…" : confirm ? "Approve anyway" : "Approve"}</Btn>
                  <Btn tone="danger" disabled={!!busy} onClick={() => run("reject", "/api/missions/" + encodeURIComponent(escItem.missionId) + "/reject", { reason: "Rejected from Attention Inbox" })}>{busy === "reject" ? "…" : "Reject"}</Btn>
                </div>
              </div>
  );
}

export default function AttentionInbox({ attention, state, filter = "all", onFilterChange, onClose, setSelected, loadLogs, container }) {
  const [activeFilter, setActiveFilter] = useState(filter || "all");
  useEffect(() => { setActiveFilter(filter || "all"); }, [filter]);
  const setFilter = (next) => { setActiveFilter(next); onFilterChange?.(next); };
  const { busy, msg, run } = useAction();
  const agentName = (id) => state.agents.find((a) => a.id === id)?.name || "agent";
  const groups = [
    { key: "stuck", label: "Stuck", items: attention?.stuckRuns || [] },
    { key: "missions", label: "Mission escalations", items: attention?.missionEscalations || [] },
    { key: "gates", label: "Playbook gates", items: attention?.playbookGates || [] },
    { key: "triggerApprovals", label: "Trigger approvals", items: attention?.triggerApprovals || [] },
    { key: "approvals", label: "Approvals", items: attention?.approvals || [] },
    { key: "checkSuggestions", label: "Check suggestions", items: attention?.checkSuggestions || [] },
    { key: "failed", label: "Failed runs", items: attention?.failedRuns || [] },
    { key: "blocked", label: "Blocked issues", items: attention?.blockedIssues || [] },
    { key: "errors", label: "Agents in error", items: attention?.errorAgents || [] },
    { key: "budget", label: "Budgets", items: attention?.budgetAlerts || [] },
  ];
  const visibleGroups = groups.filter((g) => {
    if (activeFilter === "attention") return ["approvals", "gates", "missions", "checkSuggestions", "triggerApprovals"].includes(g.key);
    if (activeFilter === "failed") return ["stuck", "failed", "errors"].includes(g.key);
    return true;
  });
  const totalCount = groups.reduce((acc, g) => acc + g.items.length, 0);
  const empty = visibleGroups.every((g) => g.items.length === 0);

  const inspectRun = (r) => {
    setSelected({ kind: "run", id: r.id });
    loadLogs("?runs=" + encodeURIComponent(r.id));
    onClose();
  };

  return (
    <DrawerShell
      open
      onClose={onClose}
      icon={<BellRing size={16} strokeWidth={1.75} />}
      title="Inbox"
      subtitle="Approvals, stuck runs, and failures that need you"
      badge={totalCount > 0 ? totalCount : null}
      label="Attention inbox"
      size="md"
      container={container}
      tabs={
        <div className="seg" role="tablist" aria-label="Inbox filter">
          {[["all", "All"], ["attention", "Attention"], ["failed", "Failed / Stuck"]].map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={activeFilter === id} data-on={activeFilter === id ? "1" : "0"} onClick={() => setFilter(id)}>{label}</button>
          ))}
        </div>
      }
    >
      {empty && <EmptyState icon={CheckCircle2} title={activeFilter === "all" ? "All clear" : "Nothing in this filter"} />}
      {visibleGroups.map((g) => g.items.length === 0 ? null : (
        <section key={g.key} className="mb-3">
          <div className="drawer-section-title">{g.label} · {g.items.length}</div>
          <div className="space-y-1.5">
            {g.key === "stuck" && g.items.map((r) => (
              <div key={r.id} className="inbox-card">
                <div className="flex items-center gap-1.5 text-xs"><StuckBadge minutes={r.stuckMinutes} /><span className="text-white/85">{agentName(r.agentId)}</span> <span className="mono text-accent/90">{r.issueIdentifier}</span></div>
                <div className="text-[11px] text-white/55 truncate" title={r.issueTitle || ""}>{r.issueTitle || "no recent output"}</div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="danger" disabled={!!busy} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(r.id) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>
                  <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(r.id) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>
                  <Btn disabled={!!busy} onClick={() => inspectRun(r)}>Inspect</Btn>
                </div>
              </div>
            ))}
            {g.key === "missions" && g.items.map((escItem) => (
              <MissionEscalationItem key={escItem.missionId} escItem={escItem} busy={busy} run={run} />
            ))}
            {g.key === "gates" && g.items.map((gate) => {
              const runId = gate.runId || String(gate.id || "").split(":")[0];
              const stepId = gate.stepId || gate.nodeId || null;
              const body = stepId ? { stepId } : {};
              return (
              <div key={gate.id} className="inbox-card" data-playbook-gate={gate.id}>
                <div className="text-xs text-white/85"><span className="mono text-accent/90">{gate.playbookName}</span> · step {gate.stepIndex + 1}/{gate.stepCount} {gate.stepLabel}{gate.reason === "push" ? " (approve before push)" : ""}</div>
                <div className="text-[11px] text-white/55 truncate" title={gate.task || ""}>{gate.task}</div>
                <div className="mono text-[10px] text-white/35 mt-0.5">waiting since {ago(gate.since)}{gate.agentName ? " · " + gate.agentName : ""} · ${Number(gate.costUsd || 0).toFixed(2)}{gate.budgetCapUsd ? " / $" + Number(gate.budgetCapUsd).toFixed(2) : ""}</div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={!!busy} onClick={() => run("approve", "/api/playbook-runs/" + encodeURIComponent(runId) + "/approve", body)}>{busy === "approve" ? "…" : "Approve"}</Btn>
                  <Btn tone="danger" disabled={!!busy} onClick={() => run("reject", "/api/playbook-runs/" + encodeURIComponent(runId) + "/reject", body)}>{busy === "reject" ? "…" : "Reject"}</Btn>
                </div>
              </div>
              );
            })}
            {g.key === "triggerApprovals" && g.items.map((tr) => {
              const base = "/api/triggers/" + encodeURIComponent(tr.triggerId) + "/runs/" + encodeURIComponent(tr.id);
              return (
              <div key={tr.id} className="inbox-card" data-inbox-trigger-approval={tr.id}>
                <div className="flex items-center gap-1.5 text-xs min-w-0">
                  <span className="mono inbox-kicker status-waiting shrink-0">Trigger</span>
                  <span className="text-white/90 font-medium truncate" title={tr.triggerName}>{tr.triggerName}</span>
                </div>
                {tr.title && <div className="text-[11px] text-white/80 mt-0.5 truncate" title={tr.title}>{tr.title}</div>}
                <div className="text-[11px] text-white/55 line-clamp-2" title={tr.summary || ""}>{tr.summary}</div>
                <div className="mono text-[10px] text-white/40 mt-0.5">
                  {tr.kind} · waiting since {ago(tr.since)}{tr.expiresAt ? " · expires " + new Date(tr.expiresAt).toLocaleString("uk-UA", { timeZone: "Europe/Kiev", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : ""}
                </div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={!!busy} onClick={() => run("approve-" + tr.id, base + "/approve", {})}>{busy === "approve-" + tr.id ? "…" : "Approve"}</Btn>
                  <Btn tone="danger" disabled={!!busy} onClick={() => run("reject-" + tr.id, base + "/reject", {})}>{busy === "reject-" + tr.id ? "…" : "Reject"}</Btn>
                </div>
              </div>
              );
            })}
            {g.key === "checkSuggestions" && g.items.map((sg) => (
              <div key={sg.id} className="inbox-card mchk-suggestion" data-inbox-check-suggestion={sg.id}>
                <div className="flex items-center gap-1.5 text-xs min-w-0">
                  <span className="mchk-sug-count mono" title="Reviews that requested changes for this reason">×{sg.count}</span>
                  <span className="text-white/90 flex-1">{sg.text}</span>
                </div>
                <div className="mono text-[10px] text-white/45 mt-1 truncate" title={sg.example || ""}>
                  → {sg.targetScopeName || sg.targetScopeId} · {sg.reasonLabel} · {ago(sg.createdAt)}
                </div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={!!busy} onClick={() => run("accept-" + sg.id, "/api/memory-checks/suggestions/" + encodeURIComponent(sg.id) + "/accept", {})}>{busy === "accept-" + sg.id ? "…" : "Add check"}</Btn>
                  <Btn tone="danger" disabled={!!busy} onClick={() => run("reject-" + sg.id, "/api/memory-checks/suggestions/" + encodeURIComponent(sg.id) + "/reject", {})}>{busy === "reject-" + sg.id ? "…" : "Reject"}</Btn>
                </div>
              </div>
            ))}
            {g.key === "approvals" && g.items.map((a) => (
              <div key={a.id} className="inbox-card">
                <div className="text-xs text-white/85">{approvalText(a)}</div>
                <div className="mono text-[10px] text-white/35 mt-0.5">{a.type} · {agentName(a.agentId)} · {ago(a.createdAt)}</div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={busy} onClick={() => run("approve", "/api/control/approvals/" + a.id + "/approve", { decisionNote: "Approved from Swarm dashboard" })}>Approve</Btn>
                  <Btn tone="danger" disabled={busy} onClick={() => run("reject", "/api/control/approvals/" + a.id + "/reject", { decisionNote: "Rejected from Swarm dashboard" })}>Reject</Btn>
                  {a.agentId && <Btn disabled={busy} onClick={() => { setSelected({ kind: "agent", id: a.agentId }); onClose(); }}>Inspect</Btn>}
                </div>
              </div>
            ))}
            {g.key === "failed" && g.items.map((r) => (
              <div key={r.id} className="inbox-card">
                <div className="flex items-center gap-1.5 text-xs"><FailedBadge /><span className="text-white/85">{agentName(r.agentId)}</span> <span className="mono text-accent/90">{r.issueIdentifier}</span></div>
                <div className="text-[11px] text-white/55 truncate" title={r.issueTitle || r.error || ""}>{r.issueTitle || r.error || "failed"}</div>
                <div className="mono inbox-kicker status-failed truncate">{r.error || "failed"} · {ago(r.finishedAt || r.createdAt)}</div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(r.id) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>
                  <Btn disabled={!!busy} onClick={() => inspectRun(r)}>Inspect</Btn>
                </div>
              </div>
            ))}
            {g.key === "blocked" && g.items.map((i) => (
              <button key={i.id} type="button" title={i.title} onClick={() => { setSelected({ kind: "issue", id: i.id }); onClose(); }} className="inbox-card inbox-card-btn">
                <div className="mono text-[10px] text-accent/90">{i.identifier} · {i.priority}</div>
                <div className="text-xs text-white/80 truncate">{i.title}</div>
                <div className="mono text-[10px] text-white/35">{agentName(i.assigneeAgentId)}</div>
              </button>
            ))}
            {g.key === "budget" && g.items.map((a) => (
              <button key={a.id} type="button" onClick={() => { setSelected({ kind: "agent", id: a.id }); onClose(); }} className="inbox-card inbox-card-btn">
                <div className="flex items-center gap-2 text-xs min-w-0"><span className={"truncate " + (a.level === "over" ? "status-failed" : "status-waiting")}>{a.name}</span><span className="mono inbox-kicker shrink-0">{a.level} · {Math.round(a.pct || 0)}%</span></div>
                <div className="mono text-[10px] text-white/40">today {fmtCost(a.spentTodayCents)}{a.dailyUsd != null ? " / $" + Number(a.dailyUsd).toFixed(2) : ""} · month {fmtCost(a.spentMonthCents)}{a.monthlyUsd != null ? " / $" + Number(a.monthlyUsd).toFixed(2) : ""}</div>
              </button>
            ))}
            {g.key === "errors" && g.items.map((a) => (
              <button key={a.id} type="button" onClick={() => { setSelected({ kind: "agent", id: a.id }); onClose(); }} className="inbox-card inbox-card-btn">
                <div className="text-xs status-failed truncate">{a.name}</div>
                <div className="text-[11px] text-white/50 truncate" title={a.errorReason || a.status}>{a.errorReason || a.status}</div>
              </button>
            ))}
          </div>
        </section>
      ))}
      {msg && <div className={"mono inbox-kicker " + (msg.ok ? "status-done" : "status-failed")} role="status">{msg.text}</div>}
    </DrawerShell>
  );
}
