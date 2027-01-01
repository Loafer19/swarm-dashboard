// Secure-by-default control plane.
// Importing this module installs the shell guard. server/index.js must import it
// before any server/store module so integration-gate's execFile("sh", ["-lc", ...])
// is wrapped. That file is owned by the JSON store and is not edited here.
import "./load-secrets.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cp = require("node:child_process");

export const EMPTY_PASSWORD_OPT_OUT = "DASHBOARD_ALLOW_EMPTY_PASSWORD";
export const COMMAND_EXEC_FLAG = "SWARM_ALLOW_COMMAND_EXEC";
// Compose interpolates this into host_ip. Non-empty password → 0.0.0.0 (today's
// published port). Empty password → 127.0.0.1, which is not an open host port.
export const COMPOSE_HOST_IP_EXPR = "${DASHBOARD_PASSWORD:+0.0.0.0}${DASHBOARD_PASSWORD:-127.0.0.1}";

const REFUSE_REASON = "Refusing to start: DASHBOARD_PASSWORD is empty. Set DASHBOARD_PASSWORD, or set DASHBOARD_ALLOW_EMPTY_PASSWORD=1 to listen on 127.0.0.1 only.";

function envOf(env) {
  return env || process.env;
}

export function dashboardPassword(env) {
  return String(envOf(env).DASHBOARD_PASSWORD || "");
}

export function resolveListen(env) {
  const source = envOf(env);
  if (dashboardPassword(source)) return { host: "0.0.0.0", refuse: false, reason: "" };
  if (String(source[EMPTY_PASSWORD_OPT_OUT] || "") === "1") {
    return { host: "127.0.0.1", refuse: false, reason: "" };
  }
  return { host: "127.0.0.1", refuse: true, reason: REFUSE_REASON };
}

// Hub: explicit flag plus a password, so anonymous opt-out cannot run commands.
// Worker daemon: the worker token is the auth boundary; the flag is still required.
export function commandExecAllowed(env, opts = {}) {
  const source = envOf(env);
  if (String(source[COMMAND_EXEC_FLAG] || "") !== "1") return false;
  if (opts.worker) return true;
  return dashboardPassword(source) !== "";
}

export function resolveTrustProxy(env) {
  const raw = String(envOf(env).SWARM_TRUST_PROXY ?? "").trim();
  if (!raw) return "loopback, linklocal, uniquelocal";
  if (/^(false|0|off|no|none)$/i.test(raw)) return false;
  if (/^(true|on|yes)$/i.test(raw)) return true;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

export function requestIsHttps(req) {
  if (!req) return false;
  if (req.secure === true) return true;
  if (String(req.protocol || "").toLowerCase() === "https") return true;
  const header = req.headers?.["x-forwarded-proto"];
  const raw = Array.isArray(header) ? header[0] : header;
  const first = String(raw || "").split(",")[0].trim().toLowerCase();
  return first === "https";
}

export function publicUrlIsHttps(env) {
  return /^https:\/\//i.test(String(envOf(env).SWARM_PUBLIC_URL || "").trim());
}

export function sessionCookieHeader(value, req, { maxAge, sameSite = true } = {}) {
  const parts = ["swarm_session=" + value, "HttpOnly"];
  // Secure when this hop is already HTTPS, or when the public URL is https://
  // so a TLS terminator that omits X-Forwarded-Proto still marks the cookie.
  if (requestIsHttps(req) || publicUrlIsHttps()) parts.push("Secure");
  if (sameSite) parts.push("SameSite=Lax");
  parts.push("Path=/", "Max-Age=" + maxAge);
  return parts.join("; ");
}

// Same substitution Compose applies to COMPOSE_HOST_IP_EXPR.
export function composeHostIp(password) {
  const set = password != null && String(password) !== "";
  return set ? "0.0.0.0" : "127.0.0.1";
}

export function composePublishesOpenHost(password) {
  return composeHostIp(password) === "0.0.0.0";
}

function shellBasename(file) {
  const text = String(file || "");
  const slash = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
  return slash >= 0 ? text.slice(slash + 1) : text;
}

function isBlockedShell(file, args) {
  if (commandExecAllowed()) return false;
  const base = shellBasename(file);
  if (base !== "sh" && base !== "bash") return false;
  return Array.isArray(args) && args[0] === "-lc";
}

let installed = false;
export function installCommandGuard() {
  if (installed || typeof cp.execFile !== "function") return;
  installed = true;
  const orig = cp.execFile;
  cp.execFile = function guardedExecFile(file, args) {
    if (isBlockedShell(file, args)) {
      const err = new Error("command execution is disabled");
      err.code = "EPERM";
      err.status = 403;
      const cb = typeof args === "function" ? args : Array.prototype.find.call(arguments, (item) => typeof item === "function");
      if (typeof cb === "function") {
        process.nextTick(() => cb(err, "", err.message));
        return undefined;
      }
      throw err;
    }
    return orig.apply(this, arguments);
  };
}

installCommandGuard();
