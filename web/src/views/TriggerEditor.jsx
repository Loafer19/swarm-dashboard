import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, ArrowLeft, Clock, Cpu, Eye, EyeOff, ExternalLink, History,
  Link2, Play, Plus, RefreshCw, Save, Trash2, Webhook, Workflow, Zap,
} from "lucide-react";
import { api } from "../api.js";
import { Badge, Button, CopyButton, Field, Input, DetailHeader, DetailBack, PageSubnav, Select, Textarea, Toggle } from "../ui/index.js";
import { pushToast } from "../toast.js";

const KIND_OPTIONS = [
  { id: "cron", label: "Cron", desc: "Time schedule", icon: Clock },
  { id: "webhook", label: "Webhook", desc: "HMAC HTTP POST", icon: Webhook },
  { id: "event", label: "Event", desc: "Mission / pipeline", icon: Zap },
];

const CRON_PRESETS = [
  { label: "Every 15m", expr: "*/15 * * * *" },
  { label: "Hourly", expr: "0 * * * *" },
  { label: "Daily 09:00", expr: "0 9 * * *" },
  { label: "Weekdays 09:00", expr: "0 9 * * 1-5" },
  { label: "Weekly Mon 09:00", expr: "0 9 * * 1" },
];

const TZ_OPTIONS = [
  { value: "Europe/Kiev", label: "Europe/Kiev (Kyiv)" },
  { value: "UTC", label: "UTC" },
  { value: "Europe/London", label: "Europe/London" },
  { value: "Europe/Berlin", label: "Europe/Berlin" },
  { value: "America/New_York", label: "America/New_York" },
  { value: "America/Los_Angeles", label: "America/Los_Angeles" },
];

const EVENT_TYPE_OPTIONS = [
  { id: "mission.completed", label: "Mission completed" },
  { id: "mission.failed", label: "Mission failed" },
  { id: "mission.pr_ready", label: "Mission PR ready" },
  { id: "pipeline.completed", label: "Pipeline completed" },
  { id: "pipeline.failed", label: "Pipeline failed" },
];

const CONCURRENCY_OPTIONS = [
  { value: "skip", label: "Skip if previous still running" },
  { value: "queue", label: "Queue (run after current finishes)" },
  { value: "allow", label: "Allow parallel runs" },
];

const AUTONOMY_OPTIONS = [
  { value: "guardrailed", label: "Guardrailed" },
  { value: "co_pilot", label: "Co-pilot (human approval)" },
  { value: "full_auto", label: "Full auto" },
];

const TEMPLATE_VARS = {
  cron: ["{{date}}", "{{datetime}}", "{{trigger.name}}"],
  webhook: ["{{date}}", "{{payload.action}}", "{{payload.number}}", "{{payload.repository.full_name}}", "{{payload.sender.login}}"],
  event: [
    "{{date}}",
    "{{event.type}}",
    "{{event.mission.id}}",
    "{{event.mission.title}}",
    "{{event.mission.result}}",
    "{{event.mission.reportUrl}}",
    "{{event.mission.prUrl}}",
    "{{event.pipeline.id}}",
    "{{event.pipeline.playbookName}}",
  ],
};

function blankTrigger() {
  return {
    name: "",
    enabled: true,
    kind: "cron",
    concurrency: "skip",
    cooldownSec: 0,
    approval: { required: false, expiresHours: 24 },
    cron: { expr: "0 9 * * 1-5", tz: "Europe/Kiev", catchUp: "skip" },
    webhook: {
      secret: "",
      rateLimitPerMin: 30,
      filter: { headerEvent: "", pathEquals: [], containsLabel: "" },
    },
    event: {
      eventTypes: ["mission.completed"],
      projectId: "",
      fromTriggerId: "",
      fromPlaybookId: "",
      maxChainDepth: 5,
    },
    target: {
      type: "mission",
      missionTemplate: {
        title: "",
        goal: "",
        projectId: "",
        topologyId: "",
        budgetCapUsd: 15,
        maxTokens: "",
        maxCycles: 8,
        maxWorkers: 5,
        autonomyPolicy: "guardrailed",
        requireIntegrationGate: true,
        reviewOnly: false,
      },
      playbookId: "",
      taskText: "",
      projectId: "",
      budgetCapUsd: "",
    },
  };
}

function hydrate(t) {
  const b = blankTrigger();
  if (!t) return b;
  return {
    ...b,
    ...t,
    approval: { ...b.approval, ...(t.approval || {}) },
    cron: { ...b.cron, ...(t.cron || {}) },
    webhook: {
      ...b.webhook,
      ...(t.webhook || {}),
      filter: {
        ...b.webhook.filter,
        ...(t.webhook?.filter || {}),
        pathEquals: Array.isArray(t.webhook?.filter?.pathEquals) ? t.webhook.filter.pathEquals : [],
      },
    },
    event: {
      ...b.event,
      ...(t.event || {}),
      eventTypes: Array.isArray(t.event?.eventTypes) && t.event.eventTypes.length ? t.event.eventTypes : ["mission.completed"],
    },
    target: {
      ...b.target,
      ...(t.target || {}),
      missionTemplate: {
        ...b.target.missionTemplate,
        ...(t.target?.missionTemplate || {}),
        maxTokens: t.target?.missionTemplate?.maxTokens ?? "",
      },
      budgetCapUsd: t.target?.budgetCapUsd ?? "",
    },
  };
}

function statusBadgeVariant(status) {
  if (status === "fired") return "running";
  if (status === "queued") return "idle";
  if (status === "waiting_approval" || status === "approving") return "paused";
  if (status === "skipped") return "paused";
  return "error";
}

function formatTs(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("uk-UA", {
      timeZone: "Europe/Kiev",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

export default function TriggerEditor({
  triggerId,
  initialTab = "config",
  publicUrl = "",
  allTriggers = [],
  projects = [],
  topologies = [],
  playbooks = [],
  onBack,
  onSaved,
  onOpenMission,
  onOpenPipelineRun,
}) {
  const isNew = !triggerId || triggerId === "new";
  const [form, setForm] = useState(() => blankTrigger());
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [firing, setFiring] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [err, setErr] = useState("");
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState(isNew ? "config" : initialTab);
  const [showSecret, setShowSecret] = useState(false);
  const [cronPreview, setCronPreview] = useState(null);
  const cronTimer = useRef(null);

  const loadExisting = useCallback(async () => {
    if (isNew) {
      setForm(blankTrigger());
      setRuns([]);
      setLoading(false);
      setDirty(false);
      return;
    }
    setLoading(true);
    setErr("");
    try {
      const res = await api("/api/triggers/" + encodeURIComponent(triggerId));
      setForm(hydrate(res.trigger));
      setRuns(Array.isArray(res.runs) ? res.runs : []);
      setDirty(false);
    } catch (e) {
      setErr(e.message || "Failed to load trigger");
    } finally {
      setLoading(false);
    }
  }, [isNew, triggerId]);

  useEffect(() => { loadExisting(); }, [loadExisting]);

  // Warn before closing tab with unsaved changes
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [dirty]);

  // Live cron preview
  useEffect(() => {
    if (form.kind !== "cron") { setCronPreview(null); return; }
    clearTimeout(cronTimer.current);
    const expr = form.cron?.expr || "";
    const tz = form.cron?.tz || "Europe/Kiev";
    if (!expr.trim()) { setCronPreview({ ok: false, error: "Enter a 5-field cron expression" }); return; }
    cronTimer.current = setTimeout(async () => {
      try {
        const res = await api("/api/triggers/cron-preview", {
          method: "POST",
          body: JSON.stringify({ expr, tz }),
        });
        setCronPreview(res);
      } catch (e) {
        setCronPreview({ ok: false, error: e.message || "Invalid cron" });
      }
    }, 220);
    return () => clearTimeout(cronTimer.current);
  }, [form.kind, form.cron?.expr, form.cron?.tz]);

  const decideRun = async (r, decision) => {
    try {
      await api("/api/triggers/" + encodeURIComponent(triggerId) + "/runs/" + encodeURIComponent(r.id) + "/" + decision, { method: "POST", body: JSON.stringify({}) });
      pushToast({ ok: true, text: decision === "approve" ? "Approved: launching" : "Rejected" });
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Action failed" });
    }
    loadExisting();
  };

  const patch = (fn) => {
    setDirty(true);
    setErr("");
    setForm((prev) => fn(prev));
  };

  const handleBack = () => {
    if (dirty && !window.confirm("You have unsaved changes. Leave without saving?")) return;
    onBack?.();
  };

  const handleSave = async (e) => {
    if (e) e.preventDefault();
    setSaving(true);
    setErr("");
    try {
      const payload = {
        name: form.name,
        enabled: form.enabled,
        kind: form.kind,
        concurrency: form.concurrency,
        cooldownSec: Number(form.cooldownSec) || 0,
        approval: {
          required: form.approval?.required === true,
          expiresHours: Number(form.approval?.expiresHours) || 24,
        },
        cron: form.kind === "cron" ? form.cron : undefined,
        webhook: form.kind === "webhook" ? {
          githubComments: form.webhook.githubComments === true,
          rateLimitPerMin: Number(form.webhook.rateLimitPerMin) || 30,
          filter: form.webhook.filter,
        } : undefined,
        event: form.kind === "event" ? {
          ...form.event,
          maxChainDepth: Number(form.event.maxChainDepth) || 5,
        } : undefined,
        target: form.target.type === "mission" ? {
          type: "mission",
          missionTemplate: {
            ...form.target.missionTemplate,
            budgetCapUsd: Number(form.target.missionTemplate.budgetCapUsd) || 15,
            maxTokens: form.target.missionTemplate.maxTokens === "" ? null : Number(form.target.missionTemplate.maxTokens),
            maxCycles: Number(form.target.missionTemplate.maxCycles) || 8,
            maxWorkers: Number(form.target.missionTemplate.maxWorkers) || 5,
          },
        } : {
          type: "playbook",
          playbookId: form.target.playbookId,
          taskText: form.target.taskText,
          projectId: form.target.projectId,
          budgetCapUsd: form.target.budgetCapUsd === "" ? null : Number(form.target.budgetCapUsd),
        },
      };
      const res = isNew
        ? await api("/api/triggers", { method: "POST", body: JSON.stringify(payload) })
        : await api("/api/triggers/" + encodeURIComponent(triggerId), { method: "PUT", body: JSON.stringify(payload) });
      setForm(hydrate(res.trigger));
      setDirty(false);
      pushToast({ ok: true, text: isNew ? "Trigger created" : "Trigger saved" });
      onSaved?.(res.trigger);
    } catch (e2) {
      setErr(e2.message || "Could not save trigger");
    } finally {
      setSaving(false);
    }
  };

  const handleFire = async () => {
    if (isNew) return;
    setFiring(true);
    try {
      const res = await api("/api/triggers/" + encodeURIComponent(triggerId) + "/fire", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const st = res.run?.status || "fired";
      pushToast({ ok: st === "fired", text: st === "fired" ? "Trigger fired" : "Fire result: " + st + (res.run?.reason ? " (" + res.run.reason + ")" : "") });
      await loadExisting();
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Fire failed" });
    } finally {
      setFiring(false);
    }
  };

  const handleRotateSecret = async () => {
    if (isNew || !window.confirm("Rotate webhook signing secret? Old callers will get 401 until updated.")) return;
    setRotating(true);
    try {
      const res = await api("/api/triggers/" + encodeURIComponent(triggerId) + "/rotate-secret", { method: "POST" });
      setForm(hydrate(res.trigger));
      setShowSecret(true);
      pushToast({ ok: true, text: "Webhook secret rotated" });
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Could not rotate secret" });
    } finally {
      setRotating(false);
    }
  };

  const insertVar = (token) => {
    if (form.target.type === "mission") {
      patch((p) => ({
        ...p,
        target: {
          ...p.target,
          missionTemplate: {
            ...p.target.missionTemplate,
            goal: (p.target.missionTemplate.goal ? p.target.missionTemplate.goal + " " : "") + token,
          },
        },
      }));
    } else {
      patch((p) => ({
        ...p,
        target: { ...p.target, taskText: (p.target.taskText ? p.target.taskText + " " : "") + token },
      }));
    }
  };

  const baseHost = publicUrl || (typeof window !== "undefined" ? window.location.origin : "");
  const hookUrl = !isNew ? baseHost + "/api/hooks/" + triggerId : baseHost + "/api/hooks/<save-to-generate>";
  const secretVal = form.webhook?.secret || "";
  const curlExample = useMemo(() => {
    const body = '{"action":"opened","number":42}';
    const url = !isNew ? baseHost + "/api/hooks/" + triggerId : baseHost + "/api/hooks/YOUR_TRIGGER_ID";
    const sec = secretVal || "YOUR_WEBHOOK_SECRET";
    return [
      `BODY='${body}'`,
      `SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac '${sec}' | awk '{print $2}')`,
      `curl -X POST '${url}' \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -H 'X-Swarm-Event: pull_request' \\`,
      `  -H "X-Swarm-Signature: sha256=$SIG" \\`,
      `  -d "$BODY"`,
    ].join("\n");
  }, [baseHost, isNew, triggerId, secretVal]);

  const projectOpts = useMemo(() => [
    { value: "", label: "Any / default project" },
    ...projects.map((p) => ({ value: p.id, label: p.name || p.id })),
  ], [projects]);

  const topoOpts = useMemo(() => [
    { value: "", label: "Project default topology" },
    ...topologies.map((t) => ({ value: t.id, label: t.name || t.id })),
  ], [topologies]);

  const playbookOpts = useMemo(() => [
    { value: "", label: "Choose a playbook…" },
    ...playbooks.map((p) => ({ value: p.id, label: p.name || p.id })),
  ], [playbooks]);

  const triggerFilterOpts = useMemo(() => [
    { value: "", label: "Any trigger" },
    ...allTriggers.filter((t) => t.id !== triggerId).map((t) => ({ value: t.id, label: t.name || t.id })),
  ], [allTriggers, triggerId]);

  const playbookFilterOpts = useMemo(() => [
    { value: "", label: "Any playbook" },
    ...playbooks.map((p) => ({ value: p.id, label: p.name || p.id })),
  ], [playbooks]);

  const varChips = TEMPLATE_VARS[form.kind] || TEMPLATE_VARS.cron;

  if (loading) {
    return (
      <div className="pb-view-inner page-shell-inner">
        <div className="glass p-6 mono text-xs text-white/60">Loading trigger…</div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="pb-view scroll-thin pb-view-inner page-shell-inner" data-trigger-editor="1">
      {/* Top sticky header */}
      <DetailHeader
        icon={Zap}
        title={isNew ? "New trigger" : (form.name || "Edit trigger")}
        status={isNew ? null : (
          <span className="detail-state-toggle">
            <Toggle
              checked={form.enabled}
              onCheckedChange={(v) => patch((p) => ({ ...p, enabled: v }))}
              ariaLabel="Trigger enabled"
              label={<span className="mono text-[11px] text-[color:var(--text-muted)] detail-toggle-text">{form.enabled ? "Enabled" : "Disabled"}</span>}
            />
          </span>
        )}
        meta={(isNew ? "Not saved yet" : dirty ? "Unsaved changes" : "Saved")}
        back={<DetailBack onClick={handleBack} data-action="back"><ArrowLeft size={14} strokeWidth={1.75} /> Triggers</DetailBack>}
        actions={<>
          {!isNew && (
            <PageSubnav
              label="Trigger view"
              value={tab}
              onChange={setTab}
              items={[
                { id: "config", label: "Config" },
                { id: "runs", label: "Runs", icon: History, count: runs.length },
              ]}
            />
          )}
          {!isNew && (
            <Button type="button" variant="secondary" size="md" onClick={handleFire} disabled={firing} data-action="fire-now">
              <Play size={14} strokeWidth={1.75} /> {firing ? "Firing…" : "Fire now"}
            </Button>
          )}
          <Button type="submit" variant="primary" size="md" disabled={saving} data-action="save-trigger">
            <Save size={14} strokeWidth={1.75} /> {saving ? "Saving…" : (isNew ? "Create trigger" : "Save changes")}
          </Button>
        </>}
      />

      {err && (
        <div className="glass p-3 border border-red-500/40 text-red-300 text-xs flex items-center gap-2">
          <AlertCircle size={14} className="shrink-0" />
          <span>{err}</span>
        </div>
      )}

      {tab === "runs" && !isNew ? (
        <div className="glass p-4 space-y-3" data-trigger-runs="1">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="mono text-[10px] uppercase tracking-[0.2em] text-accent">Run History</div>
              <p className="text-xs text-white/50 mt-0.5">Every scheduled, webhook, event, or manual fire for this trigger.</p>
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={loadExisting}>
              <RefreshCw size={12} /> Refresh
            </Button>
          </div>
          {!runs.length ? (
            <div className="p-6 text-center text-xs text-white/45 border border-dashed border-white/10 rounded-lg">
              No fires recorded yet. Click «Fire now» to test this trigger.
            </div>
          ) : (
            <div className="space-y-2">
              {runs.map((r) => (
                <div key={r.id} className="p-3 rounded-lg border border-white/10 bg-white/[0.02] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <Badge variant={statusBadgeVariant(r.status)} dot>{r.status}</Badge>
                    <span className="mono text-[11px] text-white/75">{formatTs(r.ts)}</span>
                    <span className="mono text-[10px] px-1.5 py-0.5 rounded bg-white/5 text-white/60">{r.kind}</span>
                    {r.chainDepth > 0 && <span className="mono text-[10px] text-white/45">depth {r.chainDepth}</span>}
                    {r.reason && <span className="text-xs text-amber-300/90 truncate">{r.reason}</span>}
                    {r.sourceEvent && r.sourceEvent !== r.kind && <span className="mono text-[10px] text-white/45 truncate max-w-[260px]">{r.sourceEvent}</span>}
                  </div>
                  <div className="flex items-center gap-2">
                    {r.status === "waiting_approval" && (
                      <>
                        <Button type="button" variant="secondary" size="sm" data-run-approve={r.id} onClick={() => decideRun(r, "approve")}>Approve</Button>
                        <Button type="button" variant="ghost" size="sm" data-run-reject={r.id} onClick={() => decideRun(r, "reject")}>Reject</Button>
                      </>
                    )}
                    {r.missionId && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => onOpenMission?.(r.missionId)}
                      >
                        <Cpu size={12} /> {r.missionId.slice(0, 14)} <ExternalLink size={11} />
                      </Button>
                    )}
                    {r.pipelineRunId && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => onOpenPipelineRun?.(r.pipelineRunId)}
                      >
                        <Workflow size={12} /> {r.pipelineRunId.slice(0, 14)} <ExternalLink size={11} />
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* LEFT COLUMN: Identity, Kind config, Concurrency */}
          <div className="lg:col-span-6 space-y-4">
            <section className="glass p-4 space-y-3">
              <div className="mono text-[10px] uppercase tracking-[0.2em] text-accent">Trigger</div>
              <div className="space-y-1">
                <label className="block text-xs text-white/70">Name</label>
                <Input
                  value={form.name}
                  onChange={(e) => patch((p) => ({ ...p, name: e.target.value }))}
                  placeholder="e.g. Nightly security audit, GitHub PR review"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs text-white/70">Kind</label>
                <div className="grid grid-cols-3 gap-2">
                  {KIND_OPTIONS.map((k) => {
                    const Icon = k.icon;
                    const active = form.kind === k.id;
                    return (
                      <button
                        key={k.id}
                        type="button"
                        data-kind-btn={k.id}
                        onClick={() => patch((p) => ({ ...p, kind: k.id }))}
                        className={
                          "p-2.5 rounded-lg border text-left transition-colors " +
                          (active
                            ? "border-accent bg-accent/15 text-white"
                            : "border-white/10 bg-white/[0.02] text-white/70 hover:border-white/25")
                        }
                      >
                        <div className="flex items-center gap-1.5 text-xs font-medium">
                          <Icon size={13} className={active ? "text-accent" : "text-white/50"} />
                          <span>{k.label}</span>
                        </div>
                        <div className="text-[10px] text-white/45 mt-0.5 truncate">{k.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* CRON CONFIG */}
            {form.kind === "cron" && (
              <section className="glass p-4 space-y-3" data-kind-panel="cron">
                <div className="mono text-[10px] uppercase tracking-[0.2em] text-accent">Schedule</div>
                <div className="flex flex-wrap gap-1.5">
                  {CRON_PRESETS.map((pr) => (
                    <button
                      key={pr.expr}
                      type="button"
                      onClick={() => patch((p) => ({ ...p, cron: { ...p.cron, expr: pr.expr } }))}
                      className={
                        "px-2 py-1 rounded text-[11px] mono border transition-colors " +
                        (form.cron.expr === pr.expr
                          ? "border-accent bg-accent/15 text-accent"
                          : "border-white/10 bg-white/[0.03] text-white/65 hover:text-white")
                      }
                    >
                      {pr.label}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Cron expression</label>
                    <Input
                      value={form.cron.expr}
                      onChange={(e) => patch((p) => ({ ...p, cron: { ...p.cron, expr: e.target.value } }))}
                      placeholder="0 9 * * 1-5"
                      className="mono"
                    />
                    <div className="mono text-[10px] text-white/40">min hour dom month dow</div>
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Timezone</label>
                    <Select
                      value={form.cron.tz}
                      onValueChange={(v) => patch((p) => ({ ...p, cron: { ...p.cron, tz: v || "Europe/Kiev" } }))}
                      options={TZ_OPTIONS}
                      ariaLabel="Timezone"
                    />
                  </div>
                </div>
                {cronPreview && (
                  <div className={"p-3 rounded-lg border text-xs space-y-2 " + (cronPreview.ok ? "border-white/10 bg-white/[0.03]" : "border-red-500/40 bg-red-500/5 text-red-300")}>
                    {cronPreview.ok ? (
                      <>
                        <div className="font-medium text-accent">{cronPreview.human}</div>
                        <div className="space-y-1">
                          <div className="mono text-[10px] uppercase tracking-wider text-white/45">Next 5 runs</div>
                          {(cronPreview.nextRuns || []).map((nr, i) => (
                            <div key={nr.iso || i} className="mono text-[11px] text-white/75 flex items-center gap-2">
                              <span className="text-white/35">{i + 1}.</span>
                              <span>{nr.local}</span>
                            </div>
                          ))}
                        </div>
                      </>
                    ) : (
                      <div>{cronPreview.error}</div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* WEBHOOK CONFIG */}
            {form.kind === "webhook" && (
              <section className="glass p-4 space-y-3" data-kind-panel="webhook">
                <div className="mono text-[10px] uppercase tracking-[0.2em] text-accent">Webhook Endpoint</div>
                <div className="space-y-1">
                  <label className="block text-xs text-white/70">POST URL</label>
                  <div className="flex items-center gap-1.5">
                    <Input value={hookUrl} readOnly className="mono text-xs" />
                    {!isNew && <CopyButton value={hookUrl} label="Copy webhook URL" alwaysVisible />}
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="block text-xs text-white/70">Signing secret</label>
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={isNew ? "Generated on save" : (showSecret ? secretVal : "•".repeat(28))}
                      readOnly
                      className="mono text-xs"
                    />
                    {!isNew && (
                      <>
                        <Button type="button" variant="ghost" size="sm" onClick={() => setShowSecret((s) => !s)} title={showSecret ? "Hide secret" : "Show secret"}>
                          {showSecret ? <EyeOff size={13} /> : <Eye size={13} />}
                        </Button>
                        <CopyButton value={secretVal} label="Copy secret" alwaysVisible />
                        <Button type="button" variant="secondary" size="sm" onClick={handleRotateSecret} disabled={rotating}>
                          <RefreshCw size={12} /> Rotate
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Rate limit (req / min)</label>
                    <Input
                      type="number"
                      min={1}
                      max={600}
                      value={form.webhook.rateLimitPerMin}
                      onChange={(e) => patch((p) => ({ ...p, webhook: { ...p.webhook, rateLimitPerMin: e.target.value } }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Event header filter (optional)</label>
                    <Input
                      value={form.webhook.filter.headerEvent}
                      onChange={(e) => patch((p) => ({ ...p, webhook: { ...p.webhook, filter: { ...p.webhook.filter, headerEvent: e.target.value } } }))}
                      placeholder="e.g. pull_request, issues"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="block text-xs text-white/70">Contains label (optional)</label>
                  <Input
                    value={form.webhook.filter.containsLabel}
                    onChange={(e) => patch((p) => ({ ...p, webhook: { ...p.webhook, filter: { ...p.webhook.filter, containsLabel: e.target.value } } }))}
                    placeholder="e.g. bug, urgent"
                  />
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-xs text-white/70" title="Separate several accepted values with commas; the field matches any of them.">Payload JSON filters (comma = any of)</label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => patch((p) => ({
                        ...p,
                        webhook: {
                          ...p.webhook,
                          filter: {
                            ...p.webhook.filter,
                            pathEquals: [...(p.webhook.filter.pathEquals || []), { path: "", value: "" }],
                          },
                        },
                      }))}
                    >
                      <Plus size={12} /> Add field
                    </Button>
                  </div>
                  {(form.webhook.filter.pathEquals || []).map((rule, idx) => (
                    <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                      <div className="col-span-5">
                        <Input
                          value={rule.path}
                          onChange={(e) => patch((p) => {
                            const next = [...p.webhook.filter.pathEquals];
                            next[idx] = { ...next[idx], path: e.target.value };
                            return { ...p, webhook: { ...p.webhook, filter: { ...p.webhook.filter, pathEquals: next } } };
                          })}
                          placeholder="action"
                          className="mono text-xs"
                        />
                      </div>
                      <div className="col-span-5">
                        <Input
                          value={Array.isArray(rule.value) ? rule.value.join(", ") : rule.value}
                          onChange={(e) => patch((p) => {
                            const next = [...p.webhook.filter.pathEquals];
                            next[idx] = { ...next[idx], value: e.target.value };
                            return { ...p, webhook: { ...p.webhook, filter: { ...p.webhook.filter, pathEquals: next } } };
                          })}
                          placeholder="opened, reopened"
                          className="mono text-xs"
                        />
                      </div>
                      <div className="col-span-2 flex justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => patch((p) => ({
                            ...p,
                            webhook: {
                              ...p.webhook,
                              filter: {
                                ...p.webhook.filter,
                                pathEquals: p.webhook.filter.pathEquals.filter((_, i) => i !== idx),
                              },
                            },
                          }))}
                        >
                          <Trash2 size={12} />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
                {form.target.type === "mission" && (!form.webhook.filter.headerEvent?.trim() || form.webhook.filter.headerEvent.split(",").some((e) => e.trim().toLowerCase() === "pull_request")) && (
                  <div className="flex items-start justify-between gap-3" data-github-comments-option="1">
                    <span className="min-w-0">
                      <span className="block text-xs text-white/70">GitHub PR review comments</span>
                      <span className="block text-xs text-white/70 mt-1">
                        The server posts one Ukrainian comment on the pull request and updates it with the result. The repository must match the selected project.
                      </span>
                    </span>
                    <Toggle
                      id="trigger-github-comments"
                      checked={form.webhook.githubComments === true}
                      onCheckedChange={(v) => patch((p) => ({ ...p, webhook: { ...p.webhook, githubComments: v } }))}
                    />
                  </div>
                )}
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-xs text-white/70">Example curl</label>
                    <CopyButton value={curlExample} label="Copy curl" alwaysVisible />
                  </div>
                  <pre className="p-2.5 rounded-lg bg-black/40 border border-white/10 mono text-[10px] text-white/75 overflow-x-auto whitespace-pre">
                    {curlExample}
                  </pre>
                </div>
              </section>
            )}

            {/* EVENT CONFIG */}
            {form.kind === "event" && (
              <section className="glass p-4 space-y-3" data-kind-panel="event">
                <div className="mono text-[10px] uppercase tracking-[0.2em] text-accent">Internal Event Filter</div>
                <div className="space-y-1.5">
                  <label className="block text-xs text-white/70">Trigger when</label>
                  <div className="flex flex-wrap gap-1.5">
                    {EVENT_TYPE_OPTIONS.map((ev) => {
                      const on = (form.event.eventTypes || []).includes(ev.id);
                      return (
                        <button
                          key={ev.id}
                          type="button"
                          onClick={() => patch((p) => {
                            const cur = p.event.eventTypes || [];
                            const next = on ? cur.filter((x) => x !== ev.id) : [...cur, ev.id];
                            return { ...p, event: { ...p.event, eventTypes: next } };
                          })}
                          className={
                            "px-2.5 py-1.5 rounded-md text-xs border transition-colors " +
                            (on
                              ? "border-accent bg-accent/15 text-accent font-medium"
                              : "border-white/10 bg-white/[0.02] text-white/65 hover:text-white")
                          }
                        >
                          {ev.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Project filter</label>
                    <Select
                      value={form.event.projectId}
                      onValueChange={(v) => patch((p) => ({ ...p, event: { ...p.event, projectId: v } }))}
                      options={projectOpts}
                      ariaLabel="Event project filter"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Max chain depth (loop guard)</label>
                    <Input
                      type="number"
                      min={1}
                      max={10}
                      value={form.event.maxChainDepth}
                      onChange={(e) => patch((p) => ({ ...p, event: { ...p.event, maxChainDepth: e.target.value } }))}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Only from trigger</label>
                    <Select
                      value={form.event.fromTriggerId}
                      onValueChange={(v) => patch((p) => ({ ...p, event: { ...p.event, fromTriggerId: v } }))}
                      options={triggerFilterOpts}
                      ariaLabel="Source trigger filter"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Only from playbook</label>
                    <Select
                      value={form.event.fromPlaybookId}
                      onValueChange={(v) => patch((p) => ({ ...p, event: { ...p.event, fromPlaybookId: v } }))}
                      options={playbookFilterOpts}
                      ariaLabel="Source playbook filter"
                    />
                  </div>
                </div>
              </section>
            )}

            {/* EXECUTION POLICY */}
            <section className="glass p-4 space-y-3">
              <div className="mono text-[10px] uppercase tracking-[0.2em] text-accent">Execution Policy</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-xs text-white/70">Concurrency</label>
                  <Select
                    value={form.concurrency}
                    onValueChange={(v) => patch((p) => ({ ...p, concurrency: v || "skip" }))}
                    options={CONCURRENCY_OPTIONS}
                    ariaLabel="Concurrency policy"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs text-white/70">Cooldown (seconds)</label>
                  <Input
                    type="number"
                    min={0}
                    max={86400}
                    value={form.cooldownSec}
                    onChange={(e) => patch((p) => ({ ...p, cooldownSec: e.target.value }))}
                  />
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 pt-1" data-approval-option="1">
                <span className="min-w-0">
                  <span className="block text-xs text-white/70">Require approval before launch</span>
                  <span className="block text-xs text-white/70 mt-1">Cron, webhook and event fires wait in the Inbox and Telegram until you approve them. «Fire now» launches directly.</span>
                </span>
                <span className="trigger-approval-toggle shrink-0">
                <Toggle
                  id="trigger-approval-required"
                  checked={form.approval?.required === true}
                  onCheckedChange={(v) => patch((p) => ({ ...p, approval: { ...(p.approval || {}), required: v } }))}
                  ariaLabel="Require approval before launch"
                />
                </span>
              </div>
              {form.approval?.required === true && (
                <Field label="Approval expires after (hours)" hint="Pending runs that nobody approves expire without launching. Default 24.">
                  <Input
                    type="number"
                    min={1}
                    max={720}
                    value={form.approval?.expiresHours ?? 24}
                    onChange={(e) => patch((p) => ({ ...p, approval: { ...(p.approval || {}), expiresHours: e.target.value } }))}
                  />
                </Field>
              )}
            </section>
          </div>

          {/* RIGHT COLUMN: Target (Mission or Playbook) */}
          <div className="lg:col-span-6 space-y-4">
            <section className="glass p-4 space-y-3">
              <div className="mono text-[10px] uppercase tracking-[0.2em] text-accent">Target Action</div>
              <div className="grid grid-cols-2 gap-2">
                {[
                  { id: "mission", label: "Launch Mission", icon: Cpu },
                  { id: "playbook", label: "Run Playbook", icon: Workflow },
                ].map((opt) => {
                  const Icon = opt.icon;
                  const active = form.target.type === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-target-btn={opt.id}
                      onClick={() => patch((p) => ({ ...p, target: { ...p.target, type: opt.id } }))}
                      className={
                        "p-2.5 rounded-lg border flex items-center gap-2 text-xs font-medium transition-colors " +
                        (active
                          ? "border-accent bg-accent/15 text-white"
                          : "border-white/10 bg-white/[0.02] text-white/70 hover:border-white/25")
                      }
                    >
                      <Icon size={14} className={active ? "text-accent" : "text-white/50"} />
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>

              {form.target.type === "mission" ? (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Mission title</label>
                    <Input
                      value={form.target.missionTemplate.title}
                      onChange={(e) => patch((p) => ({
                        ...p,
                        target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, title: e.target.value } },
                      }))}
                      placeholder="e.g. Nightly audit {{date}}"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Mission goal</label>
                    <Textarea
                      rows={5}
                      value={form.target.missionTemplate.goal}
                      onChange={(e) => patch((p) => ({
                        ...p,
                        target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, goal: e.target.value } },
                      }))}
                      placeholder="Describe what the mission should do…"
                      required
                    />
                    <div className="flex flex-wrap gap-1 pt-1">
                      {varChips.map((tok) => (
                        <button
                          key={tok}
                          type="button"
                          onClick={() => insertVar(tok)}
                          className="mono text-[10px] px-1.5 py-0.5 rounded bg-white/5 hover:bg-accent/20 text-white/65 hover:text-accent border border-white/10 transition-colors"
                        >
                          {tok}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-xs text-white/70">Project</label>
                      <Select
                        value={form.target.missionTemplate.projectId}
                        onValueChange={(v) => patch((p) => ({
                          ...p,
                          target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, projectId: v } },
                        }))}
                        options={projectOpts}
                        ariaLabel="Target project"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-white/70">Topology</label>
                      <Select
                        value={form.target.missionTemplate.topologyId}
                        onValueChange={(v) => patch((p) => ({
                          ...p,
                          target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, topologyId: v } },
                        }))}
                        options={topoOpts}
                        ariaLabel="Target topology"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-xs text-white/70">Autonomy policy</label>
                      <Select
                        value={form.target.missionTemplate.autonomyPolicy}
                        onValueChange={(v) => patch((p) => ({
                          ...p,
                          target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, autonomyPolicy: v || "guardrailed" } },
                        }))}
                        options={AUTONOMY_OPTIONS}
                        ariaLabel="Autonomy policy"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-white/70">Budget cap (USD)</label>
                      <Input
                        type="number"
                        step="0.5"
                        min={0.1}
                        max={10000}
                        value={form.target.missionTemplate.budgetCapUsd}
                        onChange={(e) => patch((p) => ({
                          ...p,
                          target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, budgetCapUsd: e.target.value } },
                        }))}
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <label className="block text-xs text-white/70">Max cycles</label>
                      <Input
                        type="number"
                        min={1}
                        max={50}
                        value={form.target.missionTemplate.maxCycles}
                        onChange={(e) => patch((p) => ({
                          ...p,
                          target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, maxCycles: e.target.value } },
                        }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-white/70">Max workers</label>
                      <Input
                        type="number"
                        min={1}
                        max={12}
                        value={form.target.missionTemplate.maxWorkers}
                        onChange={(e) => patch((p) => ({
                          ...p,
                          target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, maxWorkers: e.target.value } },
                        }))}
                      />
                    </div>
                    <div className="space-y-1 col-span-2 sm:col-span-1">
                      <label className="block text-xs text-white/70">Max tokens</label>
                      <Input
                        type="number"
                        min={1000}
                        value={form.target.missionTemplate.maxTokens}
                        placeholder="No cap"
                        onChange={(e) => patch((p) => ({
                          ...p,
                          target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, maxTokens: e.target.value } },
                        }))}
                      />
                    </div>
                  </div>
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-xs text-white/70">Require integration gate</span>
                    <Toggle
                      checked={form.target.missionTemplate.requireIntegrationGate !== false}
                      onCheckedChange={(v) => patch((p) => ({
                        ...p,
                        target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, requireIntegrationGate: v } },
                      }))}
                      ariaLabel="Require integration gate"
                    />
                  </div>
                  <div className="flex items-center justify-between pt-1">
                    <span className="min-w-0">
                      <span className="block text-xs text-white/70">Review-only mission</span>
                      <span className="block text-xs text-white/70 mt-1">An existing PR in the goal is the subject, not a deliverable: no "PR ready" approval and no automatic completion.</span>
                    </span>
                    <Toggle
                      checked={form.target.missionTemplate.reviewOnly === true}
                      onCheckedChange={(v) => patch((p) => ({
                        ...p,
                        target: { ...p.target, missionTemplate: { ...p.target.missionTemplate, reviewOnly: v } },
                      }))}
                      ariaLabel="Review-only mission"
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Playbook</label>
                    <Select
                      value={form.target.playbookId}
                      onValueChange={(v) => patch((p) => ({ ...p, target: { ...p.target, playbookId: v } }))}
                      options={playbookOpts}
                      ariaLabel="Playbook"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs text-white/70">Input task text</label>
                    <Textarea
                      rows={5}
                      value={form.target.taskText}
                      onChange={(e) => patch((p) => ({ ...p, target: { ...p.target, taskText: e.target.value } }))}
                      placeholder="Task passed to the playbook run…"
                      required
                    />
                    <div className="flex flex-wrap gap-1 pt-1">
                      {varChips.map((tok) => (
                        <button
                          key={tok}
                          type="button"
                          onClick={() => insertVar(tok)}
                          className="mono text-[10px] px-1.5 py-0.5 rounded bg-white/5 hover:bg-accent/20 text-white/65 hover:text-accent border border-white/10 transition-colors"
                        >
                          {tok}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-xs text-white/70">Project override (optional)</label>
                      <Select
                        value={form.target.projectId}
                        onValueChange={(v) => patch((p) => ({ ...p, target: { ...p.target, projectId: v } }))}
                        options={projectOpts}
                        ariaLabel="Playbook project override"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-white/70">Budget cap override (USD)</label>
                      <Input
                        type="number"
                        step="0.5"
                        min={0.1}
                        max={10000}
                        placeholder="Playbook default"
                        value={form.target.budgetCapUsd}
                        onChange={(e) => patch((p) => ({ ...p, target: { ...p.target, budgetCapUsd: e.target.value } }))}
                      />
                    </div>
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </form>
  );
}
