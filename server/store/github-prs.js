// Read-only GitHub pull request state (open / merged / closed) and CI rollup,
// looked up with the gh CLI that the hub already uses for PR detection.
import { execFile } from "node:child_process";
import { buildAgentEnv } from "./agent-env.js";

const PR_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/;
const TTL_MS = 5 * 60 * 1000;
const cache = new Map();

function ghView(url) {
  return new Promise((resolve) => {
    execFile("gh", ["pr", "view", url, "--json", "state,title,mergedAt,closedAt,isDraft,statusCheckRollup,headRefName"], {
      timeout: 12000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...buildAgentEnv({ baseEnv: process.env }), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
    }, (err, stdout) => {
      if (err) return resolve({ error: String(err.message || err).split("\n")[0].slice(0, 160) });
      try { resolve(JSON.parse(String(stdout))); } catch { resolve({ error: "bad gh response" }); }
    });
  });
}

// Swarm publishes its own "Swarm / review" commit status; it is a review result, not CI.
export function isSwarmReviewStatus(check) {
  const label = String(check?.context || check?.name || "").trim().toLowerCase();
  return label === "swarm / review";
}

export function ciChecksOnly(rollup) {
  return (Array.isArray(rollup) ? rollup : []).filter((c) => !isSwarmReviewStatus(c));
}

export function ciState(rollup) {
  const list = ciChecksOnly(rollup);
  if (!list.length) return "none";
  let pending = false;
  for (const c of list) {
    const status = String(c.status || "").toUpperCase();
    const concl = String(c.conclusion || c.state || "").toUpperCase();
    if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(concl)) return "failing";
    if (status && status !== "COMPLETED") pending = true;
    if (["PENDING", "EXPECTED"].includes(concl)) pending = true;
  }
  return pending ? "pending" : "passing";
}

export async function pullStates(urls) {
  const list = [...new Set((urls || []).map((u) => String(u || "").trim()).filter((u) => PR_RE.test(u)))].slice(0, 40);
  const out = {};
  await Promise.all(list.map(async (url) => {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < TTL_MS) { out[url] = hit.value; return; }
    const r = await ghView(url);
    let value;
    if (r.error) {
      value = { url, state: "unknown", ci: "unknown", error: r.error };
    } else {
      const raw = String(r.state || "").toUpperCase();
      value = {
        url,
        state: raw === "MERGED" ? "merged" : raw === "CLOSED" ? "closed" : r.isDraft ? "draft" : "open",
        title: r.title || null,
        branch: r.headRefName || null,
        mergedAt: r.mergedAt || null,
        ci: ciState(r.statusCheckRollup),
        checks: ciChecksOnly(r.statusCheckRollup).length,
      };
    }
    if (!r.error) cache.set(url, { at: Date.now(), value });
    out[url] = value;
  }));
  return out;
}
