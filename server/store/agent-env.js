// Minimal environment allowlist for spawned agent CLI processes and git/gh helpers.
// Prevents hub secrets (DASHBOARD_PASSWORD, SWARM_WORKER_TOKEN, Telegram/Dokploy/Paperclip tokens,
// DATABASE_URL, SUPERVISOR_API_KEY, etc.) from leaking into child processes.

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const HARD_BLOCKED_EXACT = new Set([
  "DASHBOARD_PASSWORD",
  "SWARM_WORKER_TOKEN",
  "SWARM_URL",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_WEBHOOK_SECRET",
  "TELEGRAM_CHAT_ID",
  "DATABASE_URL",
  "SUPERVISOR_API_KEY",
  "DOKPLOY_API_TOKEN",
  "COOLIFY_PASSWORD",
  "HOSTINGER_API_TOKEN",
  "ODOO_API_KEY",
  "SWARM_SESSION_SECRET",
  "SWARM_RUN_TOKEN_SECRET",
]);

export const HARD_BLOCKED_PREFIXES = [
  "PAPERCLIP_",
  "TELEGRAM_",
  "DOKPLOY_",
  "COOLIFY_",
];

export const DEFAULT_ALLOW_EXACT = new Set([
  // System & runtime
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TZ",
  "LANG",
  "LANGUAGE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "NODE_ENV",
  "NODE_OPTIONS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  // Proxy
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  // Git & CLI auth (gh/grok/claude/codex also read ~/.config/gh, ~/.grok, ~/.claude, ~/.codex via HOME)
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "GH_ENTERPRISE_TOKEN",
  "XAI_API_KEY",
  "GROK_API_KEY",
  "GROK_BASE_URL",
  "XAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_HOME",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_SSH_COMMAND",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  // Non-secret Swarm hub origin used by tools/scripts
  "SWARM_PUBLIC_URL",
]);

export const DEFAULT_ALLOW_PREFIXES = ["LC_"];

export function isBlockedEnvKey(key) {
  const k = String(key || "");
  if (!k) return true;
  if (HARD_BLOCKED_EXACT.has(k)) return true;
  const upper = k.toUpperCase();
  if (HARD_BLOCKED_EXACT.has(upper)) return true;
  for (const prefix of HARD_BLOCKED_PREFIXES) {
    if (upper.startsWith(prefix)) return true;
  }
  return false;
}

export function isDefaultAllowedKey(key) {
  if (DEFAULT_ALLOW_EXACT.has(key)) return true;
  for (const prefix of DEFAULT_ALLOW_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export function parseAllowList(raw) {
  const out = new Set();
  const list = Array.isArray(raw) ? raw : String(raw || "").split(",");
  for (const item of list) {
    const k = String(item || "").trim();
    if (!k || !ENV_KEY_RE.test(k) || isBlockedEnvKey(k)) continue;
    out.add(k);
  }
  return out;
}

export function sanitizeAgentEnvMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (count >= 40) break;
    const key = String(rawKey || "").trim();
    if (!key || !ENV_KEY_RE.test(key) || isBlockedEnvKey(key)) continue;
    if (rawVal === undefined || rawVal === null) continue;
    out[key] = String(rawVal).slice(0, 2000);
    count++;
  }
  return out;
}

export function buildAgentEnv({ baseEnv = process.env, projectEnv = null, extraAllow = null, runEnv = null } = {}) {
  const src = baseEnv && typeof baseEnv === "object" ? baseEnv : {};
  const extra = parseAllowList(extraAllow != null ? extraAllow : src.SWARM_AGENT_ENV_ALLOW);
  const env = {};

  for (const [key, val] of Object.entries(src)) {
    if (val === undefined || val === null) continue;
    if (isBlockedEnvKey(key)) continue;
    if (isDefaultAllowedKey(key) || extra.has(key)) {
      env[key] = String(val);
    }
  }

  if (projectEnv && typeof projectEnv === "object") {
    for (const [key, val] of Object.entries(sanitizeAgentEnvMap(projectEnv))) {
      env[key] = val;
    }
  }

  if (runEnv && typeof runEnv === "object") {
    for (const [key, val] of Object.entries(runEnv)) {
      if (!key || !ENV_KEY_RE.test(key) || isBlockedEnvKey(key)) continue;
      if (val === undefined || val === null || val === "") continue;
      env[key] = String(val).slice(0, 2000);
    }
  }

  env.GIT_TERMINAL_PROMPT = "0";
  env.GH_PROMPT_DISABLED = "1";

  // Final defense-in-depth sweep
  for (const key of Object.keys(env)) {
    if (isBlockedEnvKey(key)) delete env[key];
  }
  return env;
}
