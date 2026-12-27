import { useSyncExternalStore } from "react";

export const THEME_KEY = "swarm_theme";
export const DEFAULT_THEME = "graphite";

export const THEMES = [
  { id: "oled", name: "OLED Pro", desc: "Pure black · sharp", swatch: ["#000000", "#f8fafc", "#ff5500"] },
  { id: "cyberpunk", name: "Cyberpunk", desc: "Neon HUD · 0px", swatch: ["#060513", "#00f0ff", "#ff2a85"] },
  { id: "anime", name: "Anime", desc: "Cel-shaded · round", swatch: ["#faf5f8", "#ff4d8d", "#0ea5e9"] },
  { id: "paper", name: "Paper Studio", desc: "Light studio · clean", swatch: ["#f4f3ef", "#141416", "#ff5500"] },
  { id: "graphite", name: "Graphite", desc: "Classic dark", swatch: ["#101319", "#171b24", "#ff5500"] },
];

const IDS = new Set(THEMES.map((t) => t.id));

// Canvas palettes for the 2D SVG graph and the 3D three.js scene.
const CANVAS = {
  graphite: {
    light: false, ink: false, bg: "#101319",
    label: "#e6e8ee", labelSub: "#a7adbd", labelHalo: "#101319", hubLabel: "#ff7a33",
    accent: "#ff5500", report: "#ff5500", blocks: "#f5c542", parent: "#666a78", hub: "#ff5500",
    fog: "#101319", fogDensity: 0.018, stars: "#667088", starOpacity: 0.7,
    keyLight: "#ff5500", fillLight: "#88aaff", glow: "additive", glowScale: 1,
    floor: ["rgba(255, 120, 60, 0.10)", "rgba(90, 110, 160, 0.05)", "rgba(16, 19, 25, 0)"],
    status: null,
  },
  oled: {
    light: false, ink: false, bg: "#000000",
    label: "#f8fafc", labelSub: "#94a3b8", labelHalo: "#000000", hubLabel: "#ff6a1f",
    accent: "#ff5500", report: "#ff5500", blocks: "#f5c542", parent: "#4b5563", hub: "#ff5500",
    fog: "#000000", fogDensity: 0.012, stars: "#3a3f4b", starOpacity: 0.55,
    keyLight: "#ff5500", fillLight: "#94a3b8", glow: "additive", glowScale: 0.8,
    floor: ["rgba(255, 85, 0, 0.07)", "rgba(148, 163, 184, 0.03)", "rgba(0, 0, 0, 0)"],
    status: { terminated: "#6b7280" },
  },
  cyberpunk: {
    light: false, ink: false, bg: "#060513",
    label: "#e6fbff", labelSub: "#8fd8ff", labelHalo: "#060513", hubLabel: "#00f0ff",
    accent: "#00f0ff", report: "#ff2a85", blocks: "#fcee0a", parent: "#5b5a8a", hub: "#00f0ff",
    fog: "#060513", fogDensity: 0.02, stars: "#ff2a85", starOpacity: 0.55,
    keyLight: "#00f0ff", fillLight: "#ff2a85", glow: "additive", glowScale: 1.25,
    floor: ["rgba(0, 240, 255, 0.12)", "rgba(255, 42, 133, 0.06)", "rgba(6, 5, 19, 0)"],
    status: {
      running: "#00f0ff", idle: "#39ff88", active: "#39ff88", succeeded: "#39ff88",
      paused: "#fcee0a", timed_out: "#fcee0a", error: "#ff2a85", failed: "#ff2a85",
      pending_approval: "#b967ff", queued: "#7df9ff", terminated: "#5b5a8a", cancelled: "#7a79a8",
    },
  },
  anime: {
    light: true, ink: true, bg: "#faf5f8",
    label: "#1e1629", labelSub: "#5b4d68", labelHalo: "#ffffff", hubLabel: "#d6246e",
    accent: "#ff4d8d", report: "#ff4d8d", blocks: "#f59e0b", parent: "#8b7f99", hub: "#ff4d8d",
    fog: "#faf5f8", fogDensity: 0.014, stars: "#f3b6cf", starOpacity: 0.9,
    keyLight: "#ffd1e3", fillLight: "#bfe6fb", glow: "normal", glowScale: 0.55,
    floor: ["rgba(255, 77, 141, 0.14)", "rgba(14, 165, 233, 0.08)", "rgba(250, 245, 248, 0)"],
    status: {
      running: "#ff4d8d", idle: "#10b981", active: "#10b981", succeeded: "#10b981",
      paused: "#f59e0b", timed_out: "#f59e0b", error: "#ef4444", failed: "#ef4444",
      pending_approval: "#8b5cf6", queued: "#0ea5e9", terminated: "#8b7f99", cancelled: "#8b7f99",
    },
  },
  paper: {
    light: true, ink: false, bg: "#f4f3ef",
    label: "#141416", labelSub: "#55534d", labelHalo: "#f4f3ef", hubLabel: "#d9480f",
    accent: "#ff5500", report: "#ff5500", blocks: "#b7791f", parent: "#8a877f", hub: "#ff5500",
    fog: "#f4f3ef", fogDensity: 0.012, stars: "#c9c5ba", starOpacity: 0.9,
    keyLight: "#ffb088", fillLight: "#ffffff", glow: "normal", glowScale: 0.45,
    floor: ["rgba(255, 85, 0, 0.08)", "rgba(20, 20, 22, 0.04)", "rgba(244, 243, 239, 0)"],
    status: {
      running: "#e64d00", idle: "#1f9d6a", active: "#1f9d6a", succeeded: "#1f9d6a",
      paused: "#b7791f", timed_out: "#b7791f", error: "#d92645", failed: "#d92645",
      pending_approval: "#7c5cd6", queued: "#1d84c7", terminated: "#77746c", cancelled: "#77746c",
    },
  },
};

export function normalizeTheme(id) {
  return IDS.has(id) ? id : DEFAULT_THEME;
}

export function readStoredTheme() {
  try { return normalizeTheme(localStorage.getItem(THEME_KEY)); } catch { return DEFAULT_THEME; }
}

let current = typeof document !== "undefined" && document.documentElement.dataset.theme
  ? normalizeTheme(document.documentElement.dataset.theme)
  : DEFAULT_THEME;
const listeners = new Set();

export function getTheme() { return current; }

export function applyTheme(id, { persist = true } = {}) {
  const next = normalizeTheme(id);
  current = next;
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = next;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", CANVAS[next].bg);
  }
  if (persist) { try { localStorage.setItem(THEME_KEY, next); } catch {} }
  listeners.forEach((fn) => fn());
  return next;
}

export function initTheme() {
  return applyTheme(readStoredTheme(), { persist: false });
}

function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useTheme() {
  return useSyncExternalStore(subscribe, getTheme, () => DEFAULT_THEME);
}

export function getCanvasTheme(themeId = current) {
  return CANVAS[normalizeTheme(themeId)];
}

export function themeStatusColor(status, themeId = current) {
  const t = getCanvasTheme(themeId);
  return (t.status && t.status[status]) || null;
}

export function agentSubtitle(agent) {
  const status = agent?.status == null ? "" : String(agent.status).trim();
  const raw = agent?.currentIssue?.identifier;
  const ident = raw == null ? "" : String(raw).trim();
  const hasIdent = ident && ident !== "null" && ident !== "undefined";
  if (!status) return hasIdent ? ident : "";
  return hasIdent ? status + " · " + ident : status;
}
