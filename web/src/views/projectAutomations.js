// Pure helpers for the project Automations section. The server owns trigger
// creation and scoping; this module only decides what the page may call and show.
import { api } from "../api.js";

export function listProjectAutomations(projectId) {
  return api("/api/projects/" + encodeURIComponent(projectId) + "/automations");
}

export function postProjectAutomation(projectId, templateKey, action) {
  const base = "/api/projects/" + encodeURIComponent(projectId) + "/automations/" + encodeURIComponent(templateKey);
  if (action === "disable") return api(base + "/disable", { method: "POST", body: "{}" });
  return api(base + "/enable", { method: "POST", body: "{}" });
}

// Same-origin app links only. The automations API builds these; anything else is dropped.
export function safeAppPath(path) {
  const value = String(path || "").trim();
  if (!value.startsWith("/")) return null;
  if (value.startsWith("//")) return null;
  if (value.includes("\\") || value.includes("://")) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

export function statusVariant(status) {
  if (status === "fired") return "running";
  if (status === "queued") return "idle";
  if (status === "skipped" || status === "expired") return "paused";
  if (status === "error" || status === "failed") return "error";
  return "paused";
}

export function statusLabel(status) {
  if (status === "fired") return "Ran";
  if (status === "error" || status === "failed") return "Failed";
  if (status === "skipped") return "Skipped";
  if (status === "expired") return "Expired";
  if (status === "queued") return "Queued";
  return status ? String(status) : "";
}

export function formatRunTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const zones = ["Europe/Kyiv", "Europe/Kiev"];
  for (const timeZone of zones) {
    try {
      return date.toLocaleString("uk-UA", {
        timeZone,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      /* try the next zone name */
    }
  }
  return "";
}

const UNSCOPED = [
  { templateKey: "pr-review", label: "PR review", enabled: false, managed: true, triggerId: null, editPath: null, lastRun: null },
  { templateKey: "weekly-audit", label: "Weekly audit", enabled: false, managed: true, triggerId: null, editPath: null, lastRun: null },
];

// Listing asks the server for repo scope. A project that is not ready yet is not
// a failed load: the two switches stay on screen and the note says what to add.
export function automationsWhenListFails(message) {
  const text = String(message || "");
  if (!/repository slug|base branch/i.test(text)) return null;
  return {
    notice: friendlyAutomationError(text),
    automations: UNSCOPED.map((row) => ({ ...row })),
  };
}

export function friendlyAutomationError(message) {
  const text = String(message || "");
  if (/pre-existing trigger/i.test(text)) return "This uses an existing trigger. Open it to change it.";
  if (/no project template/i.test(text)) return "Nothing to turn off.";
  if (/no default repository/i.test(text)) return "Add a repository slug first.";
  if (/base branch/i.test(text)) return "Set a base branch on the default repository.";
  if (/unknown automation/i.test(text)) return "Unknown automation.";
  return text || "Could not update automation";
}

// Pre-existing covering triggers are shown, never enabled or disabled from here.
export function toggleRequest(item, nextEnabled) {
  if (!item || item.managed !== true || !item.templateKey) return null;
  if (nextEnabled !== true && nextEnabled !== false) return null;
  if (item.enabled === true && nextEnabled === true) return null;
  if (item.enabled !== true && nextEnabled === false) return null;
  return nextEnabled ? "enable" : "disable";
}

export function mergeAutomation(items, automation) {
  if (!Array.isArray(items) || !automation || !automation.templateKey) return Array.isArray(items) ? items : [];
  let found = false;
  const next = items.map((row) => {
    if (!row || row.templateKey !== automation.templateKey) return row;
    found = true;
    return automation;
  });
  return found ? next : items;
}

export function presentAutomation(item) {
  const last = item?.lastRun && typeof item.lastRun === "object" ? item.lastRun : null;
  const status = last?.status ? String(last.status) : "";
  const timeText = last ? formatRunTime(last.at) : "";
  return {
    templateKey: String(item?.templateKey || ""),
    label: String(item?.label || "Automation"),
    enabled: item?.enabled === true,
    locked: item?.managed !== true,
    timeText,
    hasRun: Boolean(timeText || status),
    statusLabel: status ? statusLabel(status) : "",
    statusVariant: status ? statusVariant(status) : "paused",
    missionHref: safeAppPath(last?.missionPath),
    editHref: safeAppPath(item?.editPath),
    ranAt: last?.at ? String(last.at) : "",
  };
}
