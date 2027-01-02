import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Activity, CalendarDays, CalendarRange, ChevronRight, Clock3, GitBranch, GitPullRequest, RefreshCw, Rocket, Zap } from "lucide-react";
import { Button, Hint, PageToolbar, Segmented } from "../ui/index.js";
import { getProjectAnalytics } from "../api.js";
import { takePrefetched } from "../projectPrefetch.js";
import { environmentsTooltip, healthTone, latestDeploy, ciSummary } from "./projectHealth.js";
import {
  PERIODS, addDays, aggregateAnalytics, formatDay, formatDuration, formatTokens,
  percent, weekday, weekStart,
} from "./projectAnalytics.js";
import "./project-overview.css";

function Head({ icon: Icon, children, right }) {
  return (
    <div className="po-head">
      <div className="proj-health-card-head">
        <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
        <span>{children}</span>
      </div>
      {right ? <div className="po-meta">{right}</div> : null}
    </div>
  );
}

function Value({ children, unit, text = false }) {
  return (
    <div className={"po-value" + (text ? " po-value-text" : "")}>
      <span>{children}</span>
      {unit ? <small>{unit}</small> : null}
    </div>
  );
}

function coords(values, w, h, max) {
  const top = 5, bottom = h - 3;
  return values.map((v, i) => [
    values.length === 1 ? w / 2 : 2 + (i * (w - 4)) / (values.length - 1),
    bottom - (max ? (v / max) * (bottom - top) : 0),
  ]);
}
function pathOf(points) {
  return points.map((p, i) => (i ? "L" : "M") + p[0].toFixed(2) + " " + p[1].toFixed(2)).join(" ");
}

function Spark({ values, color, label }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const max = Math.max(0, ...values);
  const points = coords(values, 300, 48, max);
  const line = pathOf(points);
  return (
    <div className="po-spark" style={{ color }}>
      <svg viewBox="0 0 300 48" preserveAspectRatio="none" role="img" aria-label={label}>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity=".25" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={line + " L298 45 L2 45 Z"} fill={"url(#" + id + ")"} />
        <path d={line} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function Stage({ id, icon, title, last = false, children, footer, health = {} , tooltip }) {
  const body = (
    <section className="glass po-card po-stage" data-pipeline-stage={id} {...health}>
      <Head icon={icon}>{title}</Head>
      {children}
      <div className="po-foot">{footer}</div>
    </section>
  );
  return (
    <div className="po-step">
      {tooltip ? <Hint content={<span className="proj-health-tip">{tooltip}</span>}><div className="po-hint">{body}</div></Hint> : body}
      {!last ? <ChevronRight className="po-arrow" size={16} strokeWidth={1.75} aria-hidden="true" /> : null}
    </div>
  );
}

function sectionAvailable(section) {
  return section && (section.availability === "ok" || section.availability === "partial");
}
function unavailableText(section, loading) {
  if (loading) return "Loading…";
  if (!section) return "Unavailable";
  if (section.availability === "no_repo") return "No GitHub repository";
  return "Unavailable";
}

function level(value, max) {
  if (!value || !max) return 0;
  const r = value / max;
  if (r <= 0.2) return 1;
  if (r <= 0.45) return 2;
  if (r <= 0.75) return 3;
  return 4;
}

function HeatCell({ value, max, label, show = false }) {
  const l = level(value, max);
  const title = label + ": " + value + (value === 1 ? " mission" : " missions");
  return (
    <span className={"po-cell po-level-" + l} title={title} role="img" aria-label={title}>
      {show && value > 0 ? value : null}
    </span>
  );
}

function Heatmap({ model }) {
  const { mode } = model;
  let columns, rows, labels;
  if (mode === "hour") {
    columns = Array.from({ length: 24 }, (_, i) => i);
    labels = columns.map((h) => h % 3 === 0 ? String(h).padStart(2, "0") + ":00" : "");
    rows = model.days.map((day) => ({
      key: day, label: formatDay(day),
      cells: columns.map((h) => ({
        key: h, value: model.hours.get(day)?.[h] || 0,
        label: formatDay(day) + " " + String(h).padStart(2, "0") + ":00",
      })),
    }));
  } else if (mode === "day") {
    const first = weekStart(model.start);
    const count = Math.round((Date.parse(weekStart(model.end)) - Date.parse(first)) / (7 * 86400000)) + 1;
    columns = Array.from({ length: count }, (_, i) => addDays(first, i * 7));
    labels = columns.map((d) => formatDay(d < model.start ? model.start : d));
    const byDay = new Map(model.series.map((s) => [s.key, s.missions]));
    rows = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((name, i) => ({
      key: name, label: name,
      cells: columns.map((week) => {
        const day = addDays(week, i);
        return byDay.has(day) ? { key: day, value: byDay.get(day), label: formatDay(day) } : { key: day, outside: true };
      }),
    }));
  } else {
    labels = model.series.map((s) => formatDay(s.key));
    columns = model.series;
    rows = [
      { key: "missions", label: "All" },
      { key: "code", label: "Code" },
      { key: "review", label: "Reviews" },
    ].map((r) => ({
      key: r.key, label: r.label,
      cells: model.series.map((s, i) => ({
        key: s.key, value: s[r.key],
        label: r.label + ", week of " + formatDay(s.key) + (i === model.series.length - 1 ? " (current)" : ""),
      })),
    }));
  }
  const max = Math.max(0, ...rows.flatMap((r) => r.cells.map((c) => c.value || 0)));
  return (
    <div className="po-card glass po-activity" data-overview-chart="activity">
      <Head icon={CalendarDays} right={"Kyiv time · per " + mode}>
        {mode === "hour" ? "Activity by hour" : mode === "day" ? "Activity by day" : "Activity by week"}
      </Head>
      <div className="po-heat-scroll">
        <div className={"po-heat po-heat-" + mode} style={{ "--po-cols": columns.length }}>
          {rows.map((r) => (
            <div className="po-heat-row" key={r.key}>
              <span className="po-heat-label">{r.label}</span>
              {r.cells.map((c) => c.outside
                ? <span key={c.key} className="po-cell po-cell-outside" aria-hidden="true" />
                : <HeatCell key={c.key} value={c.value} max={max} label={c.label} show={mode !== "hour"} />)}
              {mode === "hour" ? <span className="po-heat-count">{r.cells.reduce((a, c) => a + c.value, 0)}</span> : null}
            </div>
          ))}
          <div className="po-heat-row po-heat-axis" aria-hidden="true">
            <span />
            {labels.map((l, i) => <span key={i}>{l}</span>)}
            {mode === "hour" ? <span /> : null}
          </div>
        </div>
      </div>
      <div className="po-foot">
        <span>{model.missions.total ? model.missions.total + " missions · " + max + " peak per " + mode : "No missions in this period"}</span>
        <span className="po-scale" aria-hidden="true">Less {[0, 1, 2, 3, 4].map((l) => <i key={l} className={"po-level-" + l} />)} More</span>
      </div>
    </div>
  );
}

function TokenChart({ model }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const data = model.chart;
  const w = 560, h = 120;
  const totals = data.map((d) => d.codeTokens + d.reviewTokens);
  const max = Math.max(0, ...totals);
  const code = coords(data.map((d) => d.codeTokens), w, h, max);
  const total = coords(totals, w, h, max);
  const base = code.map((p) => [p[0], h - 3]).reverse();
  const codeArea = pathOf([...code, ...base]) + " Z";
  const reviewArea = pathOf([...total, ...[...code].reverse()]) + " Z";
  const ticks = data.length <= 8
    ? data.map((_, i) => i)
    : [0, Math.floor((data.length - 1) / 3), Math.floor(2 * (data.length - 1) / 3), data.length - 1];
  return (
    <section className="glass po-card po-tokens" data-overview-chart="tokens">
      <Head icon={Zap} right={model.mode === "hour" ? "By hour of day" : model.mode === "day" ? "By day" : "By week"}>Tokens</Head>
      <div className="po-row po-token-total">
        <div title="Excluding cached tokens"><Value unit="tokens">{formatTokens(model.missions.tokens)}</Value></div>
        <div className="po-legend">
          <span className="po-code"><i />Code {formatTokens(model.code.tokens)}</span>
          <span className="po-review"><i />PR reviews {formatTokens(model.review.tokens)}</span>
        </div>
      </div>
      <div className="po-token-chart">
        <svg viewBox={"0 0 " + w + " " + h} preserveAspectRatio="none" role="img" aria-label={"Token usage, " + formatTokens(model.missions.tokens) + " tokens"}>
          <defs>
            <linearGradient id={id + "c"} x1="0" x2="0" y1="0" y2="1"><stop offset="0%" className="po-stop-code" stopOpacity=".4" /><stop offset="100%" className="po-stop-code" stopOpacity=".12" /></linearGradient>
            <linearGradient id={id + "r"} x1="0" x2="0" y1="0" y2="1"><stop offset="0%" className="po-stop-review" stopOpacity=".35" /><stop offset="100%" className="po-stop-review" stopOpacity=".15" /></linearGradient>
          </defs>
          <path d={reviewArea} fill={"url(#" + id + "r)"} />
          <path d={codeArea} fill={"url(#" + id + "c)"} />
          <path d={pathOf(code)} className="po-line-code" vectorEffect="non-scaling-stroke" />
          <path d={pathOf(total)} className="po-line-review" vectorEffect="non-scaling-stroke" />
          {data.map((d, i) => {
            const x = i === 0 ? 0 : (total[i - 1][0] + total[i][0]) / 2;
            const end = i === data.length - 1 ? w : (total[i][0] + total[i + 1][0]) / 2;
            return <rect key={d.key} x={x} y="0" width={Math.max(0, end - x)} height={h} fill="transparent">
              <title>{(model.mode === "hour" ? d.label + ":00" : d.label) + " · Code " + formatTokens(d.codeTokens) + " · PR reviews " + formatTokens(d.reviewTokens)}</title>
            </rect>;
          })}
        </svg>
      </div>
      <div className="po-axis" aria-hidden="true">
        {ticks.map((i, n) => (
          <span key={i} style={{
            left: (data.length === 1 ? 50 : (i / (data.length - 1)) * 100) + "%",
            transform: n === 0 ? "none" : n === ticks.length - 1 ? "translateX(-100%)" : "translateX(-50%)",
          }}>{model.mode === "hour" ? data[i].label + ":00" : data[i].label}</span>
        ))}
      </div>
    </section>
  );
}

function Duration({ model }) {
  return (
    <section className="glass po-card po-duration" data-overview-chart="duration">
      <Head icon={Clock3}>Duration &amp; success</Head>
      <div className="po-duration-grid">
        {[["Code", model.code, "code"], ["PR reviews", model.review, "review"]].map(([name, m, cls]) => (
          <div className={"po-duration-item po-" + cls} key={name}>
            <div className="po-duration-name">{name}</div>
            <Value unit={m.avgDuration == null ? "" : "avg"}>{formatDuration(m.avgDuration)}</Value>
            <div className="po-row po-meta">
              <span>Success</span>
              <span>{m.finished ? percent(m.successRate) + " · " + m.done + "/" + m.finished + " finished" : "—"}</span>
            </div>
            <div className="po-progress"><i style={{ width: ((m.successRate || 0) * 100) + "%" }} /></div>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function ProjectOverview({ projectId, overview, error, busy, onRefresh, onOpenSettings }) {
  const [mode, setMode] = useState("hour");
  const [data, setData] = useState(null);
  const [analyticsError, setAnalyticsError] = useState("");
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);

  const pollRef = useRef(null);
  const load = useCallback(async (force = false, attempt = 0) => {
    const token = ++seq.current;
    if (attempt === 0) setLoading(true);
    try {
      const prefetched = !force && attempt === 0 ? takePrefetched(projectId, "analytics") : null;
      const result = await (prefetched || getProjectAnalytics(projectId, force));
      if (token !== seq.current) return;
      if (!result || !Array.isArray(result.missions)) throw new Error("Analytics unavailable");
      setData(result);
      setAnalyticsError("");
      // The server answered with cached data and is refreshing it in the background.
      if (result.refreshing && attempt < 20) {
        clearTimeout(pollRef.current);
        pollRef.current = setTimeout(() => { if (token === seq.current) load(false, attempt + 1); }, 1500);
      }
    } catch {
      if (token === seq.current) setAnalyticsError("Project analytics unavailable");
    } finally {
      if (token === seq.current && attempt === 0) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    setData(null);
    setAnalyticsError("");
    load(false);
    return () => { seq.current += 1; clearTimeout(pollRef.current); };
  }, [load]);

  const model = useMemo(() => aggregateAnalytics(data, mode, data?.generatedAt ? Date.parse(data.generatedAt) : Date.now()), [data, mode]);
  const period = PERIODS.find((p) => p.value === mode) || PERIODS[0];
  const ci = ciSummary(overview?.ci);
  const deploy = latestDeploy(overview?.environments);
  const envs = Array.isArray(overview?.environments) ? overview.environments : [];
  const env = envs[0] || null;
  const prOk = sectionAvailable(data?.pulls);
  const ciOk = sectionAvailable(data?.runs);
  const deployOk = sectionAvailable(data?.deploys);
  const limited = data?.pulls?.truncated || data?.runs?.truncated;
  const partial = [data?.pulls, data?.runs, data?.deploys].some((s) => s?.availability === "partial");
  const dash = "—";

  return (
    <section className="po-overview" data-project-health="1" data-overview-period={mode} aria-label="Project overview" aria-busy={busy || loading ? "true" : "false"}>
      <PageToolbar className="po-toolbar">
        <div className="po-period">
          <span className="proj-health-kicker">{period.description}</span>
          <span className="po-meta">{formatDay(model.start)} – {formatDay(model.end)}</span>
        </div>
        <div className="page-toolbar-end po-toolbar-end">
          <div data-overview-switch="1">
            <Segmented
              chips
              row
              ariaLabel="Overview period"
              options={PERIODS.map((p) => ({ ...p, icon: { hour: Clock3, day: CalendarDays, week: CalendarRange }[p.value], selected: mode === p.value, onSelect: () => setMode(p.value), tooltip: p.description }))}
            />
          </div>
          <Button
            variant="ghost" size="sm" className="proj-health-refresh"
            onClick={() => { onRefresh?.(); load(true); }}
            disabled={busy || loading}
            aria-label="Refresh health" data-action="refresh-overview"
          >
            <RefreshCw size={14} strokeWidth={1.75} className={busy || loading ? "animate-spin" : ""} aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </PageToolbar>

      {error ? <div className="proj-health-error" role="alert" data-project-health-error="1">{error}</div> : null}
      {analyticsError ? <div className="proj-health-error" role="alert">{analyticsError}</div> : null}
      {limited || partial ? <div className="po-meta" role="status">{partial ? "Some repository or deployment data is unavailable. " : ""}{limited ? "Showing the most recent GitHub results; some counts may be incomplete." : ""}</div> : null}

      <div className="po-pipeline">
        <Stage id="mission" icon={Activity} title="Mission"
          health={{ "data-health-card": "missions", "data-health-tone": healthTone(model.missions.failed ? "failed" : model.missions.total ? "success" : "unknown") }}
          footer={<><span>{data ? model.missions.done + " completed" : dash}</span><span>{data && model.missions.total ? percent(model.missions.successRate) + " success" : dash}</span></>}>
          <Value unit="missions" ><span data-success-rate={model.missions.successRate ?? ""}>{data ? model.missions.total : dash}</span></Value>
          <Spark values={model.trend.map((d) => d.missions)} color="var(--accent)" label="Mission activity" />
        </Stage>

        <Stage id="pull" icon={GitPullRequest} title="Pull request"
          footer={prOk
            ? <><span>{model.pulls.merged} merged · {model.pulls.open} open</span><span>{model.pulls.medianMerge == null ? "" : formatDuration(model.pulls.medianMerge) + " to merge"}</span></>
            : <span>{unavailableText(data?.pulls, loading && !data)}</span>}>
          <Value unit="opened">{prOk ? model.pulls.total : dash}</Value>
          <Spark values={model.trend.map((d) => d.pulls)} color="var(--log-agent-3)" label="Pull requests opened" />
        </Stage>

        <Stage id="ci" icon={GitBranch} title="Swarm CI"
          health={{ "data-health-card": "ci", "data-health-tone": ci.baseTone }}
          tooltip="Pass rate of CI runs on branches and pull requests created by Swarm missions. The footer shows the latest CI status of the default branch."
          footer={<><span title="Latest CI run on the default branch">{overview ? (ci.unavailable ? "CI unavailable" : (ci.baseBranch || "Base") + " · " + ci.baseLabel) : dash}</span><span>{ciOk ? (model.ci.total ? "Swarm · " + model.ci.total + " runs" + (model.ci.avgDuration != null ? " · " + formatDuration(model.ci.avgDuration) + " avg" : "") : "No Swarm CI runs") : unavailableText(data?.runs, loading && !data)}</span></>}>
          <Value unit="passed">{ciOk && model.ci.total ? percent(model.ci.rate) : dash}</Value>
          <Spark values={model.trend.map((d) => d.runs)} color="var(--log-agent-1)" label="Swarm CI workflow runs" />
        </Stage>

        <Stage id="deploy" icon={Rocket} title="Deploy" last
          health={{ "data-health-card": "deploy", "data-health-tone": deploy.tone }}
          tooltip={overview ? environmentsTooltip(envs.map((e) => ({ name: e.name, status: e.health?.status || "unknown", latencyMs: e.health?.latencyMs }))) : ""}
          footer={<>
            <span>{deployOk ? model.deploys.total + (model.deploys.total === 1 ? " deployment" : " deployments") : deploy.kind === "not_configured" ? "Dokploy not linked" : "History unavailable"}</span>
            {deploy.kind === "not_configured" ? <button type="button" className="po-link" onClick={onOpenSettings}>Settings</button> : <span>{deploy.timeLabel}</span>}
          </>}>
          {deployOk
            ? <Value unit="deployments">{model.deploys.total}</Value>
            : <Value text>{overview ? deploy.label : dash}</Value>}
          <div className="po-deploy-state">
            {deployOk ? <div className="po-row po-meta"><span>Latest deploy</span><span>{deploy.label}</span></div> : null}
            {env ? (
              <div className="po-row po-env" data-env-name={env.name}>
                <span className="po-truncate">{env.name}{envs.length > 1 ? " +" + (envs.length - 1) : ""}</span>
                <span className="proj-health-status health-neutral">
                  <span className={"health-dot po-dot-" + healthTone(env.health?.status)} aria-hidden="true" />
                  <span>{env.health?.status || "unknown"}</span>
                  {env.health?.latencyMs != null ? <span>· {Math.round(env.health.latencyMs)} ms</span> : null}
                </span>
              </div>
            ) : <div className="po-meta">{overview ? "No environments" : busy ? "Loading…" : "Environment status unavailable"}</div>}
            {deployOk && model.deploys.total > 0 ? <Spark values={model.trend.map((d) => d.deploys)} color="var(--log-agent-2)" label="Deployments" /> : null}
          </div>
        </Stage>
      </div>

      {data ? (
        <div className="po-bottom">
          <Heatmap model={model} />
          <TokenChart model={model} />
          <Duration model={model} />
        </div>
      ) : loading ? <div className="ui-state" role="status">Loading analytics…</div> : null}
    </section>
  );
}
