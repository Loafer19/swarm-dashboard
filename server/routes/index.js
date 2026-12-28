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

export function mountRoutes(app, { memory, demoStore, runtime, control, playbooks, missions, memoryScopes, memoryRetro, topologies, projects }) {
  mountAuth(app, memory);
  mountTelegramWebhook(app, memory);
  app.use("/api", (req, res, next) => (authed(req) ? next() : res.status(401).json({ error: "auth_required" })));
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
  if (projects) mountProjects(app, projects);
  app.use("/api", (_req, res) => res.status(404).json({ error: "not_found" }));
}
