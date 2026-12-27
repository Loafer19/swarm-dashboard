import React, { useEffect, useRef, useState } from "react";
import { Pause, Play, Radio } from "lucide-react";
import { timeKyiv } from "../App.jsx";
import { Button } from "../ui/index.js";

function label(ts) {
  return timeKyiv(ts).slice(0, 5);
}

function ticksFor(start, span, width) {
  const count = Math.max(2, Math.floor((width || 280) / 52));
  const steps = [1, 2, 3, 4, 6, 8, 12, 24];
  let stepH = 24;
  for (const s of steps) {
    if (Math.floor(24 / s) + 1 <= count) { stepH = s; break; }
  }
  const out = [];
  for (let h = 0; h <= 24; h += stepH) out.push(start + (h / 24) * span);
  return out;
}

export default function Scrubber({ replay }) {
  const track = useRef(null);
  const [width, setWidth] = useState(320);
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth || 320);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const now = Date.now();
  const start = now - replay.span;
  const at = replay.mode === "live" ? now : replay.time;
  const pct = Math.max(0, Math.min(100, ((at - start) / replay.span) * 100));
  const hours = ticksFor(start, replay.span, width);

  const seek = (clientX) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    replay.scrub(start + ratio * replay.span);
  };
  const nudge = (dir) => {
    const step = replay.span * 0.02;
    replay.scrub((replay.mode === "live" ? Date.now() : replay.time) + dir * step);
  };

  return (
    <div className="graph-scrubber select-none">
      <Button variant="primary" size="sm" className="shrink-0" onClick={() => (replay.playing ? replay.pause() : replay.play())}>{replay.playing ? <Pause size={14} strokeWidth={1.75} /> : <Play size={14} strokeWidth={1.75} />}{replay.playing ? "Pause" : "Play"}</Button>
      <div className="scrub-speeds seg">
        {[1, 2, 5].map((n) => (
          <button key={n} type="button" data-on={replay.speed === n ? "1" : "0"} aria-pressed={replay.speed === n} onClick={() => replay.setSpeed(n)}>{n}x</button>
        ))}
      </div>
      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label="Timeline"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-valuetext={label(at)}
        className="relative h-9 flex-1 min-w-[88px]"
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); seek(e.clientX); }}
        onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) seek(e.clientX); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") { e.preventDefault(); nudge(-1); }
          else if (e.key === "ArrowRight") { e.preventDefault(); nudge(1); }
          else if (e.key === "Home") { e.preventDefault(); replay.scrub(start); }
          else if (e.key === "End") { e.preventDefault(); replay.goLive(); }
        }}
      >
        <div className="absolute top-2 left-0 right-0 h-1 rounded-full bg-white/10" />
        <div className="absolute top-2 left-0 h-1 rounded-full bg-accent/85" style={{ width: pct + "%" }} />
        {hours.map((t, i) => {
          const edge = i === 0 ? "" : i === hours.length - 1 ? "-translate-x-full" : "-translate-x-1/2";
          return (
            <div key={i} className="absolute top-0" style={{ left: ((t - start) / replay.span) * 100 + "%" }}>
              <div className="w-px h-1.5 mt-[5px] bg-white/35" />
              <div className={"absolute top-[15px] mono text-[10px] leading-none text-white/60 whitespace-nowrap " + edge}>{label(t)}</div>
            </div>
          );
        })}
        <div className="absolute top-[5px] w-2.5 h-2.5 rounded-full bg-accent border-2 border-[#0c0e13]" style={{ left: "calc(" + pct + "% - 5px)" }} />
      </div>
      <div className={"mono text-[10px] h-7 px-2 rounded-md border inline-flex items-center shrink-0 whitespace-nowrap " + (replay.mode === "replay" ? "border-amber-300/50 text-amber-200" : "border-white/10 text-white/55")}>
        {replay.mode === "replay" ? "REPLAY" : "LIVE"} · {label(at)}
      </div>
      <Button variant={replay.mode === "live" ? "primary" : "secondary"} size="sm" className="shrink-0" onClick={replay.goLive}><Radio size={14} strokeWidth={1.75} />LIVE</Button>
    </div>
  );
}

export function HeatLegend() {
  return (
    <div className="glass px-3 py-2 mono text-[10px] text-white/70" style={{ background: "rgba(12,14,19,0.94)" }}>
      <div className="uppercase tracking-widest text-white/40 mb-1">Load</div>
      <div className="h-1.5 w-32 rounded" style={{ background: "linear-gradient(90deg,#2f6bff,#3ddc97,#f5c542,#ff5500,#ff2d55)" }} />
      <div className="flex justify-between text-white/45 mt-0.5"><span>low</span><span>high</span></div>
      <div className="text-white/40 mt-1">active runs · queue · burn</div>
    </div>
  );
}
