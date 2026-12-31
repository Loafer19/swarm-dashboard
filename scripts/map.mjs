#!/usr/bin/env node
// Project map CLI: build | show | impact | check. See project-map/FORMAT.md.
// Generated structure is built in memory; hand-written
// purposes, rules and flows live in project-map/<area>.map and are never rewritten.
// Uses rolldown/parseAst (rolldown, a dependency of vite) to parse JS/JSX.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { measureCoverage, ratchet, coverageLines, storeWrites } from "./map-coverage.mjs";
import { clientCalls, matchRoute, exportedConstants, queryParamEvidence, parseJs, walk, parameterLiterals } from "./map-links.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAP_DIR = "project-map";
const CODE = "<generated>";
const NOTES = MAP_DIR;
const INDEX = MAP_DIR + "/index.map";
// Hand-written area files: every project-map/*.map except the index.
function noteFiles() {
  const d = path.join(ROOT, MAP_DIR);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => f.endsWith(".map") && f !== "index.map").sort().map((f) => MAP_DIR + "/" + f);
}
function readNotes() {
  return noteFiles().map((f) => [f, read(f)]);
}
const SOURCE_ROOTS = ["bin/", "server/", "web/src/", "web/vite.config.js", "worker/", "scripts/", "e2e/", "playwright.config.js"];
const SOURCE_EXT = /\.(js|jsx|mjs|cjs|css)$/;

const git = (args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const posix = (p) => p.split(path.sep).join("/");
const dirOf = (f) => path.posix.dirname(f);
const baseOf = (f) => path.posix.basename(f).replace(SOURCE_EXT, "");
const uniq = (a) => [...new Set(a)];
const sorted = (a) => [...a].sort();

function repoFiles() {
  return git(["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean)
    .filter((f) => exists(f)).map(posix);
}
const isSource = (f) => SOURCE_EXT.test(f) && SOURCE_ROOTS.some((r) => f === r || f.startsWith(r));

// ---------- generated structure ----------
function resolveImport(from, spec, set) {
  if (!spec.startsWith(".")) return null;
  const p = path.posix.normalize(path.posix.join(dirOf(from), spec.split("?")[0]));
  for (const c of [p, p + ".js", p + ".jsx", p + ".mjs", p + ".css", p + "/index.js", p + "/index.jsx"]) if (set.has(c)) return c;
  return null;
}

const normSegs = (p) => p.split("?")[0].replace(/\/+$/, "").split("/").filter(Boolean)
  .map((s) => (s.startsWith(":") || s.includes("${") || s.includes("<") || (s.length > 3 && /^[A-Z_]+$/.test(s)) ? "*" : s));

function routeMatches(route, client) {
  const r = normSegs(route), c = normSegs(client);
  if (!r.length || !c.length) return false;
  const n = Math.min(r.length, c.length);
  for (let i = 0; i < n; i++) if (r[i] !== "*" && c[i] !== "*" && r[i] !== c[i]) return false;
  // A client literal ending in "/" (e.g. "/api/missions/") is a prefix built for an id.
  if (c.length < r.length) return /\/$/.test(client.split("?")[0]) || c.includes("*");
  return true;
}

function generate() {
  const all = repoFiles();
  const files = sorted(all.filter(isSource));
  const set = new Set(files);
  const parts = new Map(files.map((f) => [f, { imp: new Set(), use: new Set(), routes: [], calls: new Set() }]));
  const unresolved = [];
  lastUnresolved = unresolved;
  const unresolvedClients = [];
  lastUnresolvedClients = unresolvedClients;
  const texts = new Map(files.map((f) => [f, read(f)]));

  for (const f of files) {
    const t = texts.get(f);
    const specs = [];
    if (/\.(jsx?|mjs|cjs)$/.test(f)) {
      // Syntax tree, so imports that span lines are not missed.
      try {
        walk(parseJs(t, f), (n) => {
          if ((n.type === "ImportDeclaration" || n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") && n.source && typeof n.source.value === "string") specs.push(n.source.value);
          if (n.type === "ImportExpression" && n.source && n.source.type === "Literal" && typeof n.source.value === "string") specs.push(n.source.value);
        });
      } catch (e) {
        unresolved.push(f + " -> parse error: " + String(e.message).split("\n")[0]);
      }
    }
    if (f.endsWith(".css")) for (const m of t.matchAll(/@import\s+["']([^"']+)["']/g)) specs.push(m[1]);
    for (const s of specs) {
      const r = resolveImport(f, s, set);
      if (!r && s.startsWith(".")) unresolved.push(f + " -> " + s);
      if (r && r !== f) { parts.get(f).imp.add(r); parts.get(r).use.add(f); }
    }
  }

  const routes = [];
  for (const f of files.filter((f) => f.startsWith("server/"))) {
    for (const m of texts.get(f).matchAll(/app\.(get|post|put|patch|delete|all)\(\s*["'`]([^"'`]+)["'`]/g)) {
      routes.push({ method: m[1].toUpperCase(), path: m[2], file: f });
      parts.get(f).routes.push(m[1].toUpperCase() + " " + m[2]);
    }
  }
  const links = new Map();
  const link = (kind, name, role, file) => {
    const key = kind + " " + name;
    if (!links.has(key)) links.set(key, { kind, name, ends: new Map() });
    const ends = links.get(key).ends;
    if (!ends.has(role)) ends.set(role, new Set());
    ends.get(role).add(file);
  };
  const clientFiles = files.filter((f) => (f.startsWith("web/src/") || f.startsWith("worker/")) && /\.(jsx?|mjs)$/.test(f));
  const sharedFns = new Map(), sharedConsts = new Map(), parsed = [];
  for (const f of clientFiles) {
    const r = clientCalls(texts.get(f), f);
    for (const [k, v] of r.fns) sharedFns.set(k, v);
    for (const [k, v] of exportedConstants(texts.get(f), f)) sharedConsts.set(k, v);
  }
  const results = clientFiles.map((f) => [f, clientCalls(texts.get(f), f, sharedFns, sharedConsts)]);
  const asts = results.map(([, r]) => r.ast);
  for (const [f, r] of results) {
    for (const u of r.unresolved) {
      // "/api/logs" + params: a parameter that every caller fills with "" or "?..." is a query string.
      const m = u.text.match(/^(\/api\/[^?]*)\{\}$/);
      if (m && u.reason.startsWith("dynamic text inside a path segment")) {
        const pm = texts.get(f).split("\n")[u.line - 1].match(/\+\s*([A-Za-z_$][\w$]*)\s*\)/);
        if (pm && queryParamEvidence(r.ast, texts.get(f), pm[1], asts)) { r.calls.push({ file: f, line: u.line, method: "GET", pattern: m[1] }); continue; }
      }
      unresolvedClients.push(f + ":" + u.line + " " + u.reason + ": " + u.text.split(DYN).join("*").split(UNK).join("{?}"));
    }
    for (const c of r.calls) {
      const m = matchRoute(routes, c.method, c.pattern);
      if (m.none) {
        const other = routes.some((x) => matchRoute([x], x.method, c.pattern).route);
        unresolvedClients.push(f + ":" + c.line + " " + (other ? "no " + c.method + " route for " : "no route for ") + c.method + " " + c.pattern);
        continue;
      }
      if (m.ambiguous) {
        // A trailing action segment that is a function parameter: link each route named by a literal every caller passes.
        const expanded = expandActionSegment(f, r.ast, c, routes, texts);
        if (expanded) {
          for (const route of expanded) {
            const nm = route.method + " " + route.path;
            parts.get(f).calls.add(nm);
            for (const rr of routes.filter((x) => x.path === route.path && x.method === route.method)) link("http", nm, "server", rr.file);
            link("http", nm, "client", f);
          }
          continue;
        }
        unresolvedClients.push(f + ":" + c.line + " " + c.method + " " + c.pattern + " matches several routes: " + m.ambiguous.join(", ")); continue;
      }
      const name = m.route.method + " " + m.route.path;
      parts.get(f).calls.add(name);
      for (const rr of routes.filter((x) => x.path === m.route.path && (x.method === m.route.method))) link("http", name, "server", rr.file);
      link("http", name, "client", f);
    }
  }
  for (const f of files) {
    if (f.startsWith("scripts/") || f.startsWith("e2e/") || f.includes("/smoke/")) continue;
    const t = texts.get(f);
    if (/["'`]\/ws\/worker/.test(t)) link("ws", "/ws/worker", f.startsWith("worker/") ? "client" : "server", f);
    if (/["'`]\/ws["'`]|\/ws["'`]|["'`]\/ws\?/.test(t)) link("ws", "/ws", f.startsWith("web/") ? "client" : "server", f);
  }
  const tables = new Map();
  for (const f of files.filter((f) => f.startsWith("server/"))) {
    for (const m of texts.get(f).matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+([a-z_]+)/g)) tables.set(m[1], f);
  }
  for (const [tb, def] of tables) {
    link("table", tb, "schema", def);
    const re = new RegExp("\\b(?:FROM|INTO|UPDATE|JOIN)\\s+" + tb + "\\b", "i");
    for (const f of files.filter((f) => f.startsWith("server/") && f !== def)) if (re.test(texts.get(f))) link("table", tb, "store", f);
  }
  for (const f of files.filter((f) => f.startsWith("server/"))) {
    for (const m of texts.get(f).matchAll(/(?:readJson|writeJson)\(\s*["']([^"']+\.json)["']/g)) link("json", m[1], "store", f);
  }

  const out = [];
  out.push("# generated by: node scripts/map.mjs build -- do not edit; hand-written text goes in project-map/<area>.map");
  const folders = new Map();
  for (const f of files) { const d = dirOf(f); if (!folders.has(d)) folders.set(d, []); folders.get(d).push(f); }
  const folderLinks = new Map();
  const addFL = (a, b) => { if (a === b) return; if (!folderLinks.has(a)) folderLinks.set(a, new Set()); folderLinks.get(a).add(b); };
  for (const f of files) for (const i of parts.get(f).imp) addFL(dirOf(f), dirOf(i));
  // Static serving of the built web app couples the server to the web folder.
  if (/path\.join\(__dirname, "\.\.", "web", "dist"\)/.test(texts.get("server/app.js") || "")) addFL("server", "web");
  for (const d of sorted(folders.keys())) {
    out.push("folder " + d + " (" + folders.get(d).length + ")");
    const to = sorted(folderLinks.get(d) || []);
    if (to.length) out.push("  > " + to.join(" "));
  }
  for (const f of files) {
    const p = parts.get(f);
    out.push("part " + f);
    if (p.imp.size) out.push("  > " + sorted(p.imp).join(" "));
    if (p.use.size) out.push("  < " + sorted(p.use).join(" "));
    if (p.routes.length) out.push("  routes: " + uniq(p.routes).join(", "));
    if (p.calls.size) out.push("  calls: " + sorted(p.calls).join(" "));
  }
  const order = { http: 0, ws: 1, table: 2, json: 3 };
  const roleOrder = ["server", "schema", "store", "client"];
  for (const l of [...links.values()].sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name))) {
    out.push("link " + l.kind + " " + l.name);
    for (const r of roleOrder.filter((r) => l.ends.has(r))) out.push("  " + r + ": " + sorted(l.ends.get(r)).join(" "));
  }
  return out.join("\n") + "\n";
}


function expandActionSegment(f, ast, c, routes, texts) {
  const segs = c.pattern.split("/");
  if (segs[segs.length - 1] !== "*") return null;
  const src = texts.get(f);
  const line = src.split("\n")[c.line - 1] || "";
  const pm = line.match(/\+\s*"\/"\s*\+\s*([A-Za-z_$][\w$]*)\s*[,)]/) || line.match(/\/\$\{([A-Za-z_$][\w$]*)\}/);
  if (!pm) return null;
  const vals = parameterLiterals(ast, src, c.line, pm[1]);
  if (!vals || !vals.length) return null;
  const out = [];
  for (const v of vals) {
    if (!/^[a-z][a-z0-9-]*$/.test(v)) return null;
    const pattern = segs.slice(0, -1).concat(v).join("/");
    const m = matchRoute(routes, c.method, pattern);
    if (!m.route || m.ambiguous || m.none) return null;
    if (!out.includes(m.route)) out.push(m.route);
  }
  return out;
}
function unresolvedImports() {
  generate();
  return uniq(lastUnresolved);
}
let lastUnresolved = [];
let lastUnresolvedClients = [];
const DYN = "\u0000", UNK = "\u0001";
export function unresolvedClientCalls() { generate(); return uniq(lastUnresolvedClients); }

// ---------- parser: one grammar for both files ----------
function parse(text, origin) {
  const blocks = [];
  const errors = [];
  let cur = null;
  text.split("\n").forEach((line, idx) => {
    const ln = idx + 1;
    if (!line.trim() || line.startsWith("#")) return;
    let m;
    if ((m = line.match(/^(folder|part|rule|flow|link|object|area) (.+?)(?: \((\d+)\))?$/))) {
      cur = { kind: m[1], name: m[2], count: m[3] ? Number(m[3]) : null, f: {}, edges: { ">": [], "<": [] }, line: ln, origin };
      blocks.push(cur);
      return;
    }
    if (!cur) { errors.push(origin + ":" + ln + ": line outside a block: " + line.trim()); return; }
    if ((m = line.match(/^ {2}([<>]) (.+)$/))) { cur.edges[m[1]].push(...m[2].split(/\s+/)); return; }
    if ((m = line.match(/^ {2}(server|client|schema|store): (.+)$/)) && cur.kind === "link") {
      (cur.f[m[1]] ||= []).push(...m[2].split(/\s+/));
      return;
    }
    if ((m = line.match(/^ {2}([a-z][a-z-]*):(?: (.*))?$/))) { (cur.f[m[1]] ||= []).push((m[2] || "").trim()); return; }
    errors.push(origin + ":" + ln + ": bad line: " + line.trim());
  });
  return { blocks, errors };
}

function loadMap(codeText, notes) {
  const a = parse(codeText ?? "", CODE);
  const parts = typeof notes === "string" ? [[NOTES, notes]] : (notes || []);
  const parsedNotes = parts.map(([origin, text]) => parse(text ?? "", origin));
  const b = { blocks: parsedNotes.flatMap((x) => x.blocks), errors: parsedNotes.flatMap((x) => x.errors) };
  const model = { folders: new Map(), parts: new Map(), rules: new Map(), flows: new Map(), objects: new Map(), links: [], errors: [...a.errors, ...b.errors], purposes: new Map(), areas: new Map() };
  for (const blk of [...a.blocks, ...b.blocks]) {
    if (blk.kind === "area") { model.errors.push(blk.origin + ":" + blk.line + ": area blocks belong in " + INDEX); continue; }
    if (blk.kind === "folder") model.folders.set(blk.name, blk);
    else if (blk.kind === "link") model.links.push(blk);
    else if (blk.kind === "part") {
      if (blk.origin !== CODE) {
        if (blk.f.does) model.purposes.set(blk.name, blk.f.does[0]);
        for (const k of Object.keys(blk.f)) if (k !== "does") model.errors.push(blk.origin + ":" + blk.line + ": part blocks in area files may only carry 'does:'");
        if (blk.edges[">"].length || blk.edges["<"].length) model.errors.push(blk.origin + ":" + blk.line + ": edges are generated from code");
      } else model.parts.set(blk.name, blk);
    } else if (blk.kind === "object") {
      if (blk.origin === CODE) model.errors.push(CODE + ":" + blk.line + ": object blocks belong in area files");
      if (model.objects.has(blk.name)) model.errors.push(blk.origin + ":" + blk.line + ": duplicate object " + blk.name);
      model.objects.set(blk.name, blk);
    } else if (blk.kind === "rule" || blk.kind === "flow") {
      const bag = blk.kind === "rule" ? model.rules : model.flows;
      if (blk.origin === CODE) model.errors.push(CODE + ":" + blk.line + ": " + blk.kind + " blocks belong in area files");
      if (bag.has(blk.name)) model.errors.push(blk.origin + ":" + blk.line + ": duplicate " + blk.kind + " " + blk.name);
      bag.set(blk.name, blk);
    }
  }
  return model;
}

function globRe(g) {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") { re += ".*"; i++; if (g[i + 1] === "/") i++; }
      else re += "[^/]*";
    } else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
}
const words = (arr) => (arr || []).flatMap((w) => w.split(/\s+/)).filter(Boolean);
const ruleWheres = (r) => words(r.f.where);
function ruleApplies(r, file, model) {
  return ruleWheres(r).some((w) => {
    if (isObjectRef(model, w)) return objectFiles(model, w).includes(file);
    if (w.startsWith("flow:")) {
      const fl = model.flows.get(w.slice(5));
      return fl ? words(fl.f.via).includes(file) : false;
    }
    if (model.parts.has(w)) return w === file;
    if (!w.includes("*")) return file.startsWith(w.replace(/\/$/, "") + "/") && ([...model.folders.keys()].some((d) => d === w || d.startsWith(w + "/")));
    return globRe(w).test(file);
  });
}

// ---------- objects ----------
// action: <name> | <input> -> <result>[ | <state change>] | <impl ...>
function objectActions(o) {
  return (o.f.action || []).map((line) => {
    const bits = line.split("|").map((x) => x.trim());
    const io = bits[1] || "";
    const arrow = io.indexOf("->");
    return {
      name: bits[0],
      input: arrow >= 0 ? io.slice(0, arrow).trim() : io,
      result: arrow >= 0 ? io.slice(arrow + 2).trim() : "",
      state: bits.length > 3 ? bits[2] : "",
      impl: (bits.length > 3 ? bits[3] : bits[2] || "").split(/\s+/).filter(Boolean),
      raw: line,
    };
  });
}
const objectRels = (o) => (o.f.rel || []).map((line) => { const [verb, target] = line.split(/\s+/); return { verb, target }; });
function isObjectRef(model, w) {
  const [obj, act] = w.split(".");
  if (!model.objects.has(obj)) return false;
  if (act === undefined) return true;
  return objectActions(model.objects.get(obj)).some((a) => a.name === act);
}
// Files implementing an object (all actions) or one action, plus routes resolved to their files.
function objectFiles(model, w) {
  const [obj, act] = w.split(".");
  const o = model.objects.get(obj);
  if (!o) return [];
  const acts = objectActions(o).filter((a) => act === undefined || a.name === act);
  const out = new Set(words(o.f.via));
  for (const a of acts) for (const i of a.impl) {
    if (model.parts.has(i)) out.add(i);
    else if (i.startsWith("/")) for (const p of model.parts.values()) if ((p.f.routes || []).some((r) => r.split(", ").some((x) => x.split(" ")[1] === i))) out.add(p.name);
  }
  return [...out];
}
function flowsOfObject(model, obj) {
  return [...model.flows].filter(([, fl]) => words(fl.f.steps).some((st) => !st.startsWith("flow:") && st.split(/[.:]/)[0] === obj) || words(fl.f.via).some((v) => objectFiles(model, obj).includes(v))).map(([id]) => id);
}
function rulesOfObject(model, obj) {
  const files = objectFiles(model, obj);
  return [...model.rules].filter(([, r]) => ruleWheres(r).some((w) => w === obj || w.startsWith(obj + ".")) || files.some((f) => ruleApplies(r, f, model))).map(([id]) => id);
}

function linkedParts(model, file) {
  const out = new Set();
  for (const l of model.links) {
    const ends = ["server", "client", "schema", "store"].flatMap((k) => l.f[k] || []);
    if (ends.includes(file)) for (const e of ends) if (e !== file) out.add(e);
  }
  return out;
}

// ---------- checks referenced by flows ----------
function parseCheck(c) {
  const m = c.match(/^(.*?)\s+#\s+"(.+)"\s*$/);
  return m ? { cmd: m[1].trim(), title: m[2] } : { cmd: c.trim(), title: null };
}
function checkProblem(c) {
  if (c.startsWith("unchecked")) return null;
  const { cmd, title } = parseCheck(c);
  const files = cmd.split(/\s+/).filter((w) => /\.(m?js|cjs|jsx)$/.test(w) && !w.startsWith("-"));
  if (!files.length) return "check names no test file: " + c;
  for (const f of files) if (!exists(f)) return "check test file missing: " + f;
  if (title && !files.some((f) => read(f).includes(title))) return 'check test title not found: "' + title + '"';
  return null;
}
const isUnchecked = (fl) => !(fl.f.check || []).length || (fl.f.check || []).every((c) => c.startsWith("unchecked"));

// ---------- show ----------
// ---------- flow depth: steps, state changes, variants, effects ----------
// steps: object.action | flow:<child> | object:from->to
function stepKind(model, st) {
  if (st.startsWith("flow:")) return model.flows.has(st.slice(5)) ? "flow" : "missing-flow";
  const m = st.match(/^([a-z][a-z0-9-]*):([a-z_]+)->([a-z_]+)$/);
  if (m) {
    const o = model.objects.get(m[1]);
    if (!o) return "missing-object";
    const states = new Set(words(o.f.states));
    return states.has(m[2]) && states.has(m[3]) ? "state" : "missing-state";
  }
  return st.includes(".") && isObjectRef(model, st) ? "action" : "unknown";
}
// variant: <name> | <condition> -> <result> | [effects: ...] | <check command | unchecked ...>
function flowVariants(fl) {
  return (fl.f.variant || []).map((line) => {
    const bits = line.split("|").map((x) => x.trim());
    const io = bits[1] || "";
    const arrow = io.indexOf("->");
    const eff = bits.find((b) => b.startsWith("effects:"));
    return { name: bits[0], when: arrow >= 0 ? io.slice(0, arrow).trim() : io, result: arrow >= 0 ? io.slice(arrow + 2).trim() : "",
      effects: eff ? eff.slice(8).trim() : "", check: bits.length > 2 ? bits[bits.length - 1] : "", raw: line };
  });
}
const flowEffects = (fl) => [...(fl.f.effects || []), ...flowVariants(fl).filter((v) => v.effects).map((v) => v.name + ": " + v.effects)];
const flowRefs = (text) => [...String(text).matchAll(/flow:([a-z0-9-]+)/g)].map((m) => m[1]);
function relatedFlows(model, id) {
  const out = [];
  const fl = model.flows.get(id);
  for (const st of words(fl.f.steps)) if (st.startsWith("flow:")) out.push("child " + st.slice(5));
  for (const e of flowEffects(fl)) for (const t of flowRefs(e)) out.push("affects " + t);
  for (const [oid, o] of model.flows) {
    if (oid === id) continue;
    if (words(o.f.steps).includes("flow:" + id)) out.push("child-of " + oid);
    if (flowEffects(o).some((e) => flowRefs(e).includes(id))) out.push("affected-by " + oid);
  }
  return uniq(out);
}
const variantUnchecked = (v) => !v.check || v.check.startsWith("unchecked");

function shortNames(model) {
  const counts = new Map();
  for (const f of model.parts.keys()) counts.set(baseOf(f), (counts.get(baseOf(f)) || 0) + 1);
  return (f) => (counts.get(baseOf(f)) === 1 ? baseOf(f) : dirOf(f).split("/").pop() + "/" + baseOf(f));
}

function rulesFor(model, files) {
  return [...model.rules].filter(([, r]) => files.some((f) => ruleApplies(r, f, model))).map(([id]) => id);
}
function flowsVia(model, files) {
  return [...model.flows].filter(([, fl]) => words(fl.f.via).some((v) => files.includes(v) || files.some((f) => f.startsWith(v.replace(/\/$/, "") + "/")))).map(([id]) => id);
}

function showLevel0(model) {
  const out = [];
  if (model.objects.size) {
    out.push("# objects: id: relations | actions (meaning: show <id>)");
    for (const [id, o] of model.objects) {
      if ((o.f.in || []).length) continue;
      out.push(objectLine(model, id, o));
      for (const [cid, c] of model.objects) if ((c.f.in || [])[0] === id) out.push("  " + objectLine(model, cid, c));
    }
  }
  out.push("# code folders > folders they import");
  for (const [d, b] of model.folders) out.push(d + " (" + b.count + ")" + (b.edges[">"].length ? " > " + b.edges[">"].join(" ") : ""));
  out.push("# rules: " + [...model.rules.keys()].join(" "));
  out.push("# flows: " + [...model.flows].map(([id, f]) => id + (isUnchecked(f) ? "(unchecked)" : "")).join(" "));
  return out.join("\n");
}

function objectLine(model, id, o) {
  const rels = objectRels(o).map((r) => r.verb + " " + r.target).join(", ");
  const acts = objectActions(o).map((a) => a.name).join(" ");
  return id + (rels ? ": " + rels : "") + (acts ? " | " + acts : "");
}

function showObject(model, id) {
  const o = model.objects.get(id);
  const out = ["object " + id];
  for (const k of ["does", "in", "states", "via"]) for (const v of o.f[k] || []) out.push("  " + k + ": " + v);
  for (const a of objectActions(o)) out.push("  action " + a.name + ": " + a.input + " -> " + a.result + (a.state ? " | " + a.state : "") + (a.impl.length ? " | " + a.impl.join(" ") : ""));
  for (const r of objectRels(o)) out.push("  rel: " + r.verb + " " + r.target);
  for (const [cid, c] of model.objects) if ((c.f.in || [])[0] === id) out.push("  child " + cid + ": " + (c.f.does || [""])[0]);
  const rules = rulesOfObject(model, id);
  for (const rid of rules) out.push("  rule " + rid + ": " + (model.rules.get(rid).f.rule || []).join(" "));
  for (const fid of flowsOfObject(model, id)) { const fl = model.flows.get(fid); out.push("  flow " + fid + ": " + (fl.f.then || []).join("; ") + (isUnchecked(fl) ? " [unchecked]" : "")); }
  return out.join("\n");
}

// Barrel files (index.js) re-export; a user of the barrel counts only if it imports a name this file exports.
function exportedNames(f) {
  if (!exists(f)) return new Set();
  const t = read(f);
  const names = new Set();
  for (const m of t.matchAll(/export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of t.matchAll(/export\s*\{([^}]*)\}/g)) for (const part of m[1].split(",")) { const n = part.trim().split(/\s+as\s+/).pop(); if (n) names.add(n); }
  return names;
}
function barrelUses(barrel, target) {
  if (!exists(barrel)) return false;
  const t = read(barrel);
  const names = exportedNames(target);
  for (const m of t.matchAll(/export\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    const r = resolveImport(barrel, m[2], new Set([target]));
    if (r !== target) continue;
    for (const part of m[1].split(",")) { const n = part.trim().split(/\s+as\s+/)[0]; if (names.has(n)) return true; }
  }
  return t.includes("export * from") && t.includes(baseOf(target));
}
function importedNames(user, barrel) {
  if (!exists(user)) return null;
  const t = read(user);
  const names = new Set();
  let all = false;
  for (const m of t.matchAll(/import\s+([^;'"]+?)\s+from\s*["']([^"']+)["']/g)) {
    const r = resolveImport(user, m[2], new Set([barrel]));
    if (r !== barrel) continue;
    const clause = m[1].trim();
    const braces = clause.match(/\{([^}]*)\}/);
    if (!braces || /^\*\s+as/.test(clause)) all = true;
    if (braces) for (const part of braces[1].split(",")) { const n = part.trim().split(/\s+as\s+/)[0]; if (n) names.add(n); }
  }
  return all ? null : names;
}
function usersOf(model, stored, f) {
  const get = (x) => model.parts.get(x) || stored.parts.get(x);
  const out = new Set();
  for (const u of get(f)?.edges["<"] || []) {
    if (!/^index\.jsx?$/.test(path.posix.basename(u)) || !barrelUses(u, f)) { out.add(u); continue; }
    out.add(u);
    const reexported = new Set([...exportedNames(f)]);
    for (const uu of get(u)?.edges["<"] || []) {
      const names = importedNames(uu, u);
      if (names === null || [...names].some((n) => reexported.has(n))) out.add(uu);
    }
  }
  return [...out];
}

function showFolder(model, d) {
  const short = shortNames(model);
  const files = [...model.parts.keys()].filter((f) => dirOf(f) === d);
  const out = ["# map level 1: " + d + " (" + files.length + " files). Next: node scripts/map.mjs show <file>"];
  for (const f of files) {
    const p = model.parts.get(f);
    let line = path.posix.basename(f);
    if (p.edges[">"].length) line += " > " + p.edges[">"].map(short).join(" ");
    if (p.edges["<"].length) line += " < " + p.edges["<"].map(short).join(" ");
    if (model.purposes.has(f)) line += " -- " + model.purposes.get(f);
    out.push(line);
  }
  const r = rulesFor(model, files), fl = flowsVia(model, [...files, d]);
  if (r.length) out.push("rules: " + r.join(" "));
  if (fl.length) out.push("flows: " + fl.join(" "));
  return out.join("\n");
}

function showPart(model, f) {
  const p = model.parts.get(f);
  const short = shortNames(model);
  const out = ["part " + f];
  if (model.purposes.has(f)) out.push("  does: " + model.purposes.get(f));
  if (p.edges[">"].length) out.push("  > " + p.edges[">"].join(" "));
  if (p.edges["<"].length) out.push("  < " + p.edges["<"].join(" "));
  for (const k of ["routes", "calls"]) if (p.f[k]) out.push("  " + k + ": " + p.f[k].join(", "));
  for (const l of model.links) {
    const ends = ["server", "client", "schema", "store"].flatMap((k) => l.f[k] || []);
    if (ends.includes(f)) out.push("  link " + l.kind + " " + l.name + ": " + sorted(new Set(ends.filter((e) => e !== f))).map(short).join(" "));
  }
  const rules = [...model.rules].filter(([, r]) => ruleApplies(r, f, model));
  for (const [id, r] of rules) out.push("  rule " + id + ": " + (r.f.rule || []).join(" "));
  for (const [id, fl] of model.flows) if (words(fl.f.via).includes(f)) out.push("  flow " + id + ": " + (fl.f.then || []).join("; ") + (isUnchecked(fl) ? " [unchecked]" : ""));
  const objs = [...model.objects.keys()].filter((o) => objectFiles(model, o).includes(f));
  if (objs.length) out.push("  objects: " + objs.join(" "));
  const breaks = sorted(new Set([...usersOf(model, model, f), ...linkedParts(model, f)]));
  if (breaks.length) out.push("  breaks-with: " + breaks.join(" "));
  return out.join("\n");
}

function showRule(model, id) {
  const r = model.rules.get(id);
  const out = ["rule " + id];
  for (const k of ["rule", "where", "why", "check"]) for (const v of r.f[k] || []) out.push("  " + k + ": " + v);
  const files = [...model.parts.keys()].filter((f) => ruleApplies(r, f, model));
  out.push("  applies-to (" + files.length + "): " + files.join(" "));
  const fl = [...model.flows].filter(([, x]) => words(x.f.rules).includes(id)).map(([i]) => i);
  if (fl.length) out.push("  flows: " + fl.join(" "));
  return out.join("\n");
}

function showFlow(model, id) {
  const fl = model.flows.get(id);
  const out = ["flow " + id];
  for (const k of ["why", "given", "when", "then", "never"]) for (const v of fl.f[k] || []) out.push("  " + k + ": " + v);
  const steps = words(fl.f.steps);
  if (steps.length) {
    out.push("  steps:");
    steps.forEach((st, i) => out.push("    " + (i + 1) + ". " + st + (st.startsWith("flow:") ? "  (drill: node scripts/map.mjs show " + st.slice(5) + ")" : "")));
  }
  for (const k of ["via", "rules", "effects", "check"]) for (const v of fl.f[k] || []) out.push("  " + k + ": " + v);
  for (const v of flowVariants(fl)) out.push("  variant " + v.name + ": " + v.when + " -> " + v.result + (v.effects ? " | effects: " + v.effects : "") + " | " + (variantUnchecked(v) ? "UNCHECKED" + (v.check ? " " + v.check.replace(/^unchecked\s*/, "") : "") : v.check));
  const rel = relatedFlows(model, id);
  if (rel.length) out.push("  links: " + rel.join(", "));
  return out.join("\n");
}


// Areas from index.map: area files map to their area; code files map to areas whose code paths contain them.
function areaIndex() {
  const byFile = new Map(), code = [];
  if (!exists(INDEX)) return { byFile, code };
  for (const a of parse(read(INDEX), INDEX).blocks) {
    if (a.kind !== "area") continue;
    for (const f of words(a.f.file)) byFile.set(f, a.name);
    code.push({ area: a.name, paths: words(a.f.code).map((c) => c.replace(/\/$/, "")) });
  }
  return { byFile, code };
}
function areasOfCode(idx, file) {
  return idx.code.filter((c) => c.paths.some((p) => file === p || file.startsWith(p + "/"))).map((c) => c.area);
}
function exportJson(model) {
  const idx = areaIndex();
  const areaOfBlock = (b) => idx.byFile.get(b.origin) || null;
  const linkEnds = (l) => Object.fromEntries(["server", "client", "schema", "store"].filter((k) => l.f[k]).map((k) => [k, l.f[k]]));
  return JSON.stringify({
    format: "swarm-project-map/1",
    objects: [...model.objects].map(([id, o]) => ({ id, area: areaOfBlock(o), does: (o.f.does || [""])[0], in: (o.f.in || [])[0] || null, states: words(o.f.states), via: words(o.f.via),
      actions: objectActions(o).map(({ raw, ...a }) => ({ ...a, id: id + "." + a.name })), relations: objectRels(o), rules: rulesOfObject(model, id), flows: flowsOfObject(model, id) })),
    folders: [...model.folders].map(([d, b]) => ({ path: d, files: b.count, uses: b.edges[">"] })),
    parts: [...model.parts].map(([f, p]) => ({ path: f, areas: areasOfCode(idx, f), does: model.purposes.get(f) || null, imports: p.edges[">"], usedBy: p.edges["<"], routes: (p.f.routes || []).flatMap((r) => r.split(", ")), calls: words(p.f.calls),
      rules: [...model.rules].filter(([, r]) => ruleApplies(r, f, model)).map(([id]) => id) })),
    links: model.links.map((l) => ({ kind: l.kind, name: l.name, ...linkEnds(l) })),
    rules: [...model.rules].map(([id, r]) => ({ id, area: areaOfBlock(r), rule: (r.f.rule || []).join(" "), where: ruleWheres(r) })),
    flows: [...model.flows].map(([id, fl]) => ({ id, area: areaOfBlock(fl), given: fl.f.given || [], when: fl.f.when || [], then: fl.f.then || [], never: fl.f.never || [], steps: words(fl.f.steps), via: words(fl.f.via), rules: words(fl.f.rules), check: fl.f.check || [], unchecked: isUnchecked(fl),
      why: (fl.f.why || [])[0] || null, effects: fl.f.effects || [], links: relatedFlows(model, id),
      variants: flowVariants(fl).map((v) => ({ name: v.name, when: v.when, result: v.result, effects: v.effects, check: v.check, unchecked: variantUnchecked(v) })) })),
  }, null, 1);
}

function current() {
  return loadMap(generate(), readNotes());
}

function show(arg) {
  const model = current();
  if (!arg) return showLevel0(model);
  arg = arg.replace(/\/$/, "");
  if (model.objects.has(arg)) return showObject(model, arg);
  if (model.objects.has(arg.toLowerCase())) return showObject(model, arg.toLowerCase());
  if (model.folders.has(arg)) return showFolder(model, arg);
  if (model.parts.has(arg)) return showPart(model, arg);
  if (model.rules.has(arg)) return showRule(model, arg);
  if (model.flows.has(arg)) return showFlow(model, arg);
  const hits = [...model.parts.keys()].filter((f) => baseOf(f) === arg || path.posix.basename(f) === arg);
  if (hits.length === 1) return showPart(model, hits[0]);
  if (hits.length > 1) return "ambiguous: " + hits.join(" ");
  throw new Error("unknown folder, file, rule or flow: " + arg);
}

// ---------- impact ----------
function changedFiles(args) {
  if (args.length) return args.map(posix);
  let base = null;
  for (const ref of ["origin/main", "main"]) { try { base = git(["merge-base", "HEAD", ref]).trim(); break; } catch {} }
  const set = new Set();
  const add = (s) => s.split("\n").filter(Boolean).forEach((f) => set.add(f));
  if (base) add(git(["diff", "--name-only", base]));
  add(git(["diff", "--name-only"]));
  add(git(["diff", "--name-only", "--cached"]));
  add(git(["ls-files", "--others", "--exclude-standard"]));
  return sorted(set);
}


function importersOfMissing(target) {
  const out = [];
  for (const f of repoFiles().filter(isSource)) {
    const src = read(f);
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g)) {
      const p = path.posix.normalize(path.posix.join(dirOf(f), m[1].split("?")[0]));
      if ([p, p + ".js", p + ".jsx", p + ".mjs", p + ".css", p + "/index.js", p + "/index.jsx"].includes(target)) { out.push(f); break; }
    }
  }
  return out;
}

function impact(args) {
  const model = current();
  const files = changedFiles(args);
  const out = [];
  out.push("changed (" + files.length + "): " + (files.join(" ") || "none"));
  const parts = files.filter((f) => model.parts.has(f));
  const gone = files.filter((f) => !model.parts.has(f) && !exists(f));
  // Deleted parts are still in the stored map; include them from there.
  const stored = model;
  const affected = new Set(parts);
  const users = (f) => (model.parts.get(f) || stored.parts.get(f));
  for (const f of files) {
    const p = users(f);
    if (p) {
      affected.add(f);
      for (const u of usersOf(model, stored, f)) affected.add(u);
      for (const l of linkedParts(model, f)) affected.add(l);
    } else if (gone.includes(f)) {
      // The deleted file is absent from the current graph: find current files whose imports resolved to it.
      affected.add(f);
      for (const u of importersOfMissing(f)) affected.add(u);
    }
  }
  out.push("parts: " + (sorted([...affected].filter((f) => files.includes(f))).join(" ") || "none"));
  const dep = sorted([...affected].filter((f) => !files.includes(f)));
  out.push("affected (users + linked): " + (dep.join(" ") || "none"));
  if (gone.length) out.push("deleted: " + gone.join(" "));
  const objHits = [];
  for (const [oid, o] of model.objects) {
    const acts = objectActions(o).filter((a) => a.impl.some((i) => affected.has(i)) || objectFiles(model, oid + "." + a.name).some((f) => affected.has(f)));
    const whole = words(o.f.via).some((v) => affected.has(v));
    if (acts.length || whole) objHits.push(oid + (acts.length ? ": " + acts.map((a) => oid + "." + a.name).join(" ") : ""));
  }
  out.push("objects/actions: " + (objHits.join("; ") || "none"));
  const hitObjs = objHits.map((h) => h.split(":")[0]);
  const rules = [...model.rules].filter(([, r]) => [...affected].some((f) => ruleApplies(r, f, model)) || ruleWheres(r).some((w) => hitObjs.includes(w.split(".")[0]) && isObjectRef(model, w)));
  out.push("rules:");
  for (const [id, r] of rules) out.push("  " + id + ": " + (r.f.rule || []).join(" "));
  if (!rules.length) out.push("  none");
  const ruleIds = rules.map(([id]) => id);
  const flows = [...model.flows].filter(([, fl]) => {
    const checks = (fl.f.check || []).flatMap((c) => parseCheck(c).cmd.split(/\s+/));
    return words(fl.f.via).some((v) => affected.has(v) || files.includes(v)) || words(fl.f.rules).some((r) => ruleIds.includes(r)) || checks.some((c) => files.includes(c))
      || words(fl.f.steps).some((st) => hitObjs.includes(st.split(".")[0]));
  });
  const picked = new Map(flows);
  const queue = flows.map(([id]) => id);
  const via = new Map();
  while (queue.length) {
    const id = queue.shift();
    for (const rel of relatedFlows(model, id)) {
      const other = rel.split(" ")[1];
      if (picked.has(other) || !model.flows.has(other)) continue;
      picked.set(other, model.flows.get(other));
      via.set(other, rel.split(" ")[0] + " " + id);
      queue.push(other);
    }
  }
  out.push("flows to re-check:");
  const cmds = new Set();
  for (const [id, fl] of picked) {
    const cs = fl.f.check || [];
    out.push("  " + id + (via.has(id) ? " (" + via.get(id) + ")" : "") + ": " + (isUnchecked(fl) ? "UNCHECKED" : cs.join(" ; ")));
    if (!isUnchecked(fl)) cs.forEach((c) => cmds.add(parseCheck(c).cmd));
    for (const v of flowVariants(fl)) {
      out.push("    variant " + v.name + ": " + v.result + " | " + (variantUnchecked(v) ? "UNCHECKED" : v.check));
      if (!variantUnchecked(v)) cmds.add(parseCheck(v.check).cmd);
    }
    for (const e of flowEffects(fl)) out.push("    effects: " + e);
  }
  if (!flows.length) out.push("  none");
  if (cmds.size) { out.push("commands:"); for (const c of cmds) out.push("  " + c); }
  if (files.some((f) => f.startsWith(MAP_DIR + "/"))) out.push("map changed: run node scripts/map.mjs check");
  return out.join("\n");
}

// ---------- check ----------
function baseNotes() {
  const env = process.env.MAP_BASE;
  const refs = env ? [env] : ["origin/main", "main"];
  for (const ref of refs) {
    try {
      const mb = env ? git(["rev-parse", ref]).trim() : git(["merge-base", "HEAD", ref]).trim();
      let names = [];
      try { names = git(["ls-tree", "--name-only", mb + ":" + MAP_DIR]).split("\n").filter((f) => f.endsWith(".map") && f !== "index.map"); } catch { names = []; }
      const text = names.sort().map((f) => git(["show", mb + ":" + MAP_DIR + "/" + f])).join("\n");
      return { ref: mb.slice(0, 7), text };
    } catch {}
  }
  return null;
}

function weakening(oldText, newModel) {
  const old = loadMap("", oldText);
  const issues = [];
  for (const [id, fl] of old.flows) {
    const now = newModel.flows.get(id);
    if (!now) { issues.push("flow " + id + " deleted"); continue; }
    for (const k of ["given", "when"]) {
      if ((fl.f[k] || []).join("\n") !== (now.f[k] || []).join("\n")) issues.push("flow " + id + " " + k + " changed: " + (fl.f[k] || []).join(" "));
    }
    for (const v of now.f.then || []) if (!(fl.f.then || []).includes(v)) issues.push("flow " + id + " then added (any edit to an expected result needs owner approval): " + v);
    for (const k of ["then", "never"]) {
      for (const v of fl.f[k] || []) if (!(now.f[k] || []).includes(v)) issues.push("flow " + id + " " + k + " removed or changed: " + v);
    }
    for (const v of fl.f.check || []) if (!(now.f.check || []).includes(v)) issues.push("flow " + id + " check removed or changed: " + v);
    for (const v of fl.f.effects || []) if (!(now.f.effects || []).includes(v)) issues.push("flow " + id + " effect removed or changed: " + v);
    for (const v of now.f.never || []) if (!(fl.f.never || []).includes(v)) issues.push("flow " + id + " never added (any edit to a scenario needs owner approval): " + v);
    for (const v of now.f.effects || []) if (!(fl.f.effects || []).includes(v)) issues.push("flow " + id + " effect added (any edit to a scenario needs owner approval): " + v);
    for (const v of now.f.check || []) if (!(fl.f.check || []).includes(v)) issues.push("flow " + id + " check added (any edit to a scenario needs owner approval): " + v);
    const nv = new Map(flowVariants(now).map((v) => [v.name, v]));
    for (const v of flowVariants(now)) if (!flowVariants(fl).some((o) => o.name === v.name)) issues.push("flow " + id + " variant " + v.name + " added (any edit to a scenario needs owner approval)");
    for (const v of flowVariants(fl)) {
      const b = nv.get(v.name);
      if (!b) { issues.push("flow " + id + " variant " + v.name + " deleted"); continue; }
      if (b.result !== v.result) issues.push("flow " + id + " variant " + v.name + " result changed: " + v.result + " -> " + b.result);
      if (b.check !== v.check) issues.push("flow " + id + " variant " + v.name + " check removed or changed: " + v.check);
      if (b.effects !== v.effects) issues.push("flow " + id + " variant " + v.name + " effects removed or changed: " + v.effects);
      if (b.when !== v.when) issues.push("flow " + id + " variant " + v.name + " condition changed: " + v.when + " -> " + b.when);
    }
    for (const st of words(fl.f.steps)) if (!words(now.f.steps).includes(st)) issues.push("flow " + id + " step removed or changed: " + st);
    if (words(fl.f.steps).join(" ") !== words(now.f.steps).join(" ") && words(fl.f.steps).every((st) => words(now.f.steps).includes(st))) issues.push("flow " + id + " steps added or reordered: " + words(now.f.steps).join(" "));
  }
  for (const [id, r] of old.rules) {
    const now = newModel.rules.get(id);
    if (!now) { issues.push("rule " + id + " deleted"); continue; }
    for (const v of r.f.rule || []) if (!(now.f.rule || []).includes(v)) issues.push("rule " + id + " text changed: " + v);
    for (const v of now.f.rule || []) if (!(r.f.rule || []).includes(v)) issues.push("rule " + id + " text added (any edit to an existing rule needs owner approval): " + v);
    const nw = new Set(ruleWheres(now));
    for (const w of ruleWheres(r)) if (!nw.has(w)) issues.push("rule " + id + " scope narrowed or changed: " + w);
  }
  for (const [id, o] of old.objects) {
    const now = newModel.objects.get(id);
    if (!now) { issues.push("object " + id + " deleted"); continue; }
    const na = new Map(objectActions(now).map((a) => [a.name, a]));
    for (const a of objectActions(o)) {
      const b = na.get(a.name);
      if (!b) { issues.push("object " + id + "." + a.name + " deleted"); continue; }
      if (a.raw !== b.raw) issues.push("object " + id + "." + a.name + " action text changed: " + a.raw + " -> " + b.raw);
      else if (a.result !== b.result) issues.push("object " + id + "." + a.name + " result changed: " + a.result + " -> " + b.result);
      if (a.state !== b.state) issues.push("object " + id + "." + a.name + " state change changed: " + a.state + " -> " + b.state);
    }
  }
  return issues;
}

// index.map: area -> file -> code paths. Every area file must be listed once.
function checkIndex(model, problems) {
  if (!exists(INDEX)) { problems.push(INDEX + " missing"); return; }
  const idx = parse(read(INDEX), INDEX);
  problems.push(...idx.errors);
  const listed = new Map();
  const all = new Set(repoFiles());
  for (const a of idx.blocks) {
    if (a.kind !== "area") { problems.push(INDEX + ":" + a.line + ": only area blocks belong in the index"); continue; }
    for (const f of words(a.f.file)) {
      if (!exists(f)) problems.push(INDEX + ": area " + a.name + " points to missing file " + f);
      listed.set(f, (listed.get(f) || 0) + 1);
    }
    if (!words(a.f.file).length) problems.push(INDEX + ": area " + a.name + " has no 'file:'");
    for (const c of words(a.f.code)) if (!all.has(c) && !all.has(c.replace(/\/$/, "")) && ![...all].some((x) => x.startsWith(c.replace(/\/$/, "") + "/"))) problems.push(INDEX + ": area " + a.name + " code path not found: " + c);
  }
  for (const f of noteFiles()) {
    if (!listed.has(f)) problems.push(INDEX + ": " + f + " is not listed in the index");
    else if (listed.get(f) > 1) problems.push(INDEX + ": " + f + " is listed more than once");
  }
}


const COVERAGE_IGNORE = MAP_DIR + "/coverage-ignore.txt";
const COVERAGE_BASELINE = MAP_DIR + "/coverage-baseline.json";
function coverageReport(model) {
  const routes = new Set();
  for (const p of model.parts.values()) for (const r of p.f.routes || []) for (const x of r.split(", ")) routes.add(x);
  const texts = new Map(repoFiles().filter((f) => /^(server|worker)\//.test(f) && /\.m?js$/.test(f)).map((f) => [f, read(f)]));
  const cov = measureCoverage({
    model,
    parts: [...model.parts.keys()],
    routes,
    stores: storeWrites(texts),
    indexText: exists(INDEX) ? read(INDEX) : "",
    ignoreText: exists(COVERAGE_IGNORE) ? read(COVERAGE_IGNORE) : "",
    repoFiles: new Set(repoFiles()),
  });
  const baseline = exists(COVERAGE_BASELINE) ? JSON.parse(read(COVERAGE_BASELINE)) : null;
  const problems = [...cov.problems, ...ratchet(cov, baseline)];
  if (process.env.MAP_COVERAGE_LIST) {
    for (const k of ["files", "routes", "stores"]) for (const x of cov[k].uncovered) console.error("uncovered " + k + ": " + x);
  }
  return { problems, lines: coverageLines(cov), cov };
}

function check() {
  const problems = [];
  const fresh = generate();
  for (const u of unresolvedImports()) problems.push("relative import does not resolve: " + u);
  if (exists(MAP_DIR + "/code.map")) problems.push(MAP_DIR + "/code.map is no longer used: delete it");
  if (exists(MAP_DIR + "/notes.map")) problems.push(MAP_DIR + "/notes.map was split into area files: move its blocks and delete it");
  const model = loadMap(fresh, readNotes());
  checkIndex(model, problems);
  problems.push(...model.errors);
  const all = new Set(repoFiles());
  for (const f of model.purposes.keys()) if (!model.parts.has(f)) problems.push("notes part is not a mapped source file: " + f);
  const known = (ref) => model.parts.has(ref) || model.folders.has(ref) || all.has(ref);
  for (const [id, r] of model.rules) {
    if (!(r.f.rule || []).length) problems.push("rule " + id + " has no 'rule:' text");
    const ws = ruleWheres(r);
    if (!ws.length) problems.push("rule " + id + " has no 'where:'");
    for (const w of ws) {
      if (w.startsWith("flow:")) { if (!model.flows.has(w.slice(5))) problems.push("rule " + id + " points to missing flow " + w); continue; }
      if (!w.includes("*") && !known(w) && !isObjectRef(model, w)) problems.push("rule " + id + " where points nowhere: " + w);
      if (w.includes("*") && ![...model.parts.keys()].some((f) => globRe(w).test(f))) problems.push("rule " + id + " glob matches no file: " + w);
    }
  }
  for (const [id, fl] of model.flows) {
    for (const k of ["when", "then"]) if (!(fl.f[k] || []).length) problems.push("flow " + id + " has no '" + k + ":'");
    if (!(fl.f.check || []).length) problems.push("flow " + id + " has no 'check:' (use 'check: unchecked <why>' if no test exists)");
    for (const c of fl.f.check || []) { const p = checkProblem(c); if (p) problems.push("flow " + id + " " + p); }
    for (const v of words(fl.f.via)) if (!known(v.replace(/\/$/, ""))) problems.push("flow " + id + " via points nowhere: " + v);
    for (const r of words(fl.f.rules)) if (!model.rules.has(r)) problems.push("flow " + id + " names missing rule " + r);
  }
  for (const l of model.links) for (const k of ["server", "client", "schema", "store"]) for (const f of l.f[k] || []) if (!all.has(f)) problems.push("link " + l.kind + " " + l.name + " points to missing file " + f);

  const routeFiles = (route) => [...model.parts.values()].filter((p) => (p.f.routes || []).some((r) => r.split(", ").some((x) => x.split(" ")[1] === route))).map((p) => p.name);
  for (const [id, o] of model.objects) {
    if (!(o.f.does || []).length) problems.push("object " + id + " has no 'does:'");
    for (const parent of o.f.in || []) if (!model.objects.has(parent)) problems.push("object " + id + " in: points to missing object " + parent);
    for (const v of words(o.f.via)) if (!known(v)) problems.push("object " + id + " via points nowhere: " + v);
    const names = new Set();
    for (const a of objectActions(o)) {
      if (!a.name || !a.result) problems.push("object " + id + " action needs 'name | input -> result | impl': " + a.raw);
      if (names.has(a.name)) problems.push("object " + id + " duplicate action " + a.name);
      names.add(a.name);
      if (!a.impl.length) problems.push("object " + id + "." + a.name + " names no implementing code");
      for (const i of a.impl) {
        if (i.startsWith("/")) { if (!routeFiles(i).length) problems.push("object " + id + "." + a.name + " route not found: " + i); }
        else if (!all.has(i)) problems.push("object " + id + "." + a.name + " points to missing code: " + i);
      }
    }
    for (const r of objectRels(o)) if (!r.target || !model.objects.has(r.target)) problems.push("object " + id + " relation points to missing object: " + r.verb + " " + r.target);
    // State tokens in actions must be listed on the object or on one of its children.
    const knownStates = new Set(words(o.f.states));
    for (const [, c] of model.objects) if ((c.f.in || [])[0] === id) for (const st of words(c.f.states)) knownStates.add(st);
    if (knownStates.size) for (const a of objectActions(o)) {
      if (!a.state) continue;
      const [from, to] = a.state.split("->").map((x) => (x || "").trim());
      if (to === undefined) { problems.push("object " + id + "." + a.name + " state change needs 'from -> to': " + a.state); continue; }
      for (const tok of [...from.split(","), ...to.split(",")].map((x) => x.trim()).filter(Boolean)) {
        for (const one of tok.split(/\s+or\s+/)) if (!knownStates.has(one.trim())) problems.push("object " + id + "." + a.name + " uses a state not listed on the object: " + one.trim());
      }
    }
  }
  for (const [id, r] of model.rules) for (const w of ruleWheres(r)) {
    if (w.includes(".") && !w.includes("/") && !w.includes("*") && !w.startsWith("flow:") && !isObjectRef(model, w) && model.objects.has(w.split(".")[0])) problems.push("rule " + id + " points to missing action " + w);
  }
  for (const [id, fl] of model.flows) {
    for (const st of words(fl.f.steps)) {
      const k = stepKind(model, st);
      if (k === "missing-flow") problems.push("flow " + id + " step points to missing child flow " + st);
      else if (k === "missing-object") problems.push("flow " + id + " state step names missing object: " + st);
      else if (k === "missing-state") problems.push("flow " + id + " state step uses a state not listed on the object: " + st);
      else if (k === "unknown") problems.push("flow " + id + " step is not an object action, child flow or state change: " + st);
      if (st === "flow:" + id) problems.push("flow " + id + " step references itself");
    }
    for (const e of flowEffects(fl)) for (const t of flowRefs(e)) if (!model.flows.has(t)) problems.push("flow " + id + " effects point to missing flow flow:" + t);
    const vn = new Set();
    for (const v of flowVariants(fl)) {
      if (!v.name || !v.result) problems.push("flow " + id + " variant needs 'name | condition -> result | check': " + v.raw);
      if (vn.has(v.name)) problems.push("flow " + id + " duplicate variant " + v.name);
      vn.add(v.name);
      if (!v.check) problems.push("flow " + id + " variant " + v.name + " has no check (use 'unchecked <why>')");
      else { const p = checkProblem(v.check); if (p) problems.push("flow " + id + " variant " + v.name + " " + p); }
    }
  }
  for (const [id] of model.flows) {
    const seen = new Set();
    const walk = (x) => { for (const st of words(model.flows.get(x)?.f.steps)) if (st.startsWith("flow:") && model.flows.has(st.slice(5))) { const c = st.slice(5); if (c === id) return true; if (!seen.has(c)) { seen.add(c); if (walk(c)) return true; } } return false; };
    if (walk(id)) problems.push("flow " + id + " child flows form a cycle");
  }

  const cov = coverageReport(model);
  problems.push(...cov.problems);

  const base = baseNotes();
  const weak = base && base.text ? weakening(base.text, model) : [];
  const unchecked = [...model.flows].filter(([, f]) => isUnchecked(f)).map(([id]) => id);
  const lines = [];
  for (const u of uniq(lastUnresolvedClients)) lines.push("unresolved client call (not linked): " + u);
  lines.push("parts " + model.parts.size + ", folders " + model.folders.size + ", links " + model.links.length + ", objects " + model.objects.size + ", rules " + model.rules.size + ", flows " + model.flows.size + (unchecked.length ? " (unchecked: " + unchecked.join(" ") + ")" : ""));
  if (problems.length) { lines.push("FAIL " + problems.length + " problem(s):"); problems.forEach((p) => lines.push("  " + p)); }
  const approved = process.env.MAP_APPROVE_WEAKENING === "1" || (process.env.MAP_APPROVE_LABELS || "").split(",").map((x) => x.trim()).includes("map-approved");
  if (weak.length) {
    lines.push((approved ? "WEAKENED (approved by the owner: map-approved label or MAP_APPROVE_WEAKENING=1)" : "WEAKENED vs " + base.ref + ": needs owner approval (PR label map-approved)") + ":");
    weak.forEach((w) => lines.push("  " + w));
  } else lines.push(base ? (base.text ? "contracts: no weakening vs " + base.ref : "contracts: base " + base.ref + " has no map yet") : "contracts: base branch not available, weakening not compared");
  lines.push(...cov.lines);
  const fail = problems.length > 0 || (weak.length > 0 && !approved);
  if (!fail) lines.push("OK");
  return { text: lines.join("\n"), fail };
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "build") {
    process.stdout.write(generate());
  } else if (cmd === "show" && args.includes("--json")) console.log(exportJson(current()));
  else if (cmd === "show") console.log(show(args[0]));
  else if (cmd === "impact") console.log(impact(args));
  else if (cmd === "check") { const r = check(); console.log(r.text); process.exitCode = r.fail ? 1 : 0; }
  else {
    console.log("usage: node scripts/map.mjs build | show [object|folder|file|rule|flow] | show --json | impact [files...] | check");
    process.exitCode = cmd ? 1 : 0;
  }
} catch (e) {
  console.error("map: " + e.message);
  process.exitCode = 1;
}
