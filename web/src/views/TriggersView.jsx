import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle, Clock, Cpu, ExternalLink, History, PauseCircle, Pencil,
  Play, Plus, Search, Webhook, Workflow, Zap,
} from "lucide-react";
import { api } from "../api.js";
import { onWsMessage } from "../wsBus.js";
import { Badge, Button, ConfirmDeleteButton, Input, Toggle } from "../ui/index.js";
import { pushToast } from "../toast.js";
import TriggerEditor from "./TriggerEditor.jsx";

const KIND_META = {
  cron: { label: "Cron", icon: Clock },
  webhook: { label: "Webhook", icon: Webhook },
  event: { label: "Event", icon: Zap },
};

function statusVariant(status) {
  if (status === "fired") return "running";
  if (status === "queued") return "idle";
  if (status === "skipped") return "paused";
  return "error";
}

function formatKyiv(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("uk-UA", {
      timeZone: "Europe/Kiev",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export default function TriggersView({
  editId = null,
  onEditChange,
  onOpenMission,
  onOpenPipelineRun,
}) {
  const [triggers, setTriggers] = useState([]);
  const [recentRuns, setRecentRuns] = useState([]);
  const [paused, setPaused] = useState(false);
  const [envPaused, setEnvPaused] = useState(false);
  const [publicUrl, setPublicUrl] = useState("");
  const [projects, setProjects] = useState([]);
  const [topologies, setTopologies] = useState([]);
  const [playbooks, setPlaybooks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [kindFilter, setKindFilter] = useState("all");
  const [editorTab, setEditorTab] = useState("config");
  const [firingId, setFiringId] = useState(null);

  const loadAll = useCallback(async () => {
    try {
      const [tRes, pRes, topRes, pbRes] = await Promise.all([
        api("/api/triggers"),
        api("/api/projects").catch(() => ({ projects: [] })),
        api("/api/topologies").catch(() => ({ topologies: [] })),
        api("/api/playbooks").catch(() => ({ playbooks: [] })),
      ]);
      setTriggers(Array.isArray(tRes.triggers) ? tRes.triggers : []);
      setRecentRuns(Array.isArray(tRes.recentRuns) ? tRes.recentRuns : []);
      setPaused(Boolean(tRes.paused));
      setEnvPaused(Boolean(tRes.envPaused));
      setPublicUrl(tRes.publicUrl || "");
      setProjects(Array.isArray(pRes.projects) ? pRes.projects : (Array.isArray(pRes) ? pRes : []));
      setTopologies(Array.isArray(topRes.topologies) ? topRes.topologies : (Array.isArray(topRes) ? topRes : []));
      setPlaybooks(Array.isArray(pbRes.playbooks) ? pbRes.playbooks : (Array.isArray(pbRes) ? pbRes : []));
      setErr("");
    } catch (e) {
      setErr(e.message || "Failed to load triggers");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);

  useEffect(() => onWsMessage((msg) => {
    if (!msg) return;
    if (
      msg.type === "trigger" ||
      msg.type === "trigger_deleted" ||
      msg.type === "trigger_run" ||
      msg.type === "triggers_settings" ||
      msg.type === "sync_reset" ||
      (msg.type === "sync_replay" && msg.entity === "trigger")
    ) {
      loadAll();
    }
  }), [loadAll]);

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p.name || p.id])), [projects]);
  const playbookMap = useMemo(() => new Map(playbooks.map((p) => [p.id, p.name || p.id])), [playbooks]);

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    return triggers.filter((t) => {
      if (kindFilter !== "all" && t.kind !== kindFilter) return false;
      if (!query) return true;
      const hay = [
        t.name,
        t.kind,
        t.cron?.expr,
        t.cronHuman,
        t.target?.missionTemplate?.title,
        t.target?.missionTemplate?.goal,
        playbookMap.get(t.target?.playbookId),
      ].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(query);
    });
  }, [triggers, kindFilter, q, playbookMap]);

  const togglePauseAll = async (nextPaused) => {
    try {
      const res = await api("/api/triggers/settings", {
        method: "PUT",
        body: JSON.stringify({ paused: nextPaused }),
      });
      setPaused(Boolean(res.paused));
      pushToast({ ok: true, text: res.paused ? "All triggers paused" : "Triggers resumed" });
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Failed to update setting" });
    }
  };

  const toggleOne = async (t, nextEnabled) => {
    try {
      await api("/api/triggers/" + encodeURIComponent(t.id), {
        method: "PUT",
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      loadAll();
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Failed to toggle trigger" });
    }
  };

  const fireNow = async (t) => {
    setFiringId(t.id);
    try {
      const res = await api("/api/triggers/" + encodeURIComponent(t.id) + "/fire", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const st = res.run?.status || "fired";
      pushToast({ ok: st === "fired", text: st === "fired" ? "Fired " + t.name : "Result: " + st });
      loadAll();
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Fire failed" });
    } finally {
      setFiringId(null);
    }
  };

  const removeOne = async (t) => {
    try {
      await api("/api/triggers/" + encodeURIComponent(t.id), { method: "DELETE" });
      pushToast({ ok: true, text: "Deleted " + t.name });
      loadAll();
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Delete failed" });
    }
  };

  if (editId) {
    return (
      <TriggerEditor
        triggerId={editId}
        initialTab={editorTab}
        publicUrl={publicUrl}
        allTriggers={triggers}
        projects={projects}
        topologies={topologies}
        playbooks={playbooks}
        onBack={() => { setEditorTab("config"); onEditChange?.(null); }}
        onSaved={(saved) => {
          loadAll();
          if (editId === "new" && saved?.id) onEditChange?.(saved.id);
        }}
        onOpenMission={onOpenMission}
        onOpenPipelineRun={onOpenPipelineRun}
      />
    );
  }

  return (
    <div className="p-3 sm:p-5 max-w-6xl mx-auto space-y-4" data-triggers-view="1">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold flex items-center gap-2">
            <Zap size={18} className="text-accent" /> Triggers
          </h1>
          <p className="text-xs text-white/50 mt-0.5">
            Schedule missions on cron, accept signed webhooks, or chain runs on internal events.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="glass px-2.5 py-1.5 flex items-center gap-2">
            <PauseCircle size={13} className={paused ? "text-amber-400" : "text-white/45"} />
            <span className="mono text-[11px] text-white/75">{paused ? "Paused" : "Active"}</span>
            <Toggle
              checked={!paused}
              disabled={envPaused}
              onCheckedChange={(active) => togglePauseAll(!active)}
              ariaLabel="Global triggers active"
            />
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={() => { setEditorTab("config"); onEditChange?.("new"); }}
            data-action="new-trigger"
          >
            <Plus size={14} /> New trigger
          </Button>
        </div>
      </div>

      {paused && (
        <div className="glass p-3 border border-amber-400/40 bg-amber-400/5 text-amber-200 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0 text-amber-400" />
            <span>
              {envPaused
                ? "All triggers are paused via environment variable SWARM_TRIGGERS_PAUSED=1."
                : "Global kill switch is ON — scheduled, webhook, and event triggers will be skipped until resumed."}
            </span>
          </div>
          {!envPaused && (
            <Button variant="secondary" size="sm" onClick={() => togglePauseAll(false)}>
              Resume triggers
            </Button>
          )}
        </div>
      )}

      {/* Search + kind filters */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-white/40 pointer-events-none" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search triggers…"
            style={{ paddingLeft: "2rem" }}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: "all", label: "All (" + triggers.length + ")" },
            { id: "cron", label: "Cron" },
            { id: "webhook", label: "Webhook" },
            { id: "event", label: "Event" },
          ].map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setKindFilter(f.id)}
              className={
                "px-2.5 py-1 rounded-md text-xs mono border transition-colors " +
                (kindFilter === f.id
                  ? "border-accent bg-accent/15 text-accent"
                  : "border-white/10 bg-white/[0.02] text-white/60 hover:text-white")
              }
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {err && <div className="glass p-3 text-xs text-red-300 border border-red-500/40">{err}</div>}

      {/* Trigger list */}
      {loading ? (
        <div className="glass p-6 mono text-xs text-white/50">Loading triggers…</div>
      ) : !filtered.length ? (
        <div className="glass p-8 text-center space-y-3">
          <Zap size={24} className="mx-auto text-white/30" />
          <div className="text-sm font-medium text-white/80">
            {triggers.length ? "No triggers match your filter" : "No triggers yet"}
          </div>
          <p className="text-xs text-white/45 max-w-md mx-auto">
            Create a cron schedule, a GitHub/Sentry webhook, or an event chain that fires a playbook when a mission finishes.
          </p>
          {!triggers.length && (
            <Button variant="primary" size="sm" onClick={() => { setEditorTab("config"); onEditChange?.("new"); }}>
              <Plus size={14} /> Create first trigger
            </Button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {filtered.map((t) => {
            const meta = KIND_META[t.kind] || KIND_META.cron;
            const Icon = meta.icon;
            const targetLabel = t.target?.type === "playbook"
              ? "Playbook · " + (playbookMap.get(t.target.playbookId) || t.target.playbookId)
              : "Mission" + (t.target?.missionTemplate?.projectId ? " · " + (projectMap.get(t.target.missionTemplate.projectId) || t.target.missionTemplate.projectId) : "");
            const summaryLine = t.kind === "cron"
              ? (t.cronHuman || t.cron?.expr || "")
              : t.kind === "webhook"
              ? ("POST /api/hooks/" + t.id + (t.webhook?.filter?.headerEvent ? " · event=" + t.webhook.filter.headerEvent : ""))
              : ((t.event?.eventTypes || []).join(", "));

            return (
              <div key={t.id} className="glass p-3.5 sm:p-4 space-y-2.5" data-trigger-card={t.id}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="pt-0.5">
                      <Toggle
                        checked={Boolean(t.enabled)}
                        onCheckedChange={(v) => toggleOne(t, v)}
                        ariaLabel={"Toggle " + t.name}
                      />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => { setEditorTab("config"); onEditChange?.(t.id); }}
                          className="text-sm font-semibold text-left hover:text-accent transition-colors truncate"
                        >
                          {t.name}
                        </button>
                        <span className="inline-flex items-center gap-1 mono text-[10px] px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-white/75">
                          <Icon size={11} className="text-accent" /> {meta.label}
                        </span>
                        <span className="inline-flex items-center gap-1 mono text-[10px] px-1.5 py-0.5 rounded bg-white/5 text-white/65">
                          {t.target?.type === "playbook" ? <Workflow size={11} /> : <Cpu size={11} />}
                          {targetLabel}
                        </span>
                      </div>
                      <div className="mono text-[11px] text-white/55 mt-1 break-all">{summaryLine}</div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => fireNow(t)}
                      disabled={firingId === t.id}
                      data-action="fire"
                    >
                      <Play size={12} /> {firingId === t.id ? "Firing…" : "Fire now"}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => { setEditorTab("runs"); onEditChange?.(t.id); }}
                      title="Run history"
                    >
                      <History size={13} /> Runs
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => { setEditorTab("config"); onEditChange?.(t.id); }}
                      title="Edit trigger"
                    >
                      <Pencil size={13} /> Edit
                    </Button>
                    <ConfirmDeleteButton onConfirm={() => removeOne(t)} iconOnly tooltip="Delete trigger" />
                  </div>
                </div>

                {/* Footer metadata row */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-2 border-t border-white/10 mono text-[11px] text-white/55">
                  {t.kind === "cron" && (
                    <span>Next: <strong className="text-white/80 font-normal">{t.nextRuns?.[0]?.local || "—"}</strong></span>
                  )}
                  <span>Fires: <strong className="text-white/80 font-normal">{t.fireCount || 0}</strong></span>
                  <span>Policy: <strong className="text-white/80 font-normal">{t.concurrency || "skip"}</strong>{t.cooldownSec ? ` · ${t.cooldownSec}s cooldown` : ""}</span>
                  {t.lastResult && (
                    <span className="inline-flex items-center gap-1.5">
                      Last:
                      <Badge variant={statusVariant(t.lastResult.status)} dot>{t.lastResult.status}</Badge>
                      <span>{formatKyiv(t.lastResult.at)}</span>
                      {t.lastResult.missionId && (
                        <button
                          type="button"
                          onClick={() => onOpenMission?.(t.lastResult.missionId)}
                          className="text-accent hover:underline inline-flex items-center gap-0.5"
                        >
                          mission <ExternalLink size={10} />
                        </button>
                      )}
                      {t.lastResult.pipelineRunId && (
                        <button
                          type="button"
                          onClick={() => onOpenPipelineRun?.(t.lastResult.pipelineRunId)}
                          className="text-accent hover:underline inline-flex items-center gap-0.5"
                        >
                          run <ExternalLink size={10} />
                        </button>
                      )}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Recent fires across all triggers */}
      {recentRuns.length > 0 && (
        <section className="glass p-4 space-y-2.5" data-recent-runs="1">
          <div className="mono text-[10px] uppercase tracking-[0.2em] text-accent">Recent Fires</div>
          <div className="space-y-1.5">
            {recentRuns.slice(0, 10).map((r) => (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5 border-b border-white/5 last:border-b-0 text-xs">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <Badge variant={statusVariant(r.status)} dot>{r.status}</Badge>
                  <span className="font-medium truncate">{r.triggerName || r.triggerId}</span>
                  <span className="mono text-[10px] text-white/45">{r.kind}</span>
                  {r.reason && <span className="text-[11px] text-amber-300/85 truncate">{r.reason}</span>}
                </div>
                <div className="flex items-center gap-2.5 mono text-[11px] text-white/50">
                  <span>{formatKyiv(r.ts)}</span>
                  {r.missionId && (
                    <button
                      type="button"
                      onClick={() => onOpenMission?.(r.missionId)}
                      className="text-accent hover:underline inline-flex items-center gap-0.5"
                    >
                      Mission <ExternalLink size={10} />
                    </button>
                  )}
                  {r.pipelineRunId && (
                    <button
                      type="button"
                      onClick={() => onOpenPipelineRun?.(r.pipelineRunId)}
                      className="text-accent hover:underline inline-flex items-center gap-0.5"
                    >
                      Run <ExternalLink size={10} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
