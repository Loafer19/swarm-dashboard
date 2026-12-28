// Structural prompt truncation shared by the mission supervisor prompt and adapter task
// descriptions. Instead of cutting mid-text with slice(), whole lines are dropped from the
// lowest-priority sections first, and every drop leaves an explicit "N omitted" marker.

function envInt(name, fallback, min) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.round(n) : fallback;
}

// Supervisor prompt budget (was 8000, which hid workers, blackboard and topology from cycle 3 on).
export const SUPERVISOR_PROMPT_CAP = envInt("SWARM_SUPERVISOR_PROMPT_CAP", 24000, 4000);
// Adapter-side cap for stored task descriptions (supervisor issues carry the full supervisor prompt).
export const TASK_DESCRIPTION_CAP = envInt("SWARM_TASK_DESCRIPTION_CAP", 24000, 4000);

function markerFor(n, indent = "  ") {
  return indent + "… " + n + " line" + (n === 1 ? "" : "s") + " omitted";
}

function renderSection(s) {
  const lines = s.lines.slice();
  if (s.omitted > 0) {
    const at = Math.max(0, Math.min(lines.length, s.markerAt == null ? lines.length : s.markerAt));
    lines.splice(at, 0, markerFor(s.omitted, s.indent || "  "));
  }
  return lines.join("\n");
}

function totalLength(sections, sep) {
  return sections.map(renderSection).filter((t) => t.length).join(sep).length;
}

/**
 * sections: [{ lines: string[], priority: number, keep?: "head"|"tail", minLines?: number, pinned?: number[] }]
 * Higher priority sections are trimmed later. Pinned line indexes are never dropped.
 * Returns the joined text, never longer than cap (unless the pinned content alone exceeds it,
 * in which case the text is cut at the last full line that fits).
 */
export function fitSections(sections, cap, sep = "\n") {
  const secs = sections.map((s) => ({
    keep: "head",
    minLines: 1,
    pinned: [],
    ...s,
    lines: [...(s.lines || [])],
    omitted: s.omitted || 0,
  }));
  if (totalLength(secs, sep) <= cap) return secs.map(renderSection).filter((t) => t.length).join(sep);

  const order = secs.map((s, i) => i).sort((a, b) => (secs[a].priority - secs[b].priority) || (b - a));
  for (const idx of order) {
    const s = secs[idx];
    const pinned = new Set(s.pinned);
    while (totalLength(secs, sep) > cap) {
      const droppable = s.lines.map((_, i) => i).filter((i) => !pinned.has(i));
      if (droppable.length <= s.minLines) break;
      // Drop from the end when the head matters most (keep: "head"), otherwise from the start.
      const victim = s.keep === "tail" ? droppable[0] : droppable[droppable.length - 1];
      s.lines.splice(victim, 1);
      for (const p of [...pinned]) if (p > victim) { pinned.delete(p); pinned.add(p - 1); }
      if (s.markerAt != null && s.markerAt > victim) s.markerAt -= 1;
      s.omitted += 1;
    }
    if (totalLength(secs, sep) <= cap) break;
  }

  // Still too long: drop whole lowest-priority sections (keeping their first line as a stub).
  for (const idx of order) {
    if (totalLength(secs, sep) <= cap) break;
    const s = secs[idx];
    if (s.priority >= 100 || s.lines.length <= 1) continue;
    s.omitted += s.lines.length - 1;
    s.lines = s.lines.slice(0, 1);
  }

  let text = secs.map(renderSection).filter((t) => t.length).join(sep);
  if (text.length > cap) {
    const lines = text.split("\n");
    let dropped = 0;
    while (lines.length > 1 && lines.join("\n").length + 40 > cap) {
      lines.pop();
      dropped += 1;
    }
    text = lines.join("\n") + "\n" + markerFor(dropped, "");
    if (text.length > cap) text = lines.join("\n").slice(0, cap);
  }
  return text;
}

const SECTION_PRIORITY = [
  [/WORKER LEDGER|MISSION PR|INTEGRATION GATE|^Goal:|^Mission:/i, 100],
  [/BLACKBOARD/i, 80],
  [/TOPOLOGY SUMMARY/i, 70],
  [/STATE JSON/i, 60],
  [/MEMORY|scopeId=/i, 40],
];

function sectionPriority(lines, index) {
  const headText = lines.slice(0, 3).join("\n");
  for (const [re, p] of SECTION_PRIORITY) if (re.test(headText)) return p;
  return index === 0 ? 90 : 30;
}

// Generic structural cap for task descriptions: split on blank lines into sections, keep the
// instructions/goal/ledger/blackboard, and drop whole lines from the least important sections.
export function capDescription(text, cap = TASK_DESCRIPTION_CAP) {
  const s = String(text || "");
  if (s.length <= cap) return s;
  const blocks = [];
  let cur = [];
  for (const line of s.split("\n")) {
    if (!line.trim() && cur.length) {
      blocks.push(cur);
      cur = [];
      continue;
    }
    cur.push(line);
  }
  if (cur.length) blocks.push(cur);
  const sections = blocks.map((lines, i) => ({
    lines,
    priority: sectionPriority(lines, i),
    keep: "head",
    minLines: 1,
  }));
  return fitSections(sections, cap, "\n\n");
}
