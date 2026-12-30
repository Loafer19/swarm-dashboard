// Result quality metrics and CI gate status for missions awaiting approval.
import { buildQualityMetrics, collectPrUrls, normalizeRange } from "../store/quality-metrics.js";
import { pullStates } from "../store/github-prs.js";

const wrap = (fn) => async (req, res) => {
  try {
    const result = fn(req);
    res.json(result && typeof result.then === "function" ? await result : result);
  } catch (e) {
    res.status(e.status || 500).json({ error: String(e.message || e) });
  }
};

// GitHub PR states for metrics, cached briefly on top of the github-prs.js cache so repeated
// dashboard loads do not re-walk the URL list. ?github=0 skips GitHub entirely.
const GH_TTL_MS = 5 * 60 * 1000;
let ghCache = { key: "", at: 0, value: {} };

async function cachedPullStates(urls) {
  const list = [...new Set(urls)].sort().slice(0, 40);
  if (!list.length) return {};
  const key = list.join(",");
  if (ghCache.key === key && Date.now() - ghCache.at < GH_TTL_MS) return ghCache.value;
  const value = await pullStates(list);
  ghCache = { key, at: Date.now(), value };
  return value;
}

export function mountMetrics(app, { missions, projects, ciGate }) {
  app.get("/api/metrics", wrap(async (req) => {
    const range = normalizeRange(req.query?.range);
    const projectId = req.query?.projectId ? String(req.query.projectId).slice(0, 80) : null;
    const all = missions.list({ includeArchived: true });
    let states = {};
    if (String(req.query?.github ?? "1") !== "0") {
      try { states = await cachedPullStates(collectPrUrls(all)); } catch { states = {}; }
    }
    const projectList = projects ? projects.list() : [];
    return buildQualityMetrics({ missions: all, projects, projectList, pullStates: states, range, projectId });
  }));

  app.get("/api/missions/:id/ci-gate", wrap((req) => ciGate.evaluate(req.params.id)));
}
