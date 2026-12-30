import React from "react";
import {
  Bot, Bug, CheckCircle2, Code2, Compass, Cpu, Crown, Database,
  Eye, GitBranch, Layers, Layout, Map as MapIcon, Search, Server,
  Shield, Sparkles, Terminal, Wrench,
} from "lucide-react";

export const ROLE_ICON_MAP = {
  code: Code2,
  eye: Eye,
  search: Search,
  "check-circle": CheckCircle2,
  compass: Compass,
  crown: Crown,
  layers: Layers,
  cpu: Cpu,
  server: Server,
  layout: Layout,
  map: MapIcon,
  shield: Shield,
  wrench: Wrench,
  terminal: Terminal,
  bot: Bot,
  bug: Bug,
  database: Database,
  sparkles: Sparkles,
  "git-branch": GitBranch,
};

export const BASE_TYPE_META = {
  code: { id: "code", label: "Writes code", short: "Code", icon: Code2, tone: "sky" },
  review: { id: "review", label: "Reviews", short: "Review", icon: Eye, tone: "violet" },
  research: { id: "research", label: "Researches", short: "Research", icon: Search, tone: "emerald" },
  test: { id: "test", label: "Tests", short: "Test", icon: CheckCircle2, tone: "amber" },
};

export const TIER_META = {
  reasoning: { id: "reasoning", label: "Reasoning", short: "Reasoning" },
  balanced: { id: "balanced", label: "Balanced", short: "Balanced" },
  fast: { id: "fast", label: "Fast", short: "Fast" },
};

export function RoleIcon({ name, size = 14, color, className = "" }) {
  const Icon = ROLE_ICON_MAP[name] || Wrench;
  return <Icon size={size} strokeWidth={1.85} style={color ? { color } : undefined} className={className} aria-hidden="true" />;
}

export function RoleChip({ role, roleId, size = 12, className = "" }) {
  const label = role?.name || roleId || "worker";
  const color = role?.color || "#60a5fa";
  return (
    <span
      className={"role-chip mono " + className}
      style={{ "--role-color": color }}
    >
      <RoleIcon name={role?.icon} size={size} color={color} className="shrink-0" />
      <span className="truncate">{label}</span>
    </span>
  );
}
