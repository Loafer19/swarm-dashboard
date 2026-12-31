// Coverage of the project map: source files, API routes and persisted store writes.
import fs from "node:fs";
import path from "node:path";

const words = (a) => (a || []).flatMap((s) => String(s).split(/\s+/)).filter(Boolean);

export function indexAreas(indexText) {
  const areas = [];
  let cur = null;
  for (const line of (indexText || "").split("\n")) {
    const m = line.match(/^area (.+)$/);
    if (m) { cur = { name: m[1].trim(), files: [], code: [] }; areas.push(cur); continue; }
    if (!cur) continue;
    const f = line.match(/^  file: (.+)$/);
    if (f) cur.files.push(...f[1].trim().split(/\s+/));
    const c = line.match(/^  code: (.+)$/);
    if (c) cur.code.push(...c[1].trim().split(/\s+/).map((x) => x.replace(/\/$/, "")));
  }
  return areas;
}

function inPath(file, p) { return file === p || file.startsWith(p + "/"); }

export function readIgnore(text) {
  const out = [];
  const errors = [];
  (text || "").split("\n").forEach((line, i) => {
    if (!line.trim() || line.startsWith("#")) return;
    const m = line.match(/^(\S+)\s+\|\s+(\S.*)$/);
    if (!m) { errors.push("coverage-ignore.txt:" + (i + 1) + ": expected '<path> | <one-line reason>'"); return; }
    out.push({ path: m[1], reason: m[2].trim() });
  });
  return { entries: out, errors };
}

// Persisted stores: JSON documents passed to writeJson, plus SQLite tables written outside db.js mirrors.
export function storeWrites(texts) {
  const stores = new Map();
  const add = (name, file) => { if (!stores.has(name)) stores.set(name, new Set()); stores.get(name).add(file); };
  for (const [file, src] of texts) {
    if (!/^(server|worker)\//.test(file) || file.includes("/smoke/")) continue;
    const consts = new Map();
    for (const m of src.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*["']([^"']+\.json)["']/g)) consts.set(m[1], m[2]);
    for (const m of src.matchAll(/\bwriteJson\(\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$]*))/g)) {
      if (file.endsWith("data-dir.js")) continue;
      const name = m[1] || m[2] || consts.get(m[3]);
      if (name) add(name, file);
    }
    if (file === "server/store/db.js") continue;
    for (const m of src.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/g)) {
      if (m[1] === "meta") continue;
      add("table:" + m[1], file);
    }
  }
  return stores;
}

// Text of object actions that a flow names in its steps, so a flow uses the routes of those actions.
function stepActionText(model, routePath) {
  const used = new Set();
  for (const [, fl] of model.flows) for (const st of words(fl.f.steps)) if (!st.startsWith("flow:")) used.add(st);
  const out = [];
  for (const [id, o] of model.objects) for (const a of o.f.action || []) {
    const name = a.split("|")[0].trim();
    if (used.has(id + "." + name)) out.push(a);
  }
  return out.join("\n");
}

export function measureCoverage({ model, parts, routes, stores, indexText, ignoreText, repoFiles }) {
  const areas = indexAreas(indexText);
  const ignore = readIgnore(ignoreText);
  const problems = [...ignore.errors];
  const ignored = new Map();
  for (const e of ignore.entries) {
    if (!repoFiles.has(e.path) && ![...repoFiles].some((f) => inPath(f, e.path))) problems.push("coverage-ignore.txt lists missing path " + e.path);
    ignored.set(e.path, e.reason);
  }
  const isIgnored = (f) => [...ignored.keys()].some((p) => inPath(f, p));

  const linked = new Map();
  const mark = (f, why) => { if (!linked.has(f)) linked.set(f, new Set()); linked.get(f).add(why); };
  for (const a of areas) for (const f of parts) if (a.code.some((p) => inPath(f, p))) mark(f, "area " + a.name);
  const fileRefs = [];
  for (const [id, o] of model.objects) {
    for (const v of words(o.f.via)) fileRefs.push([v, "object " + id]);
    for (const a of o.f.action || []) for (const w of a.split(/\s+/)) if (w.includes("/")) fileRefs.push([w, "object " + id]);
  }
  for (const [id, r] of model.rules) for (const w of words(r.f.where)) fileRefs.push([w, "rule " + id]);
  for (const [id, fl] of model.flows) {
    for (const v of words(fl.f.via)) fileRefs.push([v, "flow " + id]);
    for (const c of fl.f.check || []) for (const w of c.split(/\s+/)) if (/\.(m?js|jsx|css)$/.test(w)) fileRefs.push([w, "flow " + id]);
    for (const v of fl.f.variant || []) for (const w of v.split(/\s+/)) if (/\.(m?js|jsx)$/.test(w)) fileRefs.push([w, "flow " + id]);
  }
  for (const [ref, why] of fileRefs) {
    const clean = ref.replace(/\/$/, "");
    for (const f of parts) if (inPath(f, clean) || (clean.includes("*") && glob(clean).test(f))) mark(f, why);
  }

  const files = { total: parts.length, covered: [], uncovered: [], ignored: [] };
  for (const f of parts) {
    if (linked.has(f)) files.covered.push(f);
    else if (isIgnored(f)) files.ignored.push(f);
    else files.uncovered.push(f);
  }

  const flowText = [...model.flows].map(([, fl]) => Object.values(fl.f).flat().join("\n")).join("\n");
  const routeList = [...routes];
  const rt = { total: routeList.length, covered: [], uncovered: [] };
  for (const r of routeList) {
    const p = r.split(" ")[1];
    const re = new RegExp(escapeRe(p) + "(?![\\w/:-])");
    if (re.test(flowText) || re.test(stepActionText(model, p))) rt.covered.push(r); else rt.uncovered.push(r);
  }

  const effectText = [...model.flows].map(([, fl]) => [...(fl.f.effects || []), ...(fl.f.variant || [])].join("\n")).join("\n");
  const st = { total: stores.size, covered: [], uncovered: [] };
  for (const name of stores.keys()) {
    const short = name.replace(/^table:/, "");
    if (effectText.includes(short)) st.covered.push(name); else st.uncovered.push(name);
  }
  return { problems, files, routes: rt, stores: st };
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function glob(g) {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") { if (g[i + 1] === "*") { re += ".*"; i++; } else re += "[^/]*"; }
    else re += escapeRe(c);
  }
  return new RegExp("^" + re + "$");
}

export function ratchet(cov, baseline) {
  const problems = [];
  if (!baseline) return ["coverage baseline missing"];
  for (const kind of ["files", "routes", "stores"]) {
    const base = new Set(baseline[kind] || []);
    for (const item of cov[kind].uncovered) if (!base.has(item)) problems.push("coverage: " + kind.slice(0, -1) + " not mapped and not in the baseline: " + item);
  }
  return problems;
}

export function coverageLines(cov) {
  const pct = (n, d) => d ? Math.round((n / d) * 1000) / 10 : 100;
  const f = cov.files, r = cov.routes, s = cov.stores;
  const lines = [
    "coverage files: " + f.covered.length + "/" + f.total + " linked (" + pct(f.covered.length, f.total) + "%), ignored " + f.ignored.length + ", uncovered " + f.uncovered.length,
    "coverage routes: " + r.covered.length + "/" + r.total + " used by a flow (" + pct(r.covered.length, r.total) + "%), uncovered " + r.uncovered.length,
    "coverage stores: " + s.covered.length + "/" + s.total + " named in flow effects (" + pct(s.covered.length, s.total) + "%), uncovered " + s.uncovered.length,
  ];
  return lines;
}
