import React, { useState } from "react";
import { Check, Palette } from "lucide-react";
import { MenuPopover } from "../ui/index.js";
import { THEMES, applyTheme, useTheme } from "../theme.js";

function Swatch({ colors }) {
  return (
    <span className="theme-swatch" aria-hidden="true">
      {colors.map((c, i) => <i key={i} style={{ background: c }} />)}
    </span>
  );
}

export default function ThemeSwitcher() {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const active = THEMES.find((t) => t.id === theme) || THEMES[THEMES.length - 1];
  return (
    <MenuPopover
      open={open}
      onOpenChange={setOpen}
      align="end"
      trigger={
        <button type="button" className="theme-trigger inline-flex h-control glass mono text-[11px] text-white/70 hover:text-white" aria-label={"Theme: " + active.name} title={"Theme: " + active.name} aria-expanded={open}>
          <Palette size={15} strokeWidth={1.75} />
          <Swatch colors={active.swatch} />
          <span className="theme-trigger-name hidden xl:inline">{active.name}</span>
        </button>
      }
    >
      <div className="theme-menu" role="radiogroup" aria-label="Theme">
        <div className="theme-menu-title">Theme</div>
        {THEMES.map((t) => (
          <button
            key={t.id}
            type="button"
            role="radio"
            aria-checked={t.id === theme}
            className="theme-option"
            onClick={() => { applyTheme(t.id); setOpen(false); }}
          >
            <Swatch colors={t.swatch} />
            <span className="theme-option-text">
              <span className="theme-option-name">{t.name}</span>
              <span className="theme-option-desc">{t.desc}</span>
            </span>
            <span className="theme-check">{t.id === theme && <Check size={14} strokeWidth={2} />}</span>
          </button>
        ))}
      </div>
    </MenuPopover>
  );
}
