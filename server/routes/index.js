// Mount order matches the previous server: public routes, webhook, then the auth gate.
import { authed, mountAuth } from "./auth.js";
import { mountHealth } from "./health.js";
import { mountStorage } from "./storage.js";
import { mountRead } from "./read.js";
import { mountBudgets } from "./budgets.js";
import { mountHistory } from "./history.js";
import { mountDemo } from "./demo.js";
import { mountTelegramWebhook, mountTelegramApi } from "./telegram.js";
import { mountPlaybooks } from "./playbooks.js";
import { mountMissions } from "./missions.js";
import { mountMemoryScopes } from "./memory-scopes.js";
import { mountTopologies } from "./topologies.js";
import { mountRoles } from "./roles.js";
import { mountPlugins } from "./plugins.js";
import { mountLocal } from "./local.js";
import { mountWorkers } from "./workers.js";
import { mountProjects } from "./projects.js";
import { mountProjectAutomations } from "./projectAutomations.js";
import { mountArtifacts } from "./artifacts.js";
import { mountBackup } from "./backup.js";
import { mountTriggerWebhooks, mountTriggersApi } from "./triggers.js";
import { mountOnboarding } from "./onboarding.js";
import { mountMetrics } from "./metrics.js";
import { createCiGate, registerCiGate } from "../store/ci-gate.js";
import { attachSnapshotSeq } from "./snapshot-sync.js";
import { readSyncSince, syncHead } from "../store/sync-log.js";
import { presentedMemoryToken, verifyMemoryReadToken, runTokenAllows } from "../store/memory-token.js";

export function mountRoutes(app, { memory, demoStore, runtime, control, playbooks, missions, memoryScopes, memoryRetro, topologies, roles = null, projects, triggers, checkSuggestions = null }) {
  const ciGate = missions ? createCiGate({ missions, projects }) : null;
  registerCiGate(ciGate);
  mountAuth(app);
  mountHealth(app);
  mountTelegramWebhook(app, memory);
  if (triggers) mountTriggerWebhooks(app, triggers);
  app.use("/api", (req, res, next) => {
    if (authed(req)) return next();
    // Mission workers hold a scoped read-only memory token instead of the dashboard session.
    const presented = presentedMemoryToken(req);
    if (presented) {
      const grant = verifyMemoryReadToken(presented);
      if (!grant) return res.status(401).json({ error: "invalid_memory_token" });
      if (!runTokenAllows(req)) return res.status(403).json({ error: "run_token_forbidden" });
      req.memoryGrant = grant;
      return next();
    }
    return res.status(401).json({ error: "auth_required" });
  });
  mountRead(app, { memory, demoStore, runtime });
  mountLocal(app);
  mountWorkers(app);
  control.mount(app);
  mountBudgets(app, { memory, refresh: (broadcast) => runtime.refresh(broadcast) });
  mountPlugins(app);
  mountHistory(app, { memory, demoStore });
  mountDemo(app, { demoStore, refresh: (broadcast) => runtime.refresh(broadcast) });
  mountTelegramApi(app, memory);
  if (playbooks) mountPlaybooks(app, playbooks);
  if (missions) mountMissions(app, missions, { ciGate });
  if (missions) mountMetrics(app, { missions, projects, ciGate });
  if (memoryScopes) mountMemoryScopes(app, memoryScopes, { retro: memoryRetro, missions, checkSuggestions, projects });
  if (topologies) mountTopologies(app, topologies);
  if (roles) mountRoles(app, roles);
  if (missions) mountArtifacts(app, missions);
  if (projects) mountProjects(app, projects);
  if (projects && triggers) mountProjectAutomations(app, { projects, triggers });
  if (triggers) mountTriggersApi(app, triggers);
  mountBackup(app);
  mountStorage(app, { missions, playbooks });
  mountOnboarding(app, memory);
  // Sync log catch-up: missed events after `since`, or reset when older than retention.
  app.get("/api/events", (req, res) => {
    try {
      if (req.query?.since == null) return res.json({ seq: syncHead(), events: [], reset: false });
      res.json(readSyncSince(req.query.since, req.query.limit));
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });
  attachSnapshotSeq(app);
  app.use("/api", (_req, res) => res.status(404).json({ error: "not_found" }));
}
