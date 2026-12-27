import React, { useEffect, useMemo, useRef } from "react";
import { Coins, ExternalLink, FilePen, FilePlus, FileText, GitCommit, GitPullRequest, Terminal } from "lucide-react";
import { fmtNum, timeKyiv } from "../App.jsx";
import { Badge } from "../ui/index.js";
import { displayText, extractActivity, fmtStepCost } from "../activity.js";

const FILE_META = {
  read: { label: "read", Icon: FileText },
  edited: { label: "edited", Icon: FilePen },
  created: { label: "created", Icon: FilePlus },
};

function FileBadge({ action, path }) {
  const meta = FILE_META[action] || FILE_META.read;
  const Icon = meta.Icon;
  return (
    <span className="file-badge" data-action={meta.label} title={meta.label + " " + path}>
      <Icon size={12} strokeWidth={1.75} />
      <span className="file-badge-action">{meta.label}</span>
      <span className="truncate min-w-0">{path}</span>
    </span>
  );
}

function SafeLink({ href, children }) {
  return (
    <a className="activity-link" href={href} target="_blank" rel="noreferrer noopener">
      {children}
      <ExternalLink size={11} strokeWidth={1.75} />
    </a>
  );
}

function UsageLine({ usage }) {
  if (!usage) return null;
  const input = usage.input != null ? fmtNum(usage.input) + " in" : "— in";
  const output = usage.output != null ? fmtNum(usage.output) + " out" : "— out";
  const cost = usage.costCents != null ? fmtStepCost(usage.costCents) : "—";
  return (
    <div className="mono text-[10px] text-white/45 inline-flex items-center gap-1 min-w-0">
      <Coins size={12} strokeWidth={1.75} />
      <span>{input} · {output} · {cost}</span>
    </div>
  );
}

function Stat({ label, value, hint }) {
  return (
    <div className="min-w-0">
      <div className="text-white/35 text-[9px] uppercase tracking-wider">{label}</div>
      <div className="mono text-[12px] truncate" title={hint || undefined}>{value}</div>
      {hint && <div className="text-[9px] text-white/35 truncate">{hint}</div>}
    </div>
  );
}

function Summary({ summary, run }) {
  const stepTokens = summary.tokens != null;
  const stepCost = summary.costCents != null;
  const runTokens = run ? Number(run.inputTokens || 0) + Number(run.outputTokens || 0) : 0;
  const runCost = run && run.costCents != null && run.costCents !== "" ? Number(run.costCents) : null;
  const tokenValue = stepTokens ? fmtNum(summary.tokens) : runTokens > 0 ? fmtNum(runTokens) : "—";
  const tokenHint = !stepTokens && runTokens > 0 ? "run total" : "";
  const costValue = stepCost ? fmtStepCost(summary.costCents) : runCost != null && Number.isFinite(runCost) ? fmtStepCost(runCost) : "—";
  const costHint = !stepCost && runCost != null && Number.isFinite(runCost) ? "run total" : "";
  return (
    <div className="activity-summary">
      <div className="mono text-[10px] uppercase tracking-widest text-accent mb-1.5">Results</div>
      <div className="grid grid-cols-3 gap-x-2 gap-y-1.5">
        <Stat label="Steps" value={String(summary.steps)} />
        <Stat label="Files" value={String(summary.files)} />
        <Stat label="Commits · PRs" value={summary.commits + " · " + summary.prs} />
        <Stat label="Tokens" value={tokenValue} hint={tokenHint} />
        <Stat label="Cost" value={costValue} hint={costHint} />
      </div>
      <FileStrip summary={summary} />
    </div>
  );
}

function FileStrip({ summary }) {
  const groups = summary.fileGroups || { read: [], edited: [], created: [] };
  const badges = ["read", "edited", "created"].flatMap((action) => (groups[action] || []).map((path) => ({ action, path })));
  const shown = badges.slice(0, 4);
  const commit = summary.commitLinks?.[0];
  const pr = summary.prLinks?.[0];
  if (!shown.length && !commit && !pr) return null;
  return (
    <div className="mt-2 flex flex-col gap-1 min-w-0">
      {shown.length > 0 && (
        <div className="flex flex-wrap gap-1 min-w-0">
          {shown.map((file) => <FileBadge key={file.action + file.path} action={file.action} path={file.path} />)}
          {badges.length > shown.length && <span className="mono text-[10px] text-white/35 self-center">+{badges.length - shown.length}</span>}
        </div>
      )}
      {commit && (
        <div className="mono text-[10px] text-white/70 inline-flex items-center gap-1 min-w-0">
          <GitCommit size={12} strokeWidth={1.75} />
          {commit.url
            ? <SafeLink href={commit.url}>{commit.subject || (commit.sha || "").slice(0, 7) || "commit"}</SafeLink>
            : <span className="truncate">{commit.subject || (commit.sha || "").slice(0, 7)}</span>}
        </div>
      )}
      {pr && (
        <div className="mono text-[10px] text-white/70 inline-flex items-center gap-1 min-w-0">
          <GitPullRequest size={12} strokeWidth={1.75} />
          {pr.url
            ? <SafeLink href={pr.url}>{pr.title || "PR"}{pr.number != null ? " #" + pr.number : ""}</SafeLink>
            : <span className="truncate">{pr.title || "PR"}{pr.number != null ? " #" + pr.number : ""}</span>}
        </div>
      )}
    </div>
  );
}

function statusVariant(status) {
  if (status === "failed") return "error";
  if (status === "running") return "running";
  return "idle";
}

function StepCard({ step }) {
  const text = displayText(step);
  const label = step.tool || "step";
  return (
    <article className="activity-card">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="mono text-[10px] text-white/35 tabular-nums shrink-0">{timeKyiv(step.at)}</span>
        <span className="mono text-[11px] text-accent truncate min-w-0" title={label}>{label}</span>
        <Badge variant={statusVariant(step.status)} dot pulse={step.status === "running"} className="ml-auto shrink-0">
          {step.status === "ok" ? "ok" : step.status}
        </Badge>
      </div>
      {text && <div className="mt-1 text-[11.5px] text-white/75 whitespace-pre-wrap break-words">{text}</div>}
      {step.command && (
        <div className="mt-1 mono text-[10.5px] text-white/55 inline-flex items-start gap-1 min-w-0">
          <Terminal size={12} strokeWidth={1.75} className="shrink-0 mt-0.5" />
          <span className="break-all">{step.command}</span>
        </div>
      )}
      {step.files.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {step.files.slice(0, 8).map((file) => <FileBadge key={file.action + file.path} action={file.action} path={file.path} />)}
        </div>
      )}
      {(step.commits.length > 0 || step.prs.length > 0 || step.urls.length > 0) && (
        <div className="mt-1.5 flex flex-col gap-0.5 min-w-0">
          {step.commits.map((commit) => (
            <div key={(commit.sha || commit.url)} className="mono text-[10px] inline-flex items-center gap-1 min-w-0">
              <GitCommit size={12} strokeWidth={1.75} className="shrink-0" />
              {commit.url
                ? <SafeLink href={commit.url}>{(commit.sha || "commit").slice(0, 7)}{commit.subject ? " " + commit.subject : ""}</SafeLink>
                : <span className="truncate">{(commit.sha || "").slice(0, 7)}{commit.subject ? " " + commit.subject : ""}</span>}
            </div>
          ))}
          {step.prs.map((pr) => (
            <div key={pr.url || pr.number} className="mono text-[10px] inline-flex items-center gap-1 min-w-0">
              <GitPullRequest size={12} strokeWidth={1.75} className="shrink-0" />
              {pr.url
                ? <SafeLink href={pr.url}>{pr.title || "pull request"}{pr.number != null ? " #" + pr.number : ""}</SafeLink>
                : <span className="truncate">{pr.title || "pull request"}{pr.number != null ? " #" + pr.number : ""}</span>}
            </div>
          ))}
          {step.urls.map((href) => (
            <div key={href} className="mono text-[10px] min-w-0">
              <SafeLink href={href}>{href.replace(/^https?:\/\//, "")}</SafeLink>
            </div>
          ))}
        </div>
      )}
      {step.usage && <div className="mt-1"><UsageLine usage={step.usage} /></div>}
    </article>
  );
}

export default function ActivityStream({ logs, run, follow, setFollow, paused }) {
  const data = useMemo(() => extractActivity(logs, { runStatus: run?.status || null }), [logs, run?.status]);
  const ref = useRef(null);
  useEffect(() => {
    if (follow && !paused && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [data, follow, paused]);
  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0 p-2 pb-0">
        <Summary summary={data.summary} run={run} />
      </div>
      <div
        ref={ref}
        onScroll={(e) => {
          if (paused || !setFollow) return;
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 30);
        }}
        className="flex-1 min-h-0 overflow-auto scroll-thin px-2 py-2 flex flex-col gap-1.5"
      >
        {data.steps.length === 0 && <div className="text-white/30 mono text-[11px] px-0.5">— no structured steps yet —</div>}
        {data.steps.map((step) => <StepCard key={step.key} step={step} />)}
      </div>
    </div>
  );
}
