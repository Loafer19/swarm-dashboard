import React from "react";
import * as RadixSelect from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";

const EMPTY = "__empty__";

export function Select({ value, onValueChange, options, ariaLabel, placeholder = "Select", className = "" }) {
  const items = (options || []).map((o) => ({
    value: o.value === "" ? EMPTY : String(o.value),
    label: o.label,
  }));
  const current = value === "" || value == null
    ? (items.some((i) => i.value === EMPTY) ? EMPTY : undefined)
    : String(value);
  return (
    <RadixSelect.Root value={current} onValueChange={(next) => onValueChange(next === EMPTY ? "" : next)}>
      <RadixSelect.Trigger aria-label={ariaLabel} className={"ui-select inline-flex w-full" + (className ? " " + className : "")}>
        <RadixSelect.Value placeholder={placeholder} />
        <RadixSelect.Icon className="ui-select-icon">
          <ChevronDown size={14} strokeWidth={1.75} />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content className="ui-select-content" position="popper" sideOffset={4}>
          <RadixSelect.Viewport>
            {items.map((o) => (
              <RadixSelect.Item key={o.value} value={o.value} className="ui-select-item">
                <RadixSelect.ItemText>{o.label}</RadixSelect.ItemText>
                <RadixSelect.ItemIndicator className="ui-select-check">
                  <Check size={14} strokeWidth={1.75} />
                </RadixSelect.ItemIndicator>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}
