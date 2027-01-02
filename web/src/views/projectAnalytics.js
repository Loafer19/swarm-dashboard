
// Aggregation for the project Overview. All calendar boundaries use Kyiv time.
export const PERIODS = [
  { value: "hour", label: "Hour", description: "Last 7 days · by hour" },
  { value: "day", label: "Day", description: "Last 30 days · by day" },
  { value: "week", label: "Week", description: "Last 8 weeks · by week" },
];

const formatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Kiev",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
});
const dateLabel = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

export function kyivParts(value) {
  const ms = typeof value === "number" ? value : Date.parse(value || "");
  if (!Number.isFinite(ms)) return null;
  const p = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: p.year + "-" + p.month + "-" + p.day, hour: Number(p.hour) % 24 };
}
export function addDays(day, n) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function weekday(day) {
  return (new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7;
}
export function weekStart(day) {
  return addDays(day, -weekday(day));
}
export function formatDay(day) {
  return day ? dateLabel.format(new Date(day + "T00:00:00Z")) : "";
}
const arr = (v) => Array.isArray(v) ? v : [];
const sum = (v) => v.reduce((a, b) => a + b, 0);
function avg(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x) && x >= 0);
  return v.length ? sum(v) / v.length : null;
}
function median(values) {
  const v = values.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const i = Math.floor(v.length / 2);
  return v.length % 2 ? v[i] : (v[i - 1] + v[i]) / 2;
}
const MISSION_FAILED = new Set(["failed", "error"]);
const MISSION_STOPPED = new Set(["stopped", "budget_stopped", "cancelled", "canceled", "rejected"]);
function missionSummary(list) {
  const done = list.filter((m) => m.status === "done").length;
  const failed = list.filter((m) => MISSION_FAILED.has(m.status)).length;
  const stopped = list.filter((m) => MISSION_STOPPED.has(m.status)).length;
  const finished = done + failed + stopped;
  return {
    total: list.length,
    done, failed, stopped, finished,
    active: Math.max(0, list.length - finished),
    successRate: finished ? done / finished : null,
    avgDuration: avg(list.map((m) => m.durationSec)),
    tokens: sum(list.map((m) => Number(m.tokens) || 0)),
  };
}
const CI_FAILED = new Set(["failure", "error", "timed_out", "action_required", "startup_failure"]);

export function aggregateAnalytics(data, mode = "hour", now = Date.now()) {
  const today = kyivParts(now).day;
  let days;
  let bucketKeys;
  if (mode === "week") {
    const current = weekStart(today);
    bucketKeys = Array.from({ length: 8 }, (_, i) => addDays(current, (i - 7) * 7));
    days = [];
    for (let d = bucketKeys[0]; d <= today; d = addDays(d, 1)) days.push(d);
  } else {
    const n = mode === "day" ? 30 : 7;
    days = Array.from({ length: n }, (_, i) => addDays(today, i - n + 1));
    bucketKeys = days;
  }
  const start = days[0];
  const daySet = new Set(days);
  const cache = new Map();
  function parts(at) {
    if (!cache.has(at)) cache.set(at, kyivParts(at));
    return cache.get(at);
  }
  function select(items) {
    return arr(items).filter((item) => {
      const p = parts(item?.at);
      return p && daySet.has(p.day);
    });
  }
  const missions = select(data?.missions);
  const pulls = select(data?.pulls?.items);
  const runs = select(data?.runs?.items);
  const deploys = select(data?.deploys?.items);
  const keyOf = (item) => {
    const p = parts(item.at);
    return mode === "week" ? weekStart(p.day) : p.day;
  };
  const empty = (key, label) => ({
    key, label, missions: 0, code: 0, review: 0, codeTokens: 0, reviewTokens: 0, pulls: 0, runs: 0, deploys: 0,
  });
  const buckets = new Map(bucketKeys.map((k) => [k, empty(k, formatDay(k))]));
  const hours = new Map(days.map((d) => [d, Array(24).fill(0)]));
  const timeline = new Map(mode === "hour" ? days.flatMap((d) => Array.from({ length: 24 }, (_, h) => [d + "T" + h, empty(d + "T" + h, formatDay(d))])) : []);
  function addTrend(item, field) {
    if (mode !== "hour") return;
    const p = parts(item.at);
    timeline.get(p.day + "T" + p.hour)[field] += 1;
  }
  const hourTokens = Array.from({ length: 24 }, (_, h) => empty(String(h), String(h).padStart(2, "0")));

  for (const m of missions) {
    const b = buckets.get(keyOf(m));
    const p = parts(m.at);
    const review = m.type === "review";
    const tokens = Math.max(0, Number(m.tokens) || 0);
    for (const target of mode === "hour" ? [b, hourTokens[p.hour]] : [b]) {
      target.missions += 1;
      if (review) { target.review += 1; target.reviewTokens += tokens; }
      else { target.code += 1; target.codeTokens += tokens; }
    }
    hours.get(p.day)[p.hour] += 1;
    addTrend(m, "missions");
  }
  for (const p of pulls) buckets.get(keyOf(p)).pulls += 1;
  for (const r of runs) buckets.get(keyOf(r)).runs += 1;
  for (const d of deploys) buckets.get(keyOf(d)).deploys += 1;
  if (mode === "hour") {
    for (const [items, field] of [[pulls, "pulls"], [runs, "runs"], [deploys, "deploys"]]) {
      for (const item of items) {
        hourTokens[parts(item.at).hour][field] += 1;
        addTrend(item, field);
      }
    }
  }

  const passed = runs.filter((r) => r.conclusion === "success").length;
  const failed = runs.filter((r) => CI_FAILED.has(r.conclusion)).length;
  const series = [...buckets.values()];
  return {
    mode, start, end: today, days,
    series,
    // The hourly token chart collects each hour of the day across the seven days.
    // Pipeline sparklines remain chronological.
    trend: mode === "hour" ? [...timeline.values()].slice(0, Math.max(days.indexOf(today) * 24 + kyivParts(now).hour + 1,
      ...[...timeline.values()].map((d, i) => d.missions || d.pulls || d.runs || d.deploys ? i + 1 : 0))) : series,
    chart: mode === "hour" ? hourTokens : series,
    hours,
    missions: missionSummary(missions),
    code: missionSummary(missions.filter((m) => m.type !== "review")),
    review: missionSummary(missions.filter((m) => m.type === "review")),
    pulls: {
      total: pulls.length,
      merged: pulls.filter((p) => p.state === "merged").length,
      open: pulls.filter((p) => p.state === "open").length,
      closed: pulls.filter((p) => p.state === "closed").length,
      medianMerge: median(pulls.filter((p) => p.mergedAt).map((p) => (Date.parse(p.mergedAt) - Date.parse(p.at)) / 1000)),
    },
    ci: {
      total: runs.length, passed, failed,
      rate: passed + failed ? passed / (passed + failed) : null,
      avgDuration: avg(runs.map((r) => r.durationSec)),
    },
    deploys: {
      total: deploys.length,
      done: deploys.filter((d) => ["done", "success", "succeeded"].includes(d.status)).length,
    },
  };
}

export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(1) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
  return String(Math.round(v));
}
export function formatDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return "—";
  if (sec < 60) return Math.round(sec) + " sec";
  if (sec < 3600) {
    const m = sec / 60;
    return (m < 10 ? Number(m.toFixed(1)) : Math.round(m)) + " min";
  }
  if (sec < 86400) return Number((sec / 3600).toFixed(1)) + " h";
  return Number((sec / 86400).toFixed(1)) + " d";
}
export function percent(v) {
  return v == null ? "—" : (v > 0 && v < 1 && Math.round(v * 100) === 100 ? Number((v * 100).toFixed(1)) : Math.round(v * 100)) + "%";
}
