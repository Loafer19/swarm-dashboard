import React, { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Hint } from "./Tooltip.jsx";
import { pushToast } from "../toast.js";

export function CopyButton({ value, label = "Copy", className = "", alwaysVisible = false, size = 12 }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  if (!value) return null;

  const onCopy = async (e) => {
    e.stopPropagation();
    e.preventDefault();
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard?.writeText(String(value));
      setCopied(true);
      pushToast({ ok: true, text: "Copied" });
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };

  return (
    <Hint content={copied ? "Copied!" : label} side="top">
      <button
        type="button"
        onClick={onCopy}
        aria-label={copied ? "Copied" : label}
        className={
          "copy-btn" +
          (alwaysVisible ? " copy-btn-visible" : " copy-on-hover") +
          (copied ? " is-copied" : "") +
          (className ? " " + className : "")
        }
      >
        {copied ? <Check size={size} strokeWidth={1.75} className="shrink-0" /> : <Copy size={size} strokeWidth={1.75} className="shrink-0" />}
      </button>
    </Hint>
  );
}
