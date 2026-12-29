// Health check, password session, and the /api auth gate.
import crypto from "node:crypto";
import { DASHBOARD_PASSWORD } from "../config.js";
import { sessionCookieHeader } from "../security/control-plane.js";
import { pool } from "../adapters/paperclip.js";
import { adapterMeta } from "../adapters/registry.js";

const loginAttempts = new Map();

export function sessionToken() {
  return crypto.createHmac("sha256", DASHBOARD_PASSWORD).update("swarm-session-v1").digest("hex");
}

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function safeEq(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

export function authed(req) {
  return !DASHBOARD_PASSWORD || safeEq(parseCookies(req).swarm_session || "", sessionToken());
}

export function mountAuth(app, memory) {
  app.get("/healthz", (_req, res) => {
    let adapter = memory.state?.adapter || null;
    if (!adapter) { try { adapter = adapterMeta(); } catch { adapter = null; } }
    res.json({ ok: true, mode: memory.state?.mode || "starting", db: Boolean(pool), error: memory.lastError, adapter });
  });

  app.post("/api/login", (req, res) => {
    const ip = req.ip;
    const a = loginAttempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 600000) { a.n = 0; a.t = Date.now(); }
    if (a.n >= 10) return res.status(429).json({ error: "Too many attempts" });
    if (!DASHBOARD_PASSWORD || safeEq(req.body?.password || "", DASHBOARD_PASSWORD)) {
      a.n = 0;
      res.setHeader("Set-Cookie", sessionCookieHeader(sessionToken(), req, { maxAge: 2592000 }));
      return res.json({ ok: true });
    }
    a.n++; loginAttempts.set(ip, a);
    res.status(401).json({ error: "Wrong password" });
  });

  app.post("/api/logout", (req, res) => {
    res.setHeader("Set-Cookie", sessionCookieHeader("", req, { maxAge: 0, sameSite: false }));
    res.json({ ok: true });
  });

  app.get("/api/session", (req, res) => res.json({ authRequired: Boolean(DASHBOARD_PASSWORD), authed: authed(req) }));
}
