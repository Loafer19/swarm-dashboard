// Process env read once at startup. Same values the monolithic server used.
import fs from "node:fs";

export const PORT = Number(process.env.PORT || 3000);
export const COMPANY_ID = process.env.PAPERCLIP_COMPANY_ID || "";
export const PAPERCLIP_API_URL = (process.env.PAPERCLIP_API_URL || "").replace(/\/$/, "");
export const PAPERCLIP_API_KEY = process.env.PAPERCLIP_API_KEY || (process.env.PAPERCLIP_API_KEY_FILE ? (() => { try { return fs.readFileSync(process.env.PAPERCLIP_API_KEY_FILE, "utf8").trim(); } catch { return ""; } })() : "");
export const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "";
export const POLL_MS = Number(process.env.POLL_MS || 1500);
export const PAPERCLIP_URL = process.env.PAPERCLIP_PUBLIC_URL || "";
export const DAILY_BUDGET_USD = process.env.DAILY_BUDGET_USD != null && process.env.DAILY_BUDGET_USD !== "" && !Number.isNaN(Number(process.env.DAILY_BUDGET_USD))
  ? Number(process.env.DAILY_BUDGET_USD)
  : null;
export const FORCE_DEMO = process.env.SWARM_FORCE_DEMO === "1";

const ADAPTER_MODES = new Set(["auto", "paperclip", "local", "demo"]);
const requestedAdapter = String(process.env.SWARM_ADAPTER || "auto").trim().toLowerCase();
// auto: Paperclip when the DB is configured, else local when agents are configured, else demo.
export const SWARM_ADAPTER = ADAPTER_MODES.has(requestedAdapter) ? requestedAdapter : "auto";
export const SWARM_LOCAL_ENABLED = process.env.SWARM_LOCAL_ENABLED === "1";

// Optional lightweight direct-API supervisor (OpenAI-compatible /chat/completions).
// Off unless SUPERVISOR_API_KEY (or XAI_API_KEY) is explicitly set; otherwise missions use the CLI/agent supervisor.
export const SUPERVISOR_API_KEY = process.env.SUPERVISOR_API_KEY || process.env.XAI_API_KEY || "";
export const SUPERVISOR_API_BASE = (process.env.SUPERVISOR_API_BASE || "https://api.x.ai/v1").replace(/\/+$/, "");
export const SUPERVISOR_MODEL = process.env.SUPERVISOR_MODEL || "grok-4-1-fast-non-reasoning";
export function supervisorApiConfigured() {
  return Boolean(SUPERVISOR_API_KEY);
}
