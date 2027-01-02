import assert from "node:assert/strict";
import { capTail, detectPrUrl, stripToolOutputLines } from "../../server/store/run-preview.js";
import { isForeignOrStalePr } from "../../server/store/missions.js";

// 1. Reading CHANGELOG.md via grok readToolCall must NOT stamp PR #73 onto the run.
const changelogReadLine = JSON.stringify({
  type: "tool_call",
  subtype: "completed",
  call_id: "call_read_1",
  tool_call: {
    readToolCall: {
      args: { path: "CHANGELOG.md" },
      result: {
        success: {
          content: "### Security\n- Per-node secrets ([#73](https://github.com/Loafer19/swarm-dashboard/pull/73)).",
        },
      },
    },
  },
});
assert.equal(detectPrUrl(changelogReadLine), null, "readToolCall output must not trigger detectPrUrl");

// 2. Claude user tool_result block containing a PR URL must NOT trigger detectPrUrl.
const claudeToolResult = JSON.stringify({
  type: "user",
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "tu_1", content: "See https://github.com/Loafer19/swarm-dashboard/pull/73" }],
  },
});
assert.equal(detectPrUrl(claudeToolResult), null, "claude tool_result must not trigger detectPrUrl");

// 3. Non-gh-pr shellToolCall (e.g. git log) must NOT trigger detectPrUrl.
const gitLogShell = JSON.stringify({
  type: "tool_call",
  subtype: "completed",
  tool_call: {
    shellToolCall: {
      args: { command: "git log -n 5" },
      result: { success: { stdout: "Merge https://github.com/Loafer19/swarm-dashboard/pull/73\n" } },
    },
  },
});
assert.equal(detectPrUrl(gitLogShell), null, "git log shell output must not trigger detectPrUrl");

// 4. Actual gh pr create shellToolCall and assistant message MUST still be detected.
const ghPrCreateShell = JSON.stringify({
  type: "tool_call",
  subtype: "completed",
  tool_call: {
    shellToolCall: {
      args: { command: "gh pr create --draft --title 'feat: live log'" },
      result: { success: { stdout: "https://github.com/Loafer19/swarm-dashboard/pull/77\n" } },
    },
  },
});
assert.equal(
  detectPrUrl(changelogReadLine + "\n" + ghPrCreateShell),
  "https://github.com/Loafer19/swarm-dashboard/pull/77",
  "gh pr create output must be detected",
);

const assistantLine = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "text", text: "Opened https://github.com/Loafer19/swarm-dashboard/pull/78" }] },
});
assert.equal(
  detectPrUrl(changelogReadLine + "\n" + assistantLine),
  "https://github.com/Loafer19/swarm-dashboard/pull/78",
  "assistant text PR URL must be detected",
);
assert.equal(stripToolOutputLines(changelogReadLine), "", "readToolCall line strips to empty");

// 5. Mission-level ownership and freshness guards.
const mission = {
  id: "msn_new",
  createdAt: "2027-01-01T23:44:08.265Z",
  goal: "Unify live log UI and open a draft PR",
  reviewOnly: false,
  workers: [
    { id: "w1", role: "backend", branch: "swarm/backend-df0e52b1" },
    { id: "w2", role: "frontend", branch: "swarm/frontend-1d081462" },
  ],
};

// Exact #73 scenario: already merged before mission started, different headRefName.
assert.equal(
  isForeignOrStalePr(mission, {
    url: "https://github.com/Loafer19/swarm-dashboard/pull/73",
    state: "MERGED",
    headRefName: "swarm/backend-c7e69078",
    createdAt: "2027-01-01T15:00:00.000Z",
    mergedAt: "2027-01-01T16:30:00.000Z",
  }),
  true,
  "already-merged pre-existing PR #73 must be rejected",
);

// Closed PR must be rejected.
assert.equal(
  isForeignOrStalePr(mission, {
    url: "https://github.com/Loafer19/swarm-dashboard/pull/72",
    state: "CLOSED",
    headRefName: "swarm/frontend-1d081462",
    createdAt: "2027-01-01T23:50:00.000Z",
  }),
  true,
  "closed PR must be rejected",
);

// PR already owned by another mission must be rejected.
const otherPrs = new Set(["https://github.com/loafer19/swarm-dashboard/pull/74"]);
assert.equal(
  isForeignOrStalePr(mission, {
    url: "https://github.com/Loafer19/swarm-dashboard/pull/74",
    state: "OPEN",
    headRefName: "swarm/other-mission-1234",
    createdAt: "2027-01-01T23:50:00.000Z",
  }, { otherMissionPrs: otherPrs }),
  true,
  "PR owned by another mission must be rejected",
);

// Pre-existing OPEN PR on an unrelated branch must be rejected.
assert.equal(
  isForeignOrStalePr(mission, {
    url: "https://github.com/Loafer19/swarm-dashboard/pull/65",
    state: "OPEN",
    headRefName: "feat/unrelated",
    createdAt: "2027-01-01T10:00:00.000Z",
  }),
  true,
  "pre-existing OPEN PR on unrelated branch must be rejected",
);

// Fresh OPEN PR created during this mission on a worker branch MUST be allowed.
assert.equal(
  isForeignOrStalePr(mission, {
    url: "https://github.com/Loafer19/swarm-dashboard/pull/77",
    state: "OPEN",
    headRefName: "swarm/frontend-1d081462",
    createdAt: "2027-01-02T00:05:00.000Z",
  }),
  false,
  "fresh OPEN PR on worker branch must be allowed",
);

// Review-only mission explicitly targeting an existing PR MUST be allowed.
const reviewMission = {
  id: "msn_rev",
  createdAt: "2027-01-02T01:00:00.000Z",
  goal: "Review https://github.com/Loafer19/swarm-dashboard/pull/76",
  reviewOnly: true,
  workers: [],
};
assert.equal(
  isForeignOrStalePr(reviewMission, {
    url: "https://github.com/Loafer19/swarm-dashboard/pull/76",
    state: "OPEN",
    headRefName: "feat/trigger-approval",
    createdAt: "2027-01-01T22:00:00.000Z",
  }, { otherMissionPrs: new Set(["https://github.com/loafer19/swarm-dashboard/pull/76"]) }),
  false,
  "reviewOnly mission targeting existing PR must be allowed",
);


// A PR created and merged DURING this mission on a custom branch (e.g. feat/...) MUST NOT be wiped.
assert.equal(
  isForeignOrStalePr(mission, {
    url: "https://github.com/Loafer19/swarm-dashboard/pull/79",
    state: "MERGED",
    headRefName: "feat/live-log-unification",
    createdAt: "2027-01-02T00:05:00.000Z",
    mergedAt: "2027-01-02T00:25:00.000Z",
  }),
  false,
  "mission's own PR merged during mission on custom branch must be allowed",
);


// 1b. Oversized (>32KB) readToolCall sliced by capTail must STILL not trigger detectPrUrl.
const oversizedReadLine = JSON.stringify({
  type: "tool_call",
  subtype: "completed",
  tool_call: {
    readToolCall: {
      args: { path: "CHANGELOG.md" },
      result: {
        success: {
          content: "x".repeat(40000) + "\n- Security ([#73](https://github.com/Loafer19/swarm-dashboard/pull/73))\n" + "y".repeat(500),
        },
      },
    },
  },
});
assert.equal(detectPrUrl(capTail([oversizedReadLine])), null, "oversized capTail-sliced readToolCall must not trigger detectPrUrl");

assert.equal(
  isForeignOrStalePr(mission, {
    url: "https://github.com/Loafer19/swarm-dashboard/pull/74",
    state: "OPEN",
    headRefName: "swarm/frontend-1d081462",
    createdAt: "2027-01-02T00:05:00.000Z",
  }, { otherMissionPrs: otherPrs }),
  false,
  "mission keeps a PR opened on its own worker branch even if another mission mentioned it first",
);

console.log("pr-reuse smoke: ok");
