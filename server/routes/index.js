// Mount order matches the previous server: public routes, webhook, then the auth gate.
import { authed, mountAuth } from "./auth.js";
import { mountRead } from "./read.js";
import { mountBudgets } from "./budgets.js";
import { mountHistory } from "./history.js";
import { mountDemo } from "./demo.js";
import { mountTelegramWebhook, mountTelegramApi } from "./telegram.js";
import { mountPlaybooks } from "./playbooks.js";
import { mountMissions } from "./missions.js";
import { mountMemoryScopes } from "./memory-scopes.js";
import { mountTopologies } from "./topologies.js";
import { mountPlugins } from "./plugins.js";
import { mountLocal } from "./local.js";
import { mountWorkers } from "./workers.js";
import { mountProjects } from "./projects.js";
import { mountArtifacts } from "./artifacts.js";
import { mountBackup } from "./backup.js";
import { presentedMemoryToken, verifyMemoryReadToken, runTokenAllows } from "../store/memory-token.js";

export function mountRoutes(app, { memory, demoStore, runtime, control, playbooks, missions, memoryScopes, memoryRetro, topologies, projects }) {
  mountAuth(app, memory);
  mountTelegramWebhook(app, memory);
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
  if (missions) mountMissions(app, missions);
  if (memoryScopes) mountMemoryScopes(app, memoryScopes, { retro: memoryRetro, missions });
  if (topologies) mountTopologies(app, topologies);
  if (missions) mountArtifacts(app, missions);
  if (projects) mountProjects(app, projects);
  mountBackup(app);
  app.use("/api", (_req, res) => res.status(404).json({ error: "not_found" }));
}
