// Scoped, read-only memory tokens for mission workers (Memory v1 tools).
// A token grants GET access to /api/memory-scopes/search and /api/memory-scopes/entries/:id
// for ONE mission only; the server derives the visible scopes from that mission, never from
// query params. Tokens are stateless HMACs over a key derived from DASHBOARD_PASSWORD (or
// SWARM_WORKER_TOKEN when no password is set), so the password itself is never handed to agents.
import crypto from "node:crypto";
import { DASHBOARD_PASSWORD } from "../config.js";

const PREFIX = "swm1";
const DEFAULT_TTL_SEC = Math.max(3600, Number(process.env.SWARM_MEMORY_TOKEN_TTL_SEC || 7 * 86400));
const processKey = crypto.randomBytes(32);

function signingKey() {
  const base = DASHBOARD_PASSWORD || process.env.SWARM_WORKER_TOKEN || "";
  if (!base) return processKey;
  return crypto.createHmac("sha256", base).update("swarm-memory-read-token-v1").digest();
}

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

function sign(payload) {
  return crypto.createHmac("sha256", signingKey()).update(PREFIX + "." + payload).digest("base64url");
}

function safeEq(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

export function mintMemoryReadToken({ missionId, role = null, kind = "worker", ttlSec = DEFAULT_TTL_SEC } = {}) {
  if (!missionId) return null;
  const payload = b64u(JSON.stringify({
    m: String(missionId).slice(0, 80),
    r: role ? String(role).slice(0, 60) : null,
    k: kind === "supervisor" ? "supervisor" : "worker",
    e: Math.floor(Date.now() / 1000) + Math.max(60, Number(ttlSec) || DEFAULT_TTL_SEC),
  }));
  return PREFIX + "." + payload + "." + sign(payload);
}

export function verifyMemoryReadToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  if (!safeEq(parts[2], sign(parts[1]))) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!p || typeof p.m !== "string" || !p.m) return null;
    if (!Number.isFinite(p.e) || p.e < Math.floor(Date.now() / 1000)) return null;
    return { missionId: p.m, role: p.r || null, kind: p.k === "supervisor" ? "supervisor" : "worker" };
  } catch {
    return null;
  }
}

// Returns the presented bearer-like token if it looks like a memory token (valid or not).
export function presentedMemoryToken(req) {
  const h = req.headers?.authorization;
  let tok = "";
  if (typeof h === "string" && h.slice(0, 7).toLowerCase() === "bearer ") tok = h.slice(7).trim();
  if (!tok && typeof req.headers?.["x-swarm-memory-token"] === "string") tok = req.headers["x-swarm-memory-token"].trim();
  return tok.startsWith(PREFIX + ".") ? tok : "";
}

// Run token permissions (least privilege):
// - read memory search/entries for scopes visible to the token's mission
// - read artifacts of the token's mission and its declared input artifacts
// - upload artifacts to the token's own mission
export function runTokenAllows(req) {
  const p = String(req.path || "");
  const get = req.method === "GET" || req.method === "HEAD";
  if (get && (p === "/memory-scopes/search" || /^\/memory-scopes\/entries\/[^/]+$/.test(p))) return true;
  if (get && /^\/artifacts\/[^/]+(\/download)?$/.test(p)) return true;
  if (get && /^\/missions\/[^/]+\/artifacts$/.test(p)) return true;
  if (req.method === "POST" && /^\/missions\/[^/]+\/artifacts$/.test(p)) return true;
  return false;
}

export function memoryApiBase() {
  const pub = String(process.env.SWARM_PUBLIC_URL || process.env.SWARM_HUB_HTTP_URL || "").trim().replace(/\/$/, "");
  return pub || ("http://127.0.0.1:" + (process.env.PORT || 3000));
}
