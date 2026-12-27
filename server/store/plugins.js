// Optional UI plugins (3D graph, 24h scrubber, command palette).
// Persisted in the data dir (/data on the Dokploy volume) as plugins.json so the
// choice is shared across browsers and devices. Works the same in demo mode.
import { readJson, writeJson } from "./data-dir.js";

export const PLUGIN_DEFAULTS = Object.freeze({
  "swarm-3d": false,
  "scrubber-24h": false,
  "command-palette": true,
});

export const PLUGIN_IDS = Object.keys(PLUGIN_DEFAULTS);

function normalize(raw) {
  const src = raw && typeof raw === "object" ? (raw.enabled && typeof raw.enabled === "object" ? raw.enabled : raw) : {};
  const out = { ...PLUGIN_DEFAULTS };
  for (const id of PLUGIN_IDS) if (typeof src[id] === "boolean") out[id] = src[id];
  return out;
}

export function getPlugins() {
  return { enabled: normalize(readJson("plugins.json", null)), defaults: { ...PLUGIN_DEFAULTS } };
}

export function putPlugins(body) {
  const patch = body && typeof body === "object" ? (body.enabled && typeof body.enabled === "object" ? body.enabled : body) : null;
  if (!patch) {
    const e = new Error("body must be an object of plugin flags");
    e.status = 400;
    throw e;
  }
  const unknown = Object.keys(patch).filter((k) => !PLUGIN_IDS.includes(k));
  if (unknown.length) {
    const e = new Error("unknown plugin: " + unknown.join(", "));
    e.status = 400;
    throw e;
  }
  for (const [k, v] of Object.entries(patch)) {
    if (typeof v !== "boolean") {
      const e = new Error(k + " must be true or false");
      e.status = 400;
      throw e;
    }
  }
  const next = { ...getPlugins().enabled, ...patch };
  writeJson("plugins.json", { enabled: next, updatedAt: new Date().toISOString() });
  return { ok: true, enabled: next, defaults: { ...PLUGIN_DEFAULTS } };
}
