// Project automation templates: list, enable, and disable.
// Mounted on the project route prefix, behind the same session gate as other project routes.
import { createAutomationTemplates } from "../store/automationTemplates.js";

export function mountProjectAutomations(app, { projects, triggers }) {
  const automations = createAutomationTemplates({ projects, triggers });
  const wrap = (fn) => (req, res) => {
    try {
      res.json(fn(req));
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    }
  };

  app.get("/api/projects/:projectId/automations", wrap((req) => automations.list(req.params.projectId)));
  app.post("/api/projects/:projectId/automations/:templateKey/enable", wrap((req) => automations.enable(req.params.projectId, req.params.templateKey)));
  app.post("/api/projects/:projectId/automations/:templateKey/disable", wrap((req) => automations.disable(req.params.projectId, req.params.templateKey)));
}
