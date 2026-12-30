// Telegram webhook (open when the dashboard password is set) and the settings API.
import { safeTelegramError } from "../adapters/telegram.js";

export function mountTelegramWebhook(app, memory) {
  app.post("/api/telegram/webhook", async (req, res) => {
    try {
      if (!memory.telegram) return res.status(503).json({ ok: false, error: "telegram unavailable" });
      res.json(await memory.telegram.handleWebhook(req));
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: safeTelegramError(e) });
    }
  });
}

export function mountTelegramApi(app, memory) {
  app.get("/api/telegram/status", (_req, res) => res.json(memory.telegram ? memory.telegram.status() : { configured: false }));
  app.get("/api/telegram/config", (_req, res) => res.json(memory.telegram ? memory.telegram.status() : { configured: false }));
  app.put("/api/telegram/config", (req, res) => {
    try {
      if (!memory.telegram) return res.status(503).json({ error: "telegram unavailable" });
      res.json(memory.telegram.updateConfig(req.body || {}));
    } catch (e) {
      res.status(e.status || 500).json({ error: safeTelegramError(e) });
    }
  });
  app.get("/api/telegram/managed-link", async (_req, res) => {
    try {
      if (!memory.telegram?.managedLink) return res.status(503).json({ error: "telegram unavailable" });
      res.json(await memory.telegram.managedLink());
    } catch (e) {
      res.status(e.status || 500).json({ error: safeTelegramError(e) });
    }
  });
  app.post("/api/telegram/managed-adopt", async (req, res) => {
    try {
      if (!memory.telegram?.adoptManagedBot) return res.status(503).json({ error: "telegram unavailable" });
      res.json(await memory.telegram.adoptManagedBot(req.body || {}));
    } catch (e) {
      res.status(e.status || 500).json({ error: safeTelegramError(e) });
    }
  });
  app.post("/api/telegram/test", async (_req, res) => {
    try {
      if (!memory.telegram) return res.status(503).json({ error: "telegram unavailable" });
      res.json(await memory.telegram.sendTest());
    } catch (e) {
      res.status(e.status || 500).json({ error: safeTelegramError(e) });
    }
  });
}
