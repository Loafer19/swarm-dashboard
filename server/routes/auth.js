// Password session and the /api auth gate.
import crypto from "node:crypto";
import { DASHBOARD_PASSWORD } from "../config.js";
import { sessionCookieHeader } from "../security/control-plane.js";
import { openDatabase } from "../store/db.js";

const LOGIN_WINDOW_MS = 600000;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_MAX_BUCKETS = 2048;
const SESSION_TTL_SEC = 2592000;
const MAX_SESSIONS = 100;

const loginAttempts = new Map();

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function passwordFingerprint() {
  return crypto.createHmac("sha256", DASHBOARD_PASSWORD).update("swarm-pw-v2").digest("hex");
}

function pruneLoginAttempts(now) {
  for (const [key, entry] of loginAttempts) {
    if (now - entry.t > LOGIN_WINDOW_MS) loginAttempts.delete(key);
  }
  while (loginAttempts.size >= LOGIN_MAX_BUCKETS) {
    const oldest = loginAttempts.keys().next().value;
    if (oldest === undefined) break;
    loginAttempts.delete(oldest);
  }
}

export function createSession() {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = sha256(token);
  const pwHash = passwordFingerprint();
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_SEC * 1000;
  const d = openDatabase();
  d.prepare("DELETE FROM sessions WHERE expires_at <= ? OR pw_hash != ?").run(now, pwHash);
  d.prepare(
    "INSERT INTO sessions (token_hash, pw_hash, created_at, expires_at) VALUES (?, ?, ?, ?)"
  ).run(tokenHash, pwHash, now, expiresAt);
  d.prepare(
    "DELETE FROM sessions WHERE token_hash NOT IN (SELECT token_hash FROM sessions ORDER BY created_at DESC LIMIT ?)"
  ).run(MAX_SESSIONS);
  return token;
}

export function revokeSession(token) {
  if (!token || typeof token !== "string") return;
  try {
    openDatabase().prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
  } catch { /* ignore if db unavailable */ }
}

function hasValidSession(token) {
  if (!token || typeof token !== "string" || token.length < 32) return false;
  const tokenHash = sha256(token);
  const now = Date.now();
  const d = openDatabase();
  const row = d.prepare("SELECT pw_hash, expires_at FROM sessions WHERE token_hash = ?").get(tokenHash);
  if (!row) return false;
  if (row.expires_at <= now || !safeEq(row.pw_hash, passwordFingerprint())) {
    d.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return false;
  }
  return true;
}

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      const k = part.slice(0, i).trim();
      const raw = part.slice(i + 1).trim();
      try { out[k] = decodeURIComponent(raw); } catch { out[k] = raw; }
    }
  }
  return out;
}

export function safeEq(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

export function authed(req) {
  if (!DASHBOARD_PASSWORD) return true;
  return hasValidSession(parseCookies(req).swarm_session || "");
}

export function mountAuth(app) {
  app.post("/api/login", (req, res) => {
    const now = Date.now();
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const existing = loginAttempts.get(ip);
    const a = existing && now - existing.t <= LOGIN_WINDOW_MS
      ? existing
      : { n: 0, t: now };
    if (a.n >= LOGIN_MAX_ATTEMPTS) return res.status(429).json({ error: "Too many attempts" });
    if (!DASHBOARD_PASSWORD || safeEq(req.body?.password || "", DASHBOARD_PASSWORD)) {
      loginAttempts.delete(ip);
      const prev = parseCookies(req).swarm_session || "";
      if (prev) revokeSession(prev);
      const token = createSession();
      res.setHeader("Set-Cookie", sessionCookieHeader(token, req, { maxAge: SESSION_TTL_SEC }));
      return res.json({ ok: true });
    }
    a.n++;
    if (!existing) pruneLoginAttempts(now);
    loginAttempts.delete(ip);
    loginAttempts.set(ip, a);
    res.status(401).json({ error: "Wrong password" });
  });

  app.post("/api/logout", (req, res) => {
    const prev = parseCookies(req).swarm_session || "";
    if (prev) revokeSession(prev);
    res.setHeader("Set-Cookie", sessionCookieHeader("", req, { maxAge: 0, sameSite: false }));
    res.json({ ok: true });
  });

  app.get("/api/session", (req, res) => res.json({ authRequired: Boolean(DASHBOARD_PASSWORD), authed: authed(req) }));
}
