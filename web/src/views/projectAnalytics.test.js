
import test from "node:test";
import assert from "node:assert/strict";
import { aggregateAnalytics, kyivParts } from "./projectAnalytics.js";

const now = Date.parse("2027-01-02T12:00:00Z");
const data = {
  missions: [
    { at: "2027-01-01T22:30:00Z", type: "code", status: "done", tokens: 100, durationSec: 120 },
    { at: "2027-01-02T10:00:00Z", type: "review", status: "stopped", tokens: 50, durationSec: 60 },
    { at: "2026-12-10T10:00:00Z", type: "code", status: "done", tokens: 20, durationSec: 30 },
    { at: "2026-11-15T10:00:00Z", type: "code", status: "failed", tokens: 10, durationSec: 10 },
  ],
  pulls: { availability: "ok", items: [{ at: "2027-01-01T10:00:00Z", state: "merged", mergedAt: "2027-01-01T11:00:00Z" }] },
  runs: { availability: "ok", items: [{ at: "2027-01-01T10:00:00Z", conclusion: "success", durationSec: 60 }] },
  deploys: { availability: "not_configured", items: [] },
};

test("project analytics periods use Kyiv calendar boundaries", () => {
  assert.deepEqual(kyivParts("2027-01-01T22:30:00Z"), { day: "2027-01-02", hour: 0 });
  assert.deepEqual(kyivParts("2026-07-01T21:30:00Z"), { day: "2026-07-02", hour: 0 });
  const hour = aggregateAnalytics(data, "hour", now);
  assert.equal(hour.start, "2026-12-27");
  assert.equal(hour.days.length, 7);
  assert.equal(hour.hours.get("2027-01-02")[0], 1);
  assert.equal(hour.missions.total, 2);
  assert.equal(hour.missions.tokens, 150);
  assert.equal(hour.missions.successRate, 0.5);
  assert.equal(hour.pulls.medianMerge, 3600);
  const day = aggregateAnalytics(data, "day", now);
  assert.equal(day.series.length, 30);
  assert.equal(day.missions.total, 3);
  const week = aggregateAnalytics(data, "week", now);
  assert.equal(week.series.length, 8);
  assert.equal(week.series[7].key, "2026-12-28");
  assert.equal(week.start, "2026-11-09");
  assert.equal(week.missions.total, 4);
});

test("empty projects produce zeroed analytics", () => {
  for (const mode of ["hour", "day", "week"]) {
    const m = aggregateAnalytics(null, mode, now);
    assert.equal(m.missions.total, 0);
    assert.equal(m.missions.successRate, null);
    assert.equal(m.code.avgDuration, null);
    assert.equal(m.ci.rate, null);
  }
});
