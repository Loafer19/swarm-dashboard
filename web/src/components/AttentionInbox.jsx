import React from "react";
import { ago } from "../App.jsx";
import { Btn, useAction } from "../views/CardsView.jsx";

function approvalText(a) {
  const p = a.payload || {};
  return p.summary || p.title || p.reason || a.type || "approval";
}

export default function AttentionInbox({ attention, state, onClose, setSelected, loadLogs }) {
  const { busy, msg, run } = useAction();
  const agentName = (id) => state.agents.find((a) => a.id === id)?.name || "agent";
  const groups = [
    { key: "approvals", label: "Approvals", items: attention?.approvals || [] },
    { key: "failed", label: "Failed runs", items: attention?.failedRuns || [] },
    { key: "blocked", label: "Blocked issues", items: attention?.blockedIssues || [] },
    { key: "errors", label: "Agents in error", items: attention?.errorAgents || [] },
  ];
  const empty = groups.every((g) => g.items.length === 0);

  const inspectRun = (r) => {
    setSelected({ kind: "run", id: r.id });
    loadLogs("?runs=" + encodeURIComponent(r.id));
    onClose();
  };

  return (
    <div className="fixed z-40 top-14 right-3 left-3 sm:left-auto sm:w-[400px] max-h-[min(72vh,640px)] overflow-y-auto scroll-thin glass p-3 shadow-2xl" style={{ background: "rgba(10,11,16,0.96)" }}>
      <div className="flex items-center justify-between mb-2">
        <div className="mono text-[10px] uppercase tracking-[0.22em] text-accent">Attention</div>
        <button onClick={onClose} className="text-white/50 hover:text-white leading-none">×</button>
      </div>
      {empty && <div className="text-sm text-white/40 py-4 text-center">All clear.</div>}
      {groups.map((g) => g.items.length === 0 ? null : (
        <section key={g.key} className="mb-3">
          <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-1.5">{g.label} · {g.items.length}</div>
          <div className="space-y-1.5">
            {g.key === "approvals" && g.items.map((a) => (
              <div key={a.id} className="bg-black/30 rounded-md px-2.5 py-2">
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
              <div key={r.id} className="bg-black/30 rounded-md px-2.5 py-2">
                <div className="text-xs"><span className="text-white/85">{agentName(r.agentId)}</span> <span className="mono text-accent/90">{r.issueIdentifier}</span></div>
                <div className="text-[11px] text-white/55 truncate">{r.issueTitle || r.error || "failed"}</div>
                <div className="mono text-[10px] text-red-300/80 truncate">{r.error || "failed"} · {ago(r.finishedAt || r.createdAt)}</div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={busy} onClick={() => run("retry", "/api/control/runs/" + r.id + "/retry")}>Retry</Btn>
                  <Btn disabled={busy} onClick={() => inspectRun(r)}>Inspect</Btn>
                </div>
              </div>
            ))}
            {g.key === "blocked" && g.items.map((i) => (
              <button key={i.id} onClick={() => { setSelected({ kind: "issue", id: i.id }); onClose(); }} className="w-full text-left bg-black/30 rounded-md px-2.5 py-2 hover:border-accent/40 border border-transparent">
                <div className="mono text-[10px] text-accent/90">{i.identifier} · {i.priority}</div>
                <div className="text-xs text-white/80">{i.title}</div>
                <div className="mono text-[10px] text-white/35">{agentName(i.assigneeAgentId)}</div>
              </button>
            ))}
            {g.key === "errors" && g.items.map((a) => (
              <button key={a.id} onClick={() => { setSelected({ kind: "agent", id: a.id }); onClose(); }} className="w-full text-left bg-black/30 rounded-md px-2.5 py-2 hover:border-accent/40 border border-transparent">
                <div className="text-xs text-red-300">{a.name}</div>
                <div className="text-[11px] text-white/50 truncate">{a.errorReason || a.status}</div>
              </button>
            ))}
          </div>
        </section>
      ))}
      {msg && <div className={"mono text-[10px] " + (msg.ok ? "text-green-300" : "text-red-300")}>{msg.text}</div>}
    </div>
  );
}
