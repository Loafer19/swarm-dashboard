import React, { useRef } from "react";
import { Brain, Scale, Zap } from "lucide-react";
import { Hint } from "./Tooltip.jsx";

export function Segmented({ ariaLabel, options, toggles = false, chips = false, row = false }) {
  const refs = useRef([]);
  const selected = options.findIndex((o) => o.selected);
  const focusable = selected >= 0 ? selected : 0;

  const onKeyDown = (e, index) => {
    if (toggles) return;
    let next;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (index + 1) % options.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (index - 1 + options.length) % options.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = options.length - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    refs.current[next]?.focus();
    if (!options[next].selected && !options[next].manualKeyboard) options[next].onSelect();
  };

  return (
    <div className={"topo-seg" + (chips ? " sw-chips glass" : "") + (row ? " sw-chips-row" : "")} role={toggles ? "group" : "radiogroup"} aria-label={ariaLabel}>
      {options.map((o, i) => {
        const Icon = o.icon;
        const button = (
          <button
            key={o.value}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role={toggles ? undefined : "radio"}
            aria-checked={toggles ? undefined : Boolean(o.selected)}
            aria-pressed={toggles ? Boolean(o.selected) : undefined}
            tabIndex={toggles || i === focusable ? 0 : -1}
            className={(o.selected ? "on" : "") + (chips ? " rounded-[4px]" : "")}
            onClick={() => { if (toggles || !chips || !o.selected) o.onSelect(); }}
            onKeyDown={(e) => onKeyDown(e, i)}
            data-value={o.value}
            data-model-tier={chips && !row ? o.value : undefined}
            {...(o.data || {})}
          >
            {Icon && <Icon size={14} aria-hidden="true" />}
            <span>{o.label}</span>
          </button>
        );
        return o.tooltip ? <Hint key={o.value} content={o.tooltip}>{button}</Hint> : button;
      })}
    </div>
  );
}

export const MODEL_TIERS = [
  { value: "reasoning", label: "Reasoning", icon: Brain, tooltip: "Reasoning — Lead / Architect" },
  { value: "balanced", label: "Balanced", icon: Scale, tooltip: "Balanced — Coder / Reviewer" },
  { value: "fast", label: "Fast", icon: Zap, tooltip: "Fast — QA / Verifier" },
];

export function ModelTierPicker({ value, onValueChange }) {
  return (
    <Segmented
      ariaLabel="Model tier"
      chips
      options={MODEL_TIERS.map((t) => ({ ...t, selected: value === t.value, onSelect: () => onValueChange(t.value) }))}
    />
  );
}
