// Client plugin registry. Mirrors server/store/plugins.js defaults; the server copy
// (/data/plugins.json via GET/PUT /api/plugins) is the source of truth so toggles
// follow the user across devices. localStorage is only a fast cache / offline fallback.
import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";

export const PLUGINS = [
  {
    id: "swarm-3d",
    title: "3D Swarm Graph",
    description: "Adds the 2D / 3D toggle to the Swarm view. Three.js loads only while this is on.",
    defaultEnabled: false,
  },
  {
    id: "scrubber-24h",
    title: "24h Graph Scrubber",
    description: "Shows the 24-hour replay bar under the Swarm graph.",
    defaultEnabled: false,
  },
  {
    id: "command-palette",
    title: "⌘K Command Palette",
    description: "Search agents, tasks and playbooks and run quick actions with Ctrl+K / ⌘K.",
    defaultEnabled: true,
  },
];

export const PLUGIN_DEFAULTS = Object.fromEntries(PLUGINS.map((p) => [p.id, p.defaultEnabled]));
const CACHE_KEY = "swarm.plugins";
const EVENT = "swarm:plugins";

function clean(raw) {
  const out = { ...PLUGIN_DEFAULTS };
  if (raw && typeof raw === "object") {
    for (const p of PLUGINS) if (typeof raw[p.id] === "boolean") out[p.id] = raw[p.id];
  }
  return out;
}

function readCache() {
  try { return clean(JSON.parse(localStorage.getItem(CACHE_KEY) || "null")); } catch { return { ...PLUGIN_DEFAULTS }; }
}

function writeCache(enabled) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(enabled)); } catch {}
}

let current = typeof window !== "undefined" ? readCache() : { ...PLUGIN_DEFAULTS };
let loaded = null;

function publish(next) {
  current = clean(next);
  writeCache(current);
  try { window.dispatchEvent(new CustomEvent(EVENT, { detail: current })); } catch {}
}

export function loadPlugins() {
  if (!loaded) {
    loaded = api("/api/plugins")
      .then((d) => { publish(d.enabled); return current; })
      .catch(() => { loaded = null; return current; });
  }
  return loaded;
}

export async function setPlugin(id, on) {
  const prev = current;
  publish({ ...current, [id]: !!on });
  try {
    const d = await api("/api/plugins", { method: "PUT", body: JSON.stringify({ [id]: !!on }) });
    publish(d.enabled);
    return true;
  } catch (e) {
    publish(prev);
    throw e;
  }
}

export function usePlugins() {
  const [enabled, setEnabled] = useState(current);
  useEffect(() => {
    const onChange = (e) => setEnabled({ ...e.detail });
    window.addEventListener(EVENT, onChange);
    const onStorage = (e) => { if (e.key === CACHE_KEY) setEnabled(readCache()); };
    window.addEventListener("storage", onStorage);
    loadPlugins();
    return () => { window.removeEventListener(EVENT, onChange); window.removeEventListener("storage", onStorage); };
  }, []);
  const toggle = useCallback((id, on) => setPlugin(id, on), []);
  return [enabled, toggle];
}
