import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen, Bot, ClipboardList, Compass, Database, Eye, FolderKanban, Globe, Layers, Lock,
  LogIn, LogOut, Pencil, Plus, ScanEye, ShieldCheck, UserRound, Users,
} from "lucide-react";
import { Hint, MODEL_TIERS } from "../ui/index.js";
import {
  accessOf, accessWord, agentsOf, ancestors, branchColumns, childrenOf, descendants, effectiveHeadId,
  handbooksForRole, memoriesOf, nextAccess, parentStripes, roleKind, rowAgents, runtimeHandbookRole, SCOPE_LABEL,
} from "./topologyMatrixModel.js";

const ROLE_ICON = { architect: Compass, lead: Users, worker: Bot, reviewer: ScanEye, qa: ShieldCheck, watchdog: ScanEye };
const TIER_ICON = Object.fromEntries(MODEL_TIERS.map((t) => [t.value, t.icon]));
const SCOPE_ICON = { global: Globe, project: FolderKanban, domain: Layers, mission: ClipboardList, private: Lock };

export function RoleIcon({ role, size = 15 }) {
  const Icon = ROLE_ICON[roleKind(role)] || Bot;
  return <Icon size={size} aria-label={role || "agent"} role="img" />;
}
export function ScopeIcon({ scopeType, size = 15 }) {
  const Icon = SCOPE_ICON[scopeType] || FolderKanban;
  return <Icon size={size} aria-label={SCOPE_LABEL[scopeType] || "Memory"} role="img" />;
}
function TierIcon({ tier, size = 14 }) {
  const Icon = TIER_ICON[tier] || Scale;
  return <Icon size={size} aria-label={(tier || "balanced") + " model"} role="img" />;
}

export function Glyph({ access }) {
  if (access === "R") return <span className="tm-glyph R" aria-hidden="true"><Eye size={15} /></span>;
  if (access === "RW") return <span className="tm-glyph RW" aria-hidden="true"><Pencil size={15} /></span>;
  return <span className="tm-glyph none" aria-hidden="true"><i /></span>;
}

function HeadMark({ compact = false }) {
  return (
    <span className={"tm-head" + (compact ? " compact" : "")} title="Head: receives the goal and delivers the result" aria-label="Head: receives the goal and delivers the result" role="img">
      <LogIn size={11} aria-hidden="true" /><LogOut size={11} aria-hidden="true" />
    </span>
  );
}

export function HandbookButton({ books, onOpen }) {
  if (!books?.length) return null;
  const names = books.map((b) => b.name).join(", ");
  return (
    <Hint content={names}>
      <button
        type="button"
        className="tm-book"
        aria-label={"Handbook: " + names}
        data-handbook-icon={books.map((b) => b.id).join(" ")}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); onOpen?.(books, e.currentTarget); }}
      >
        <BookOpen size={13} aria-hidden="true" />
      </button>
    </Hint>
  );
}

export function AddButton({ kind, onClick, disabled }) {
  const label = kind === "agent" ? "Add agent" : "Add memory";
  const Icon = kind === "agent" ? UserRound : Database;
  return (
    <Hint content={label}>
      <button type="button" className="tm-add" onClick={onClick} disabled={disabled} aria-label={label} title={label} data-action={"add-" + kind}>
        <Plus size={13} aria-hidden="true" /><Icon size={14} aria-hidden="true" />
      </button>
    </Hint>
  );
}

/* ---------------- chart ---------------- */

const NW = 172;
const NH = 66;

export function TopologyChart({ draft, selectedId, hover, onHover, onSelect, onMove, onOpenHandbook, scopes, manual }) {
  const canvasRef = useRef(null);
  const [, force] = useState(0);
  const headId = effectiveHeadId(draft);
  const stripes = useMemo(() => parentStripes(draft), [draft]);
  const layout = useMemo(() => {
    const { roots, cols } = branchColumns(draft);
    const nCols = Math.max(1, cols.length);
    const gap = 20, pad = 18, vGap = 48, rootGap = 54, top = 18;
    const contentW = pad * 2 + nCols * NW + (nCols - 1) * gap;
    const hasRoot = roots.length > 0;
    const colTop = hasRoot ? top + NH + rootGap : top;
    const pos = new Map();
    cols.forEach((col, ci) => {
      const x = pad + ci * (NW + gap);
      col.items.forEach((id, ri) => pos.set(id, { x, y: colTop + ri * (NH + vGap) }));
    });
    for (const r of roots) {
      const xs = cols.filter((c) => c.root === r.id).map((c) => pos.get(c.items[0])).filter(Boolean);
      const cx = xs.length ? (Math.min(...xs.map((p) => p.x)) + Math.max(...xs.map((p) => p.x + NW))) / 2 : contentW / 2;
      pos.set(r.id, { x: Math.max(pad, Math.min(contentW - NW - pad, cx - NW / 2)), y: top });
    }
    for (const [id, p] of Object.entries(manual || {})) if (pos.has(id)) pos.set(id, { ...p });
    let right = contentW, bottom = 160;
    for (const p of pos.values()) { right = Math.max(right, p.x + NW + pad); bottom = Math.max(bottom, p.y + NH + pad); }
    return { pos, w: right, h: bottom };
  }, [draft, manual]);

  useLayoutEffect(() => { force((n) => n + 1); }, [layout]);

  const peerDip = (() => {
    const pos = layout.pos;
    let dip = 0;
    for (const e of draft.edges || []) {
      if (e.kind !== "peer") continue;
      const a = pos.get(e.from), b = pos.get(e.to);
      if (!a || !b || Math.abs(a.y - b.y) >= 4) continue;
      const left = a.x < b.x ? a : b, right = a.x < b.x ? b : a;
      const between = [...pos.values()].some((q) => q !== a && q !== b && Math.abs(q.y - a.y) < 4 && q.x > left.x && q.x < right.x);
      if (between) dip = Math.max(dip, a.y + NH + 28);
    }
    return dip;
  })();

  const agents = agentsOf(draft);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const focusAgent = hover?.type === "agent" ? hover.id : (selectedId && byId.has(selectedId) ? selectedId : null);
  const focusMem = hover?.type === "memory" ? hover.id : null;
  const chain = new Set();
  if (focusAgent && !focusMem) {
    chain.add(focusAgent);
    ancestors(draft, focusAgent).forEach((x) => chain.add(x));
    descendants(draft, focusAgent).forEach((x) => chain.add(x));
  }
  const writers = new Set(), readers = new Set();
  if (focusMem) {
    for (const a of agents) {
      const ac = accessOf(draft.edges, a.id, focusMem);
      if (ac === "RW") writers.add(a.id);
      else if (ac === "R") readers.add(a.id);
    }
  }

  const drag = useRef(null);
  const onPointerDown = (event, a) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const p = layout.pos.get(a.id) || { x: 0, y: 0 };
    drag.current = { id: a.id, sx: event.clientX, sy: event.clientY, ox: p.x, oy: p.y, moved: false };
    const move = (ev) => {
      const d = drag.current;
      if (!d) return;
      const dx = ev.clientX - d.sx, dy = ev.clientY - d.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
      if (d.moved) onMove(d.id, { x: Math.max(0, Math.round(d.ox + dx)), y: Math.max(0, Math.round(d.oy + dy)) }, false);
    };
    const up = () => {
      const d = drag.current;
      drag.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (d?.moved) onMove(d.id, null, true);
      else onSelect(a.id);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const links = [];
  const pos = layout.pos;
  const drawnPeer = new Set();
  const peerBetween = (a, b) => (draft.edges || []).some((e) => e.kind === "peer" && ((e.from === a && e.to === b) || (e.from === b && e.to === a)));
  for (const e of draft.edges || []) {
    if (e.kind !== "control") continue;
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) continue;
    const on = !focusAgent || focusMem ? !focusMem : chain.has(e.from) && chain.has(e.to);
    const dim = focusMem ? true : !on;
    if (b.y >= a.y + NH - 2) {
      const x1 = a.x + NW / 2, y1 = a.y + NH, x2 = b.x + NW / 2, y2 = b.y;
      const mid = y1 + (y2 - y1) / 2;
      const d = Math.abs(x1 - x2) < 2 ? "M" + x1 + " " + y1 + " V" + y2 : "M" + x1 + " " + y1 + " V" + mid + " H" + x2 + " V" + y2;
      links.push(<path key={e.id} d={d} className="tm-link" markerEnd="url(#tm-arrow)" opacity={dim ? 0.2 : 1} data-link={e.id} onClick={(ev) => { ev.stopPropagation(); onSelect(e.id, "edge"); }} />);
      if (peerBetween(e.from, e.to)) {
        drawnPeer.add([e.from, e.to].sort().join("|"));
        const pd = Math.abs(x1 - x2) < 2 ? "M" + (x2 + 12) + " " + (y2 - 1) + " V" + (y1 + 1) : "M" + (x2 + 12) + " " + y2 + " V" + mid + " H" + (x1 + 12) + " V" + y1;
        links.push(<path key={e.id + "-peer"} d={pd} className="tm-link peer" markerEnd="url(#tm-arrow-peer)" opacity={dim ? 0.18 : 0.95} />);
      }
    } else {
      // Sideways or upward control: route around the right side.
      const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x + NW, y2 = b.y + NH / 2;
      const rx = Math.max(x1, x2) + 14;
      links.push(<path key={e.id} d={"M" + x1 + " " + y1 + " H" + rx + " V" + y2 + " H" + (x2 + 1)} className="tm-link" markerEnd="url(#tm-arrow)" opacity={dim ? 0.2 : 1} data-link={e.id} onClick={(ev) => { ev.stopPropagation(); onSelect(e.id, "edge"); }} />);
    }
  }
  for (const e of draft.edges || []) {
    if (e.kind !== "peer") continue;
    const key = [e.from, e.to].sort().join("|");
    if (drawnPeer.has(key)) continue;
    drawnPeer.add(key);
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) continue;
    const sameRow = Math.abs(a.y - b.y) < 4;
    let d;
    if (sameRow) {
      const left = a.x < b.x ? a : b, right = a.x < b.x ? b : a;
      const between = [...pos.values()].some((q) => q !== a && q !== b && Math.abs(q.y - a.y) < 4 && q.x > left.x && q.x < right.x);
      if (between) {
        // Route under the row so the line never runs behind a card in between.
        const yb = a.y + NH, dip = yb + 16;
        d = "M" + (left.x + NW / 2) + " " + yb + " V" + dip + " H" + (right.x + NW / 2) + " V" + yb;
      } else {
        d = "M" + (left.x + NW) + " " + (left.y + NH / 2) + " H" + right.x;
      }
    } else {
      const topN = a.y < b.y ? a : b, botN = a.y < b.y ? b : a;
      d = "M" + (topN.x + NW / 2 + 12) + " " + (topN.y + NH) + " V" + botN.y;
    }
    links.push(<path key={e.id} d={d} className="tm-link peer" opacity={focusAgent && !focusMem && !(chain.has(e.from) && chain.has(e.to)) ? 0.18 : 0.9} data-link={e.id} onClick={(ev) => { ev.stopPropagation(); onSelect(e.id, "edge"); }} />);
  }

  return (
    <div
      ref={canvasRef}
      className="tm-canvas"
      style={{ width: layout.w, minWidth: "100%", height: Math.max(layout.h, peerDip), "--tm-content-w": layout.w + "px" }}
      data-topology-canvas="1"
      onPointerDown={() => onSelect(null)}
    >
      <svg className="tm-links" style={{ left: "var(--tm-offset)", right: "auto" }} width={layout.w} height={Math.max(layout.h, peerDip)} viewBox={"0 0 " + layout.w + " " + Math.max(layout.h, peerDip)} aria-hidden="true">
        <defs>
          <marker id="tm-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10 z" className="tm-arrow" /></marker>
          <marker id="tm-arrow-peer" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10 z" className="tm-arrow-peer" /></marker>
        </defs>
        {links}
      </svg>
      {agents.map((a) => {
        const p = pos.get(a.id);
        if (!p) return null;
        const cls = ["tm-node"];
        if (selectedId === a.id) cls.push("sel");
        if (focusMem) {
          if (writers.has(a.id)) cls.push("writer");
          else if (readers.has(a.id)) cls.push("reader");
          else cls.push("dim");
        } else if (focusAgent) {
          if (chain.has(a.id)) cls.push("hl");
          else cls.push("dim");
        }
        const stripe = stripes.get(a.id);
        const books = handbooksForRole(scopes, runtimeHandbookRole(a));
        return (
          <div
            key={a.id}
            className={cls.join(" ")}
            style={{ left: "calc(" + p.x + "px + var(--tm-offset))", top: p.y, width: NW, minHeight: NH, "--role": "var(--tm-role-" + roleKind(a.role) + ")", ...(stripe ? { "--stripe": stripe.color } : {}) }}
            data-node={a.id}
            data-kind="agent"
            data-agent={a.id}
            data-head={headId === a.id ? "1" : undefined}
            role="group"
            tabIndex={0}
            aria-label={a.label + ", " + (a.role || "agent") + (headId === a.id ? ", head" : "")}
            title={a.label + " · " + (a.role || "agent") + " · " + (a.modelTier || "balanced")}
            onPointerDown={(e) => onPointerDown(e, a)}
            onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onSelect(a.id); } }}
            onMouseEnter={() => onHover({ type: "agent", id: a.id })}
            onMouseLeave={() => onHover(null)}
          >
            {stripe && <span className="tm-stripe" aria-hidden="true" />}
            {focusMem && writers.has(a.id) && <span className="tm-mark writer" aria-hidden="true"><Pencil size={11} /></span>}
            {focusMem && readers.has(a.id) && <span className="tm-mark reader" aria-hidden="true"><Eye size={11} /></span>}
            <div className="tm-toprow">
              <span className="tm-role"><RoleIcon role={a.role} /></span>
              <span className="tm-topright">
                <HandbookButton books={books} onOpen={onOpenHandbook} />
                {headId === a.id && <HeadMark />}
                <span className="tm-tier"><TierIcon tier={a.modelTier} /></span>
              </span>
            </div>
            <div className="tm-label">{a.label}</div>
            {a.model && <div className="tm-model">{a.model}</div>}
          </div>
        );
      })}
    </div>
  );
}

/* ---------------- matrix ---------------- */

export function AccessMatrix({ draft, selectedId, hover, onHover, onSelect, onCycle, onOpenHandbook, scopes }) {
  const mems = memoriesOf(draft);
  const rows = rowAgents(draft);
  const headId = effectiveHeadId(draft);
  const stripes = useMemo(() => parentStripes(draft), [draft]);
  const focusMem = hover?.type === "memory" ? hover.id : (selectedId && mems.some((m) => m.id === selectedId) ? selectedId : null);
  const focusAgent = hover?.type === "agent" ? hover.id : (selectedId && !focusMem ? selectedId : null);
  const byId = new Map((draft.nodes || []).map((n) => [n.id, n]));

  const onCellKey = (e, agentId, memId) => {
    const cell = e.currentTarget;
    const td = cell.closest("td");
    const tr = cell.closest("tr");
    const idx = [...tr.children].indexOf(td);
    let target = null;
    if (e.key === "ArrowRight") target = tr.children[idx + 1]?.querySelector("button");
    else if (e.key === "ArrowLeft") target = tr.children[idx - 1]?.querySelector("button");
    else if (e.key === "ArrowDown") target = tr.nextElementSibling?.children[idx]?.querySelector("button");
    else if (e.key === "ArrowUp") target = tr.previousElementSibling?.children[idx]?.querySelector("button");
    if (target) { e.preventDefault(); target.focus(); }
  };

  return (
    <table className="tm-matrix" data-access-matrix="1">
      <thead>
        <tr>
          <th className="tm-corner" aria-hidden="true" />
          {mems.map((m) => (
            <th
              key={m.id}
              data-col={m.id}
              className={focusMem === m.id ? "hl-col" : ""}
              style={{ "--sc": "var(--tm-scope-" + (m.scopeType || "project") + ")" }}
            >
              <button
                type="button"
                className={"tm-colhead" + (selectedId === m.id ? " sel" : "")}
                data-mem={m.id}
                data-node={m.id}
                data-kind="memory"
                title={m.label + " · " + (SCOPE_LABEL[m.scopeType] || "Memory")}
                aria-label={m.label + ", " + (SCOPE_LABEL[m.scopeType] || "Memory")}
                onClick={() => onSelect(m.id)}
                onMouseEnter={() => onHover({ type: "memory", id: m.id })}
                onMouseLeave={() => onHover(null)}
                onFocus={() => onHover({ type: "memory", id: m.id })}
                onBlur={() => onHover(null)}
              >
                <span className="tm-scope"><ScopeIcon scopeType={m.scopeType} /></span>
                <span className="nm">{m.label}</span>
              </button>
            </th>
          ))}
        </tr>
      </thead>
      <tbody onMouseLeave={() => onHover(null)}>
        {rows.map(({ a, depth }) => {
          const stripe = stripes.get(a.id);
          const books = handbooksForRole(scopes, runtimeHandbookRole(a));
          const ac = focusMem ? accessOf(draft.edges, a.id, focusMem) : null;
          const rowCls = [];
          if (selectedId === a.id) rowCls.push("sel-row");
          if (focusAgent === a.id) rowCls.push("hl-row");
          if (focusMem && ac === "RW") rowCls.push("writer-row");
          if (focusMem && ac === "R") rowCls.push("reader-row");
          if (focusMem && !ac) rowCls.push("dim-row");
          return (
            <tr
              key={a.id}
              data-row={a.id}
              className={rowCls.join(" ")}
              style={{ "--role": "var(--tm-role-" + roleKind(a.role) + ")", ...(stripe ? { "--stripe": stripe.color } : {}) }}
              onMouseEnter={() => onHover({ type: "agent", id: a.id })}
            >
              <th className={"tm-rowhead" + (depth > 1 ? " child" : "")} data-agent={a.id}>
                <button type="button" className="tm-who" onClick={() => onSelect(a.id)} data-row-agent={a.id} title={a.label + " · " + (a.role || "agent") + " · " + (a.modelTier || "balanced")}>
                  {stripe && <span className="tm-stripe" aria-hidden="true" />}
                  <span className="tm-role"><RoleIcon role={a.role} /></span>
                  <span className="nm">{a.label}</span>
                  {headId === a.id && <HeadMark compact />}
                </button>
                <HandbookButton books={books} onOpen={onOpenHandbook} />
              </th>
              {mems.map((m) => {
                const access = accessOf(draft.edges, a.id, m.id);
                const label = a.label + " · " + m.label + ": " + accessWord(access);
                const mine = focusAgent === a.id && access;
                return (
                  <td key={m.id} data-col={m.id} data-agent={a.id} className={mine ? "mine" : ""} style={{ "--sc": "var(--tm-scope-" + (m.scopeType || "project") + ")" }}>
                    <button
                      type="button"
                      className="tm-cell"
                      data-cell={a.id + "|" + m.id}
                      data-access={access || "none"}
                      title={label + " (click to change)"}
                      aria-label={label}
                      onClick={(e) => { e.stopPropagation(); onCycle(a.id, m.id, nextAccess(access)); }}
                      onKeyDown={(e) => onCellKey(e, a.id, m.id)}
                      onFocus={() => onHover({ type: "agent", id: a.id })}
                    >
                      <Glyph access={access} />
                    </button>
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/* ---------------- mobile cards ---------------- */

export function MobileAgents({ draft, selectedId, onSelect, onCycle, onOpenHandbook, scopes }) {
  const mems = memoriesOf(draft);
  const rows = rowAgents(draft);
  const headId = effectiveHeadId(draft);
  const stripes = parentStripes(draft);
  return (
    <div className="tm-mlist" data-mobile-agents="1">
      {rows.map(({ a, depth }) => {
        const stripe = stripes.get(a.id);
        const books = handbooksForRole(scopes, runtimeHandbookRole(a));
        return (
          <article
            key={a.id}
            className={"tm-mcard" + (depth > 1 ? " child" : "") + (selectedId === a.id ? " sel" : "")}
            style={{ "--role": "var(--tm-role-" + roleKind(a.role) + ")", ...(stripe ? { "--stripe": stripe.color } : {}) }}
            data-agent={a.id}
            data-node={a.id}
            onClick={(e) => { if (!e.target.closest("button")) onSelect(a.id); }}
          >
            {stripe && <span className="tm-stripe" aria-hidden="true" />}
            <div className="hd">
              <button type="button" className="tm-mname" onClick={() => onSelect(a.id)} aria-label={"Edit " + a.label}>
                <span className="tm-role"><RoleIcon role={a.role} /></span>
                <span className="nm">{a.label}</span>
                {headId === a.id && <HeadMark compact />}
              </button>
              <HandbookButton books={books} onOpen={onOpenHandbook} />
              <span className="tm-tier"><TierIcon tier={a.modelTier} /></span>
            </div>
            <div className="mems">
              {mems.map((m) => {
                const ac = accessOf(draft.edges, a.id, m.id);
                const label = m.label + ": " + accessWord(ac);
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={"tm-mchip" + (ac ? "" : " off")}
                    data-agent={a.id}
                    data-mem={m.id}
                    data-access={ac || "none"}
                    style={{ "--sc": "var(--tm-scope-" + (m.scopeType || "project") + ")" }}
                    title={label}
                    aria-label={a.label + " · " + label}
                    onClick={(e) => { e.stopPropagation(); onCycle(a.id, m.id, nextAccess(ac)); }}
                  >
                    <ScopeIcon scopeType={m.scopeType} size={13} /><b>{m.label}</b><Glyph access={ac} />
                  </button>
                );
              })}
              {!mems.length && <span className="tm-glyph none" aria-label="No memories"><i /></span>}
            </div>
          </article>
        );
      })}
    </div>
  );
}

export function AccessLegend() {
  return (
    <span className="tm-legend" aria-label="Read, read and write, no access">
      <span title="Read" aria-label="Read" role="img"><Glyph access="R" /></span>
      <span title="Read and write" aria-label="Read and write" role="img"><Glyph access="RW" /></span>
      <span title="No access" aria-label="No access" role="img"><Glyph access={null} /></span>
    </span>
  );
}

export function LinkLegend() {
  return (
    <span className="tm-legend" aria-label="Control, peer" title="Control · peer">
      <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" strokeWidth="1.6" /></svg>
      <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 3" /></svg>
    </span>
  );
}

export function useTopologyLayout(stageRef, draft) {
  const [layout, setLayout] = useState({ side: true, chart: 1, matrix: 1 });
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const decide = () => {
      const chart = stage.querySelector(".tm-canvas");
      const matrix = stage.querySelector(".tm-matrix");
      const chartW = chart ? parseFloat(chart.style.width) || chart.scrollWidth : 0;
      const matrixW = matrix ? matrix.scrollWidth + 16 : 0;
      const available = Math.max(1, stage.clientWidth - 14);
      const fits = chartW + matrixW <= available + 4;
      let c = Math.max(chartW, 440);
      let m = Math.max(matrixW, 440);
      if (fits && chartW && matrixW) {
        // Give each pane its natural width and share the remaining space.
        const extra = available - chartW - matrixW;
        c = chartW + extra * 0.55;
        m = matrixW + extra * 0.45;
        if (m < 360) { c -= 360 - m; m = 360; }
      }
      const next = { side: fits || !chartW || !matrixW, chart: Math.round(c), matrix: Math.round(m) };
      setLayout((prev) => prev.side === next.side && prev.chart === next.chart && prev.matrix === next.matrix ? prev : next);
    };
    decide();
    const ro = new ResizeObserver(decide);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [stageRef, draft]);
  return layout;
}

export function HandbookPopover({ pop, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!pop) return;
    const onDoc = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [pop, onClose]);
  if (!pop) return null;
  const vw = window.innerWidth, vh = window.innerHeight;
  const left = Math.max(8, Math.min(pop.x, vw - 328));
  const top = Math.max(8, Math.min(pop.y, vh - 200));
  return (
    <div ref={ref} className="tm-hbpop" style={{ left, top }} role="dialog" aria-label="Handbook" data-handbook-popover="1">
      {pop.books.map((b) => (
        <section key={b.id} data-handbook={b.id}>
          <header><BookOpen size={13} aria-hidden="true" /><strong>{b.name}</strong></header>
          {b.description && <p className="desc">{b.description}</p>}
          <ul>
            {(b.items || []).filter((it) => (it.status || "active") === "active" && !it.removed && !(it.type === "check" && it.enabled === false)).map((it) => <li key={it.id}>{it.type === "check" ? "Check: " : ""}{it.text}</li>)}
          </ul>
        </section>
      ))}
      <button type="button" className="tm-hbclose" onClick={onClose} aria-label="Close handbook"><span aria-hidden="true">×</span></button>
    </div>
  );
}
