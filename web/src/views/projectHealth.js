// View model for the project Overview health cards.
// Renders only public status fields. Ids, secrets, and cache timestamps stay out.

const GOOD = new Set(["healthy", "up", "ok", "pass", "passing", "success", "succeeded"]);
const BAD = new Set(["unhealthy", "down", "fail", "failing", "error", "failure", "failed"]);
const ACTIVE = new Set(["pending", "queued", "in_progress", "running", "waiting"]);
const NEUTRAL = new Set(["unknown", "unavailable", "cancelled", "canceled", "not_configured", "none", "skipped"]);

const TONE_RANK = { bad: 3, active: 2, neutral: 1, good: 0 };

function norm(status) {
  return String(status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function textOf(value) {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "object") return textOf(value.conclusion || value.status || value.state || "");
  return "";
}

export function healthTone(status) {
  const raw = norm(status);
  if (!raw || NEUTRAL.has(raw)) return "neutral";
  if (GOOD.has(raw)) return "good";
  if (BAD.has(raw)) return "bad";
  if (ACTIVE.has(raw)) return "active";
  const parts = raw.split("_").filter(Boolean);
  if (parts.some((part) => BAD.has(part))) return "bad";
  if (parts.some((part) => GOOD.has(part))) return "good";
  if (parts.some((part) => ACTIVE.has(part))) return "active";
  return "neutral";
}

export function healthLabel(status) {
  const raw = norm(status);
  return raw ? raw.replace(/_/g, " ") : "unknown";
}

function latencyMs(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function count(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

function usdNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function formatUsd(value) {
  const n = usdNumber(value);
  const sign = n < 0 ? "-" : "";
  return sign + "$" + Math.abs(n).toFixed(2);
}

export function formatAgo(at, now = Date.now()) {
  if (!at) return "";
  const t = new Date(at).getTime();
  if (!Number.isFinite(t)) return "";
  const s = Math.floor((now - t) / 1000);
  if (s < 0) return "";
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

function envName(env) {
  const name = String(env?.name || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  return name.slice(0, 80) || "Environment";
}

export function environmentRows(environments) {
  const list = Array.isArray(environments) ? environments : [];
  return list.map((env) => {
    const status = textOf(env?.health?.status) || "unknown";
    return {
      name: envName(env),
      status: healthLabel(status),
      tone: healthTone(status),
      latencyMs: latencyMs(env?.health?.latencyMs),
    };
  });
}

function runSignal(run) {
  if (typeof run === "string" || typeof run === "number") {
    const label = healthLabel(run);
    return { label: label === "unknown" && !norm(run) ? "none" : label, tone: healthTone(run) };
  }
  if (!run || typeof run !== "object") return { label: "none", tone: "neutral" };
  const status = norm(textOf(run.status));
  const conclusion = norm(textOf(run.conclusion));
  const finished = status === "completed" || status === "done";
  const raw = (finished && conclusion) ? conclusion : (status || conclusion);
  if (!raw) return { label: "none", tone: "neutral" };
  return { label: healthLabel(raw), tone: healthTone(raw) };
}

function prNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === "string" && /^\d{1,8}$/.test(value.trim())) return value.trim();
  return "";
}

function prTitle(value) {
  return String(value || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
}

function ciAvailable(ci) {
  const availability = norm(ci?.availability);
  if (!ci || typeof ci !== "object" || !availability) return false;
  return availability !== "unavailable" && availability !== "unknown" && availability !== "error";
}

export function ciSummary(ci) {
  if (!ciAvailable(ci)) {
    return {
      unavailable: true,
      availability: "unavailable",
      baseBranch: "",
      baseLabel: "unavailable",
      baseTone: "neutral",
      prCount: 0,
      prCountLabel: "",
      worstLabel: "",
      worstTone: "neutral",
      prs: [],
    };
  }
  const base = runSignal(ci.baseRun);
  const prs = (Array.isArray(ci.openPrs) ? ci.openPrs : []).map((pr) => {
    const signal = runSignal({ status: textOf(pr?.status) || textOf(pr?.conclusion) || "unknown", conclusion: textOf(pr?.conclusion) });
    return {
      number: prNumber(pr?.number),
      title: prTitle(pr?.title),
      status: signal.label,
      tone: signal.tone,
    };
  });
  let worst = null;
  for (const pr of prs) {
    if (!worst || TONE_RANK[pr.tone] > TONE_RANK[worst.tone]) worst = pr;
  }
  const prCount = prs.length;
  return {
    unavailable: false,
    availability: healthLabel(ci.availability),
    baseBranch: String(ci.baseBranch || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 80),
    baseLabel: base.label,
    baseTone: base.tone,
    prCount,
    prCountLabel: prCount === 1 ? "1 PR" : prCount + " PRs",
    worstLabel: worst ? worst.status : "none",
    worstTone: worst ? worst.tone : "neutral",
    prs,
  };
}

function timeValue(at) {
  const t = new Date(at || 0).getTime();
  return Number.isFinite(t) && at ? t : 0;
}

export function latestDeploy(environments, now = Date.now()) {
  const list = Array.isArray(environments) ? environments : [];
  const rows = list.map((env) => {
    const status = textOf(env?.deploy?.status) || "not_configured";
    return {
      name: envName(env),
      status: healthLabel(status),
      tone: healthTone(status),
      raw: norm(status),
      at: env?.deploy?.at || null,
    };
  });
  const configured = rows.filter((row) => row.raw && row.raw !== "not_configured");
  if (!configured.length) {
    return { kind: "not_configured", label: "not configured", tone: "neutral", timeLabel: "", name: "" };
  }
  const readable = configured.filter((row) => row.raw !== "unavailable");
  if (!readable.length) {
    return { kind: "unavailable", label: "unavailable", tone: "neutral", timeLabel: "", name: "" };
  }
  readable.sort((a, b) => timeValue(a.at) - timeValue(b.at));
  const top = readable[readable.length - 1];
  return {
    kind: "status",
    label: top.status,
    tone: top.tone,
    timeLabel: formatAgo(top.at, now),
    name: top.name,
  };
}

export function missionsSummary(missions) {
  const rateRaw = missions?.successRate;
  const rateNum = rateRaw == null || rateRaw === "" ? null : Number(rateRaw);
  const successRate = rateNum == null || !Number.isFinite(rateNum) ? null : Math.min(1, Math.max(0, rateNum));
  let tone = "neutral";
  if (successRate === 1) tone = "good";
  else if (successRate === 0) tone = "bad";
  else if (successRate != null) tone = "active";
  const done = count(missions?.done);
  const failed = count(missions?.failed);
  const stopped = count(missions?.stopped);
  const spend7dUsd = usdNumber(missions?.spend7dUsd);
  const spend30dUsd = usdNumber(missions?.spend30dUsd);
  return {
    successRate,
    percentLabel: successRate == null ? "—" : Math.round(successRate * 100) + "%",
    tone,
    done,
    failed,
    stopped,
    spend7dLabel: formatUsd(spend7dUsd),
    spend30dLabel: formatUsd(spend30dUsd),
  };
}

export function presentOverview(resource, now = Date.now()) {
  const environments = environmentRows(resource?.environments);
  const ci = ciSummary(resource?.ci);
  const deploy = latestDeploy(resource?.environments, now);
  const missions = missionsSummary(resource?.missions);
  return { environments, ci, deploy, missions };
}

export function environmentsTooltip(rows) {
  if (!rows?.length) return "No environments.";
  return rows.map((row) => row.name + " · " + row.status + (row.latencyMs == null ? "" : " · " + row.latencyMs + " ms")).join("\n");
}

export function ciTooltip(ci) {
  if (!ci || ci.unavailable) return "CI status is unavailable.";
  const lines = [];
  const base = [ci.baseBranch, ci.baseLabel].filter(Boolean).join(" · ");
  if (base) lines.push(base);
  const shown = ci.prs.slice(0, 8);
  for (const pr of shown) {
    const num = pr.number ? "#" + pr.number : "PR";
    lines.push([num, pr.title, pr.status].filter(Boolean).join(" · "));
  }
  if (ci.prs.length > shown.length) lines.push("+" + (ci.prs.length - shown.length) + " more");
  return lines.join("\n") || "No CI runs.";
}

export function deployTooltip(deploy) {
  if (!deploy || deploy.kind === "not_configured") return "No deploy is configured.";
  if (deploy.kind === "unavailable") return "Deploy status is unavailable.";
  return [deploy.name, deploy.label, deploy.timeLabel].filter(Boolean).join(" · ");
}

export function missionsTooltip(missions) {
  if (!missions) return "No finished missions yet.";
  return missions.done + " done · " + missions.failed + " failed · " + missions.stopped + " stopped\n7d " + missions.spend7dLabel + " · 30d " + missions.spend30dLabel;
}

const SECRET = /token|secret|bearer|authorization|api[_ -]?key|dokploy|external ?id|stderr|private key|password/i;

export function overviewErrorText(err) {
  const raw = String(err && typeof err === "object" ? (err.message || "") : (err || "")).replace(/\s+/g, " ").trim();
  if (!raw || raw === "[object Object]" || raw.length > 180 || SECRET.test(raw)) return "Overview unavailable";
  return raw;
}
