import React from "react";
import { Activity, GitPullRequest, Globe, Rocket, RefreshCw } from "lucide-react";
import { Button, Hint } from "../ui/index.js";
import {
  ciTooltip,
  deployTooltip,
  environmentsTooltip,
  missionsTooltip,
  presentOverview,
} from "./projectHealth.js";

function Tip({ content, children }) {
  return (
    <Hint content={<span className="proj-health-tip">{content}</span>}>
      {children}
    </Hint>
  );
}

function Status({ tone, children }) {
  return (
    <span className={"proj-health-status health-" + tone}>
      <span className="health-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

function Card({ id, icon: Icon, label, tone, tooltip, children }) {
  return (
    <section className="glass proj-health-card" data-health-card={id} data-health-tone={tone}>
      <Tip content={tooltip}>
        <div className="proj-health-card-hit" tabIndex={0}>
          <div className="proj-health-card-head">
            <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{label}</span>
          </div>
          {children}
        </div>
      </Tip>
    </section>
  );
}

function worstTone(tones) {
  const rank = { bad: 3, active: 2, neutral: 1, good: 0 };
  let top = null;
  for (const tone of tones) {
    if (!tone) continue;
    if (top == null || (rank[tone] ?? 1) > (rank[top] ?? 1)) top = tone;
  }
  return top || "neutral";
}

function EnvironmentsCard({ rows }) {
  return (
    <Card id="environments" icon={Globe} label="Environments" tone={worstTone(rows.map((row) => row.tone))} tooltip={environmentsTooltip(rows)}>
      {rows.length === 0 ? (
        <div className="proj-health-value health-neutral" data-health-empty="1">none</div>
      ) : rows.map((row, index) => (
        <div key={row.name + ":" + index} className="proj-health-row" data-env-name={row.name} data-env-status={row.status}>
          <span className="proj-health-name">{row.name}</span>
          <span className="proj-health-meta">
            <Status tone={row.tone}>{row.status}</Status>
            <span className="proj-health-latency">{row.latencyMs == null ? "—" : row.latencyMs + " ms"}</span>
          </span>
        </div>
      ))}
    </Card>
  );
}

function CiCard({ ci }) {
  if (ci.unavailable) {
    return (
      <Card id="ci" icon={GitPullRequest} label="CI" tone="neutral" tooltip={ciTooltip(ci)}>
        <div className="proj-health-value health-neutral">unavailable</div>
      </Card>
    );
  }
  return (
    <Card id="ci" icon={GitPullRequest} label="CI" tone={worstTone([ci.baseTone, ci.worstTone])} tooltip={ciTooltip(ci)}>
      <div className="proj-health-row">
        <span className="proj-health-name">{ci.baseBranch || "base"}</span>
        <Status tone={ci.baseTone}>{ci.baseLabel}</Status>
      </div>
      <div className="proj-health-row" data-open-prs={ci.prCount}>
        <span className="proj-health-name">{ci.prCountLabel}</span>
        <Status tone={ci.worstTone}>{ci.worstLabel}</Status>
      </div>
    </Card>
  );
}

function DeployCard({ deploy }) {
  return (
    <Card id="deploy" icon={Rocket} label="Deploy" tone={deploy.tone} tooltip={deployTooltip(deploy)}>
      <div className="proj-health-value">
        <Status tone={deploy.tone}>{deploy.label}</Status>
      </div>
      {deploy.timeLabel ? <div className="proj-health-sub">{deploy.timeLabel}</div> : null}
    </Card>
  );
}

function MissionsCard({ missions }) {
  return (
    <Card id="missions" icon={Activity} label="Missions" tone={missions.tone} tooltip={missionsTooltip(missions)}>
      <div className="proj-health-value health-plain">
        <span className={"health-" + missions.tone} data-success-rate={missions.successRate == null ? "" : String(missions.successRate)}>{missions.percentLabel}</span>
        <span className="proj-health-name" data-success-window="all">all time</span>
      </div>
      <div className="proj-health-row">
        <span className="proj-health-name">7d</span>
        <span className="proj-health-spend" data-spend-window="7d">{missions.spend7dLabel}</span>
      </div>
      <div className="proj-health-row">
        <span className="proj-health-name">30d</span>
        <span className="proj-health-spend" data-spend-window="30d">{missions.spend30dLabel}</span>
      </div>
    </Card>
  );
}

export function ProjectHealthCards({ overview, error, busy, onRefresh }) {
  const model = overview ? presentOverview(overview) : null;
  return (
    <section className="proj-health" data-project-health="1" aria-label="Project health" aria-busy={busy ? "true" : "false"}>
      <div className="proj-health-bar">
        <div className="proj-health-kicker">Health</div>
        <Button
          variant="ghost"
          size="sm"
          className="proj-health-refresh"
          onClick={onRefresh}
          disabled={busy}
          aria-label="Refresh health"
          data-action="refresh-overview"
        >
          <RefreshCw size={14} strokeWidth={1.75} className={busy ? "animate-spin" : ""} aria-hidden="true" />
          Refresh
        </Button>
      </div>
      {error ? <div className="proj-health-error" role="alert" data-project-health-error="1">{error}</div> : null}
      {!model && !error ? <div className="ui-state" role="status">Loading health…</div> : null}
      {model ? (
        <div className="proj-health-grid">
          <EnvironmentsCard rows={model.environments} />
          <CiCard ci={model.ci} />
          <DeployCard deploy={model.deploy} />
          <MissionsCard missions={model.missions} />
        </div>
      ) : null}
    </section>
  );
}
