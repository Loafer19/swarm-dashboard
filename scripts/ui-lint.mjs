#!/usr/bin/env node
// Ratcheting UI lint. Run: node scripts/ui-lint.mjs
// Exit 0 when every current violation is listed in scripts/ui-lint.allowlist.json
// and every allowlist entry still matches a current violation. The list can only shrink.
//
// Allowlist format (scripts/ui-lint.allowlist.json):
// {
//   "version": 1,
//   "entries": [
//     { "rule": "hardcoded-color", "file": "web/src/App.jsx", "excerpt": "#ff5500", "count": 2 }
//   ]
// }
// - rule: raw-h1 | custom-back | hardcoded-color | page-container | unnamed-switch
// - file: repo-relative path using /
// - excerpt: the exact matched text (colour token, heading line, back control, class string, or switch open tag)
// - count: how many times that excerpt occurs for that rule and file. It must equal the live count.
// A missing entry, or a count that is too small, fails (new violation).
// A count that is too large, or an entry with no remaining match, fails (stale; delete or lower it).
// Do not add entries for violations you just introduced. Fix them.
//
// Base ratchet: the allowlist is also compared with the base branch (UI_LINT_BASE_REF,
// else the merge-base with origin/main or main). An entry that the base allowlist does
// not have, or a count above the base count, fails. When the base has no allowlist yet,
// the base tree is linted and the allowlist may only cover violations that exist there.
// If no base ref can be resolved, the base comparison is skipped with a note.
// Rewrite the file only with: node scripts/ui-lint.mjs --write-allowlist
// CI must run this script with no flags.
//
// Rules (web/src **/*.{js,jsx,css}):
// 1. raw-h1 — a <h1> element outside function PageHeader and function DetailHeader in web/src/ui/Page.jsx.
// 2. custom-back — a <button> or <Button> that is a back control (visible label "Back" / "Go back",
//    aria-label starting with Back, class detail-back-btn|back-btn|btn-back, or data-action/data-*-back),
//    outside function DetailBack in web/src/ui/Page.jsx. <DetailBack> itself is the shared control.
// 3. hardcoded-color — #rgb/#rrggbb/#rrggbbaa or rgb()/rgba(), and 0xRRGGBB in JS/JSX.
//    Allowed only when the colour is the value of a custom property (--token:) inside a theme variable
//    block of web/src/styles.css: @theme, or a selector that is only :root and/or [data-theme="..."].
//    Component rules, including [data-theme] .class, and inline JSX colours, are violations.
// 4. page-container — Tailwind mx-auto or max-w-* on a page container.
//    A page container is PageShell or an element whose class includes page-shell, page-shell-inner,
//    pb-view, or pb-view-inner (any max-w-* except max-w-full/none/min/max/fit, and any mx-auto).
//    A div/main/section/form with max-w-2xl or wider (3xl–7xl, prose, screen-*) is a capped page column
//    unless the class also has truncate. Modals are not page containers. max-w-[…] on text is not.
// 5. unnamed-switch — <Toggle>, <Switch>, or role="switch" with no accessible name.
//    A name is ariaLabel, aria-label, aria-labelledby, or (on Toggle/Switch only) the label prop.
//    An ancestor <label> with text also counts. Empty string, null, undefined, and false do not.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import os from "node:os";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const ALLOWLIST_REL = "scripts/ui-lint.allowlist.json";
const RULES = ["raw-h1", "custom-back", "hardcoded-color", "page-container", "unnamed-switch"];
const SOURCE_EXT = new Set([".js", ".jsx", ".css"]);
const PAGE_SHELL_TOKENS = new Set(["page-shell", "page-shell-inner", "pb-view", "pb-view-inner"]);
const MAX_W_OK = new Set(["max-w-full", "max-w-none", "max-w-min", "max-w-max", "max-w-fit"]);
const PAGE_CAP = /^max-w-(?:2xl|3xl|4xl|5xl|6xl|7xl|prose|screen-sm|screen-md|screen-lg|screen-xl|screen-2xl)$/;
const PAGE_TAGS = new Set(["div", "main", "section", "form", "PageShell"]);
const SWITCH_TAGS = new Set(["Toggle", "Switch"]);

const HEX_RE = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/g;
const RGB_RE = /\brgba?\(\s*(?:[\d.]+%?\s*[, ]\s*){2}[\d.]+%?(?:\s*[,/]\s*[\d.]+%?)?\s*\)/g;
const HEX0_RE = /(?<![\w])0x[0-9a-fA-F]{6}\b/g;

function posix(p) {
  return p.split(path.sep).join("/");
}

function lineOf(src, index) {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src[i] === "\n") line++;
  return line;
}

function lineText(src, index) {
  const start = src.lastIndexOf("\n", index - 1) + 1;
  let end = src.indexOf("\n", index);
  if (end < 0) end = src.length;
  return src.slice(start, end).trim();
}

function collapse(s) {
  return s.replace(/\s+/g, " ").trim();
}

// Replace comments with spaces. Newlines stay so indexes match the source.
// lineComments is for JS. Strings and template literals are copied through.
export function maskComments(src, { lineComments = false } = {}) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === "'" || c === '"') {
      const q = c;
      out += c;
      i++;
      while (i < n) {
        const d = src[i];
        out += d;
        i++;
        if (d === "\\") {
          if (i < n) { out += src[i]; i++; }
          continue;
        }
        if (d === q) break;
      }
      continue;
    }
    if (lineComments && c === "`") {
      out += c;
      i++;
      while (i < n) {
        const d = src[i];
        if (d === "\\") {
          out += d;
          i++;
          if (i < n) { out += src[i]; i++; }
          continue;
        }
        if (d === "`") { out += d; i++; break; }
        out += d;
        i++;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      out += " ";
      i++;
      out += " ";
      i++;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) { out += " "; i++; out += " "; i++; }
      continue;
    }
    if (lineComments && c === "/" && src[i + 1] === "/") {
      out += " ";
      i++;
      out += " ";
      i++;
      while (i < n && src[i] !== "\n") { out += " "; i++; }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function skipStringAt(src, i) {
  const q = src[i];
  i++;
  while (i < src.length) {
    if (src[i] === "\\") { i += 2; continue; }
    if (src[i] === q) return i + 1;
    i++;
  }
  return i;
}

function isThemeCompound(sel) {
  const t = sel.trim();
  if (!t) return false;
  if (t === ":root") return true;
  return /^(?:html|body|:root)?\[data-theme=(["'])[A-Za-z0-9_-]+\1\]$/.test(t);
}

function splitCommas(s) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "(") { paren++; continue; }
    if (c === ")" && paren > 0) paren--;
    else if (c === "," && paren === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function isThemePrelude(prelude) {
  const s = prelude.trim();
  if (!s || s.startsWith("@") && !/^@theme\b/.test(s)) return false;
  if (/^@theme\b/.test(s)) return true;
  const parts = splitCommas(s);
  return parts.length > 0 && parts.every(isThemeCompound);
}

function addCustomProps(css, start, end, ranges) {
  let j = start;
  let depth = 0;
  let paren = 0;
  let quote = "";
  let declStart = start;
  function flush(to) {
    if (depth !== 0) return;
    const seg = css.slice(declStart, to);
    const m = /^\s*--[A-Za-z0-9_-]+\s*:/.exec(seg);
    if (m) ranges.push([declStart + m[0].length, to]);
    declStart = to + 1;
  }
  while (j < end) {
    const c = css[j];
    if (quote) {
      if (c === "\\") { j += 2; continue; }
      if (c === quote) quote = "";
      j++;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; j++; continue; }
    if (c === "(") { paren++; j++; continue; }
    if (c === ")" && paren > 0) { paren--; j++; continue; }
    if (c === "{") {
      if (depth === 0 && paren === 0) declStart = end;
      depth++;
      j++;
      continue;
    }
    if (c === "}") {
      if (depth > 0) depth--;
      j++;
      if (depth === 0) declStart = j;
      continue;
    }
    if (c === ";" && depth === 0 && paren === 0) flush(j);
    j++;
  }
  if (depth === 0 && paren === 0 && declStart < end) flush(end);
}

// Index ranges of custom-property values inside theme variable blocks.
// Nested rules (including ones inside @media) are visited, so a theme block
// does not have to be at the root of the file. A top-level @import does not
// become part of the following @theme prelude.
export function themeVariableRanges(css) {
  const ranges = [];
  walkCss(css, 0, css.length, ranges);
  return ranges;
}

function walkCss(css, from, to, ranges) {
  let i = from;
  let preludeStart = from;
  while (i < to) {
    const c = css[i];
    if (c === '"' || c === "'") {
      i = skipStringAt(css, i);
      continue;
    }
    if (c === "{") {
      const prelude = css.slice(preludeStart, i);
      const bodyStart = i + 1;
      let depth = 1;
      let k = bodyStart;
      let quote = "";
      while (k < to && depth > 0) {
        const d = css[k];
        if (quote) {
          if (d === "\\") { k += 2; continue; }
          if (d === quote) quote = "";
          k++;
          continue;
        }
        if (d === '"' || d === "'") { quote = d; k++; continue; }
        if (d === "{") depth++;
        else if (d === "}") depth--;
        k++;
      }
      const bodyEnd = Math.max(bodyStart, k - 1);
      if (isThemePrelude(prelude)) addCustomProps(css, bodyStart, bodyEnd, ranges);
      if (bodyEnd > bodyStart) walkCss(css, bodyStart, bodyEnd, ranges);
      i = k;
      preludeStart = k;
      continue;
    }
    if (c === ";" || c === "}") preludeStart = i + 1;
    i++;
  }
}

function inRanges(index, ranges) {
  for (const [a, b] of ranges) if (index >= a && index < b) return true;
  return false;
}

function collectRegex(src, re, kind) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(src))) {
    out.push({ index: m.index, excerpt: m[0], kind });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

export function colorViolations(file, src) {
  const js = file.endsWith(".js") || file.endsWith(".jsx");
  const masked = maskComments(src, { lineComments: js });
  const allowed = file === "web/src/styles.css" ? themeVariableRanges(masked) : [];
  const found = [
    ...collectRegex(masked, HEX_RE, "hex"),
    ...collectRegex(masked, RGB_RE, "rgb"),
  ];
  if (js) found.push(...collectRegex(masked, HEX0_RE, "hex0"));
  found.sort((a, b) => a.index - b.index || a.excerpt.length - b.excerpt.length);
  const hits = [];
  let cursor = -1;
  for (const hit of found) {
    if (hit.index < cursor) continue;
    cursor = hit.index + hit.excerpt.length;
    if (inRanges(hit.index, allowed)) continue;
    hits.push({
      rule: "hardcoded-color",
      file,
      line: lineOf(src, hit.index),
      excerpt: hit.excerpt,
    });
  }
  return hits;
}

function functionBody(src, name) {
  const re = new RegExp("\\bfunction\\s+" + name + "\\s*\\(");
  const m = re.exec(src);
  if (!m) return null;
  let i = m.index + m[0].length;
  let paren = 1;
  while (i < src.length && paren > 0) {
    const c = src[i];
    if (c === "'" || c === '"') { i = skipStringAt(src, i); continue; }
    if (c === "(") paren++;
    else if (c === ")") paren--;
    i++;
  }
  while (i < src.length && /\s/.test(src[i])) i++;
  if (src[i] !== "{") return null;
  const start = i;
  let brace = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "'" || c === '"') { i = skipStringAt(src, i); continue; }
    if (c === "{") brace++;
    else if (c === "}") {
      brace--;
      if (brace === 0) return { start, end: i + 1 };
    }
    i++;
  }
  return null;
}

function headerRanges(file, src) {
  if (file !== "web/src/ui/Page.jsx") return { h1: [], back: [] };
  const page = functionBody(src, "PageHeader");
  const detail = functionBody(src, "DetailHeader");
  const back = functionBody(src, "DetailBack");
  return {
    h1: [page, detail].filter(Boolean),
    back: [back].filter(Boolean),
  };
}

function inside(index, ranges) {
  return ranges.some((r) => index >= r.start && index < r.end);
}

function isIdentStart(c) {
  return /[A-Za-z_]/.test(c || "");
}

// Flat list of JSX elements with parent links. Plain JS that never uses <Tag is fine.
export function parseJsxElements(src) {
  const elements = [];
  const stack = [];
  let i = 0;
  const n = src.length;

  function bump() {
    const before = i;
    return () => {
      if (i <= before) throw new Error("jsx scanner stalled at " + i);
    };
  }

  function skipNoise() {
    for (;;) {
      if (src[i] === "/" && src[i + 1] === "/") {
        while (i < n && src[i] !== "\n") i++;
        continue;
      }
      if (src[i] === "/" && src[i + 1] === "*") {
        i += 2;
        while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
        i = Math.min(n, i + 2);
        continue;
      }
      return;
    }
  }

  function isTagStart(at) {
    if (src[at] !== "<") return false;
    const c = src[at + 1];
    if (c === ">") return true;
    if (c === "/") return isIdentStart(src[at + 2]);
    return isIdentStart(c);
  }

  function readJsxName() {
    let s = "";
    while (i < n && /[A-Za-z0-9_.:-]/.test(src[i])) { s += src[i]; i++; }
    return s;
  }

  function scanJs() {
    while (i < n) {
      const guard = bump();
      skipNoise();
      const c = src[i];
      if (c === "'" || c === '"') { i = skipStringAt(src, i); guard(); continue; }
      if (c === "`") {
        i++;
        while (i < n) {
          if (src[i] === "\\") { i += 2; continue; }
          if (src[i] === "`") { i++; break; }
          if (src[i] === "$" && src[i + 1] === "{") { i += 2; scanJs(); continue; }
          i++;
        }
        guard();
        continue;
      }
      if (c === "}") { i++; return; }
      if (c === "{") { i++; scanJs(); guard(); continue; }
      if (isTagStart(i)) { parseElement(); guard(); continue; }
      i++;
      guard();
    }
  }

  function parseAttrs(from, to) {
    const raw = src.slice(from, to);
    const attrs = [];
    let j = 0;
    while (j < raw.length) {
      while (j < raw.length && /[\s/]/.test(raw[j])) j++;
      if (j >= raw.length) break;
      if (raw[j] === "{") {
        const start = j;
        let depth = 0;
        while (j < raw.length) {
          if (raw[j] === "'" || raw[j] === '"') { j = skipStringAt(raw, j); continue; }
          if (raw[j] === "{") depth++;
          else if (raw[j] === "}") {
            depth--;
            j++;
            if (depth === 0) break;
            continue;
          }
          j++;
        }
        attrs.push({ name: "{...}", valueRaw: raw.slice(start, j), kind: "spread" });
        continue;
      }
      const nameStart = j;
      while (j < raw.length && /[A-Za-z0-9_:-]/.test(raw[j])) j++;
      const name = raw.slice(nameStart, j);
      if (!name) { j++; continue; }
      while (j < raw.length && /\s/.test(raw[j])) j++;
      if (raw[j] !== "=") {
        attrs.push({ name, valueRaw: "", kind: "bool" });
        continue;
      }
      j++;
      while (j < raw.length && /\s/.test(raw[j])) j++;
      if (raw[j] === '"' || raw[j] === "'") {
        const q = raw[j];
        const end = skipStringAt(raw, j);
        attrs.push({ name, valueRaw: raw.slice(j + 1, end - 1), kind: "literal" });
        j = end;
        continue;
      }
      if (raw[j] === "{") {
        const start = j;
        let depth = 0;
        while (j < raw.length) {
          if (raw[j] === "'" || raw[j] === '"') { j = skipStringAt(raw, j); continue; }
          if (raw[j] === "`") {
            j++;
            while (j < raw.length) {
              if (raw[j] === "\\") { j += 2; continue; }
              if (raw[j] === "`") { j++; break; }
              j++;
            }
            continue;
          }
          if (raw[j] === "{") depth++;
          else if (raw[j] === "}") {
            depth--;
            j++;
            if (depth === 0) break;
            continue;
          }
          j++;
        }
        attrs.push({ name, valueRaw: raw.slice(start, j), kind: "expr" });
        continue;
      }
      attrs.push({ name, valueRaw: "", kind: "bool" });
    }
    return attrs;
  }

  function parseElement() {
    const start = i;
    i++;
    if (src[i] === ">") { i++; return; }
    if (src[i] === "/") {
      i++;
      const name = readJsxName();
      while (i < n && src[i] !== ">") i++;
      if (i < n) i++;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name === name) {
          stack[s].innerEnd = start;
          stack[s].end = i;
          stack.length = s;
          break;
        }
      }
      return;
    }
    const name = readJsxName();
    const attrFrom = i;
    let brace = 0;
    let selfClosing = false;
    while (i < n) {
      const c = src[i];
      if (c === "'" || c === '"') { i = skipStringAt(src, i); continue; }
      if (c === "{") { brace++; i++; continue; }
      if (c === "}") { if (brace > 0) brace--; i++; continue; }
      if (brace === 0 && c === "/" && src[i + 1] === ">") { selfClosing = true; i += 2; break; }
      if (brace === 0 && c === ">") { i++; break; }
      i++;
    }
    const openEnd = i;
    const attrTo = selfClosing ? openEnd - 2 : openEnd - 1;
    const el = {
      name,
      start,
      openEnd,
      end: openEnd,
      innerEnd: openEnd,
      selfClosing,
      attrs: parseAttrs(attrFrom, Math.max(attrFrom, attrTo)),
      parent: stack.length ? stack[stack.length - 1] : null,
    };
    elements.push(el);
    if (!selfClosing) {
      stack.push(el);
      while (i < n && stack[stack.length - 1] === el) {
        const guard = bump();
        skipNoise();
        if (i >= n) break;
        if (src[i] === "'" || src[i] === '"') { i = skipStringAt(src, i); guard(); continue; }
        if (src[i] === "{") { i++; scanJs(); guard(); continue; }
        if (isTagStart(i)) { parseElement(); guard(); continue; }
        i++;
        guard();
      }
    }
  }

  while (i < n) {
    const guard = bump();
    skipNoise();
    if (i >= n) break;
    const c = src[i];
    if (c === "'" || c === '"') { i = skipStringAt(src, i); guard(); continue; }
    if (c === "`") {
      i++;
      while (i < n) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === "`") { i++; break; }
        if (src[i] === "$" && src[i + 1] === "{") { i += 2; scanJs(); continue; }
        i++;
      }
      guard();
      continue;
    }
    if (isTagStart(i)) { parseElement(); guard(); continue; }
    i++;
    guard();
  }
  return elements;
}

function attr(el, name) {
  return el.attrs.find((a) => a.name === name) || null;
}

function isEmptyValue(a) {
  if (!a || a.kind === "bool" || a.kind === "spread") return true;
  if (a.kind === "literal") return a.valueRaw.trim() === "";
  const expr = a.valueRaw.trim().replace(/^\{/, "").replace(/\}$/, "").trim();
  return /^(?:""|''|null|undefined|false)$/.test(expr);
}

function staticStrings(raw) {
  const out = [];
  const re = /(["'`])(?:\\.|(?!\1)[\s\S])*\1/g;
  let m;
  while ((m = re.exec(raw))) {
    const q = m[1];
    let body = m[0].slice(1, -1);
    if (q === "`") body = body.replace(/\$\{[\s\S]*$/, "");
    out.push(body);
  }
  return out;
}

function classTokens(el) {
  const a = attr(el, "className");
  if (!a || a.kind === "bool") return [];
  const raw = a.kind === "literal" ? a.valueRaw : a.valueRaw;
  const chunks = a.kind === "literal" ? [a.valueRaw] : staticStrings(raw);
  const tokens = [];
  for (const chunk of chunks) for (const t of chunk.split(/\s+/)) if (t) tokens.push(t);
  return tokens;
}

function innerText(src, el) {
  if (el.selfClosing) return "";
  const inner = src.slice(el.openEnd, el.innerEnd);
  let out = "";
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "<") {
      if (inner[i + 1] === "/" || isIdentStart(inner[i + 1]) || inner[i + 1] === ">") {
        while (i < inner.length && inner[i] !== ">") i++;
        if (i < inner.length) i++;
        continue;
      }
    }
    if (inner[i] === "{") {
      let depth = 0;
      while (i < inner.length) {
        if (inner[i] === "'" || inner[i] === '"') { i = skipStringAt(inner, i); continue; }
        if (inner[i] === "{") depth++;
        else if (inner[i] === "}") {
          depth--;
          i++;
          if (depth === 0) break;
          continue;
        }
        i++;
      }
      continue;
    }
    out += inner[i];
    i++;
  }
  return collapse(out);
}

function ancestors(el) {
  const list = [];
  let p = el.parent;
  while (p) { list.push(p); p = p.parent; }
  return list;
}

function isBackLabel(text) {
  return /^(?:←\s*)?(?:go\s+back|back)\b/i.test(text) && text.length <= 80;
}

function isBackElement(src, el) {
  if (el.name !== "button" && el.name !== "Button") return false;
  const tokens = classTokens(el);
  if (tokens.some((t) => t === "detail-back-btn" || t === "back-btn" || t === "btn-back")) return true;
  for (const a of el.attrs) {
    if ((a.name === "aria-label" || a.name === "ariaLabel") && !isEmptyValue(a) && isBackLabel(a.kind === "literal" ? a.valueRaw.trim() : "")) return true;
    if (a.kind === "literal" && a.name === "data-action" && /^back(?:$|[-_])/.test(a.valueRaw.trim())) return true;
    if (a.kind === "literal" && /^data(?:-[a-z0-9]+)*-back$/.test(a.name)) return true;
  }
  // Expression aria-labels that are clearly a back string.
  for (const key of ["aria-label", "ariaLabel"]) {
    const a = attr(el, key);
    if (a && a.kind === "expr") {
      const strings = staticStrings(a.valueRaw);
      if (strings.some((s) => isBackLabel(s.trim()) && !/\$\{/.test(a.valueRaw))) return true;
    }
  }
  return isBackLabel(innerText(src, el));
}

function roleIsSwitch(el) {
  const a = attr(el, "role");
  if (!a || isEmptyValue(a)) return false;
  if (a.kind === "literal") return a.valueRaw.trim() === "switch";
  const expr = a.valueRaw.trim().replace(/^\{/, "").replace(/\}$/, "").trim();
  return /^(?:"switch"|'switch')$/.test(expr);
}

function hasSwitchName(src, el) {
  const component = SWITCH_TAGS.has(el.name) || el.name === "Switch.Root";
  const names = ["aria-label", "ariaLabel", "aria-labelledby"];
  if (component) names.push("label");
  for (const key of names) {
    const a = attr(el, key);
    if (a && !isEmptyValue(a)) return true;
  }
  if (roleIsSwitch(el) && innerText(src, el).trim()) return true;
  for (const anc of ancestors(el)) {
    if (anc.name !== "label") continue;
    const text = innerText(src, anc);
    if (text.trim()) return true;
    const labelled = attr(anc, "aria-label");
    if (labelled && !isEmptyValue(labelled)) return true;
  }
  return false;
}

function openExcerpt(src, el) {
  const raw = src.slice(el.start, el.selfClosing ? el.end : el.openEnd);
  const one = collapse(raw);
  return one.length > 180 ? one.slice(0, 180) : one;
}

function pageContainerHit(el) {
  if (el.name === "Modal" || el.name === "Dialog") return null;
  const tokens = classTokens(el);
  if (!tokens.length) return null;
  const shell = el.name === "PageShell" || tokens.some((t) => PAGE_SHELL_TOKENS.has(t));
  const truncate = tokens.includes("truncate");
  const caps = tokens.filter((t) => PAGE_CAP.test(t));
  const mx = tokens.includes("mx-auto");
  const narrowing = tokens.filter((t) => t.startsWith("max-w-") && !MAX_W_OK.has(t));
  if (shell && (mx || narrowing.length)) {
    const bad = [...(mx ? ["mx-auto"] : []), ...narrowing];
    return bad.join(" ");
  }
  if (!shell && PAGE_TAGS.has(el.name) && caps.length && !truncate) return caps.join(" ");
  if (!shell && PAGE_TAGS.has(el.name) && mx && caps.length) return "mx-auto " + caps.join(" ");
  return null;
}

export function jsxViolations(file, src) {
  const ranges = headerRanges(file, src);
  let elements;
  try {
    elements = parseJsxElements(src);
  } catch (err) {
    return [{ rule: "raw-h1", file, line: 1, excerpt: "scanner error: " + err.message }];
  }
  const hits = [];
  for (const el of elements) {
    if (el.name === "h1" && !inside(el.start, ranges.h1)) {
      hits.push({ rule: "raw-h1", file, line: lineOf(src, el.start), excerpt: lineText(src, el.start).slice(0, 180) });
    }
    if (isBackElement(src, el) && !inside(el.start, ranges.back)) {
      hits.push({ rule: "custom-back", file, line: lineOf(src, el.start), excerpt: openExcerpt(src, el) });
    }
    const width = pageContainerHit(el);
    if (width) {
      const cls = classTokens(el).join(" ");
      hits.push({
        rule: "page-container",
        file,
        line: lineOf(src, el.start),
        excerpt: (width + " :: " + cls).slice(0, 180),
      });
    }
    const isSwitch = SWITCH_TAGS.has(el.name) || el.name === "Switch.Root" || roleIsSwitch(el);
    if (isSwitch && !hasSwitchName(src, el)) {
      hits.push({ rule: "unnamed-switch", file, line: lineOf(src, el.start), excerpt: openExcerpt(src, el) });
    }
  }
  return hits;
}

export function lintFile(file, src) {
  const ext = path.posix.extname(file);
  if (!SOURCE_EXT.has(ext)) return [];
  const hits = [];
  if (ext === ".css" || ext === ".js" || ext === ".jsx") hits.push(...colorViolations(file, src));
  if (ext === ".js" || ext === ".jsx") hits.push(...jsxViolations(file, src));
  return hits;
}

function walkDir(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === "dist") continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walkDir(abs, out);
    else if (SOURCE_EXT.has(path.extname(ent.name))) out.push(abs);
  }
}

export function lintTree(root) {
  const files = [];
  walkDir(path.join(root, "web", "src"), files);
  const hits = [];
  for (const abs of files.sort()) {
    const rel = posix(path.relative(root, abs));
    const src = fs.readFileSync(abs, "utf8");
    hits.push(...lintFile(rel, src));
  }
  return hits;
}

function groupKey(v) {
  return v.rule + "\0" + v.file + "\0" + v.excerpt;
}

export function groupViolations(hits) {
  const map = new Map();
  for (const hit of hits) {
    const key = groupKey(hit);
    let g = map.get(key);
    if (!g) {
      g = { rule: hit.rule, file: hit.file, excerpt: hit.excerpt, count: 0, lines: [] };
      map.set(key, g);
    }
    g.count++;
    g.lines.push(hit.line);
  }
  return [...map.values()].sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule) || a.excerpt.localeCompare(b.excerpt));
}

export function allowlistDocument(hits) {
  return {
    version: 1,
    entries: groupViolations(hits).map((g) => ({ rule: g.rule, file: g.file, excerpt: g.excerpt, count: g.count })),
  };
}

export function parseAllowlist(text, fileLabel) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { entries: [], errors: [fileLabel + ": invalid JSON (" + err.message + ")"] };
  }
  const errors = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) errors.push(fileLabel + ": expected an object");
  if (!data || data.version !== 1) errors.push(fileLabel + ": version must be 1");
  if (!data || !Array.isArray(data.entries)) {
    errors.push(fileLabel + ": entries must be an array");
    return { entries: [], errors };
  }
  const entries = [];
  data.entries.forEach((e, idx) => {
    const where = fileLabel + " entries[" + idx + "]";
    if (!e || typeof e !== "object") { errors.push(where + ": expected an object"); return; }
    const extra = Object.keys(e).filter((k) => !["rule", "file", "excerpt", "count"].includes(k));
    if (extra.length) errors.push(where + ": unknown keys " + extra.join(", "));
    if (!RULES.includes(e.rule)) errors.push(where + ": unknown rule " + JSON.stringify(e.rule));
    if (typeof e.file !== "string" || !e.file || e.file.startsWith("/") || e.file.includes("..") || e.file.includes("\\")) errors.push(where + ": file must be a relative repo path");
    if (typeof e.excerpt !== "string" || !e.excerpt) errors.push(where + ": excerpt must be a non-empty string");
    if (!Number.isInteger(e.count) || e.count < 1) errors.push(where + ": count must be a positive integer");
    entries.push(e);
  });
  return { entries, errors };
}

export function compareAllowlist(hits, entries) {
  const groups = new Map(groupViolations(hits).map((g) => [groupKey(g), g]));
  const problems = [];
  const seen = new Set();
  for (const e of entries) {
    const key = groupKey(e);
    if (seen.has(key)) {
      problems.push("duplicate allowlist entry " + e.file + " " + e.rule + " " + JSON.stringify(e.excerpt));
      continue;
    }
    seen.add(key);
    const g = groups.get(key);
    const actual = g ? g.count : 0;
    if (actual === 0) {
      problems.push("stale allowlist entry (no matching violation; delete it): " + e.file + " " + e.rule + " " + JSON.stringify(e.excerpt) + " count " + e.count);
    } else if (actual < e.count) {
      problems.push("stale allowlist entry (list can only shrink): " + e.file + ":" + g.lines[0] + " " + e.rule + " " + JSON.stringify(e.excerpt) + " allowlist " + e.count + " found " + actual);
    } else if (actual > e.count) {
      const line = g.lines[Math.min(e.count, g.lines.length - 1)];
      problems.push("new violation (not in the allowlist): " + e.file + ":" + line + " " + e.rule + " " + JSON.stringify(e.excerpt) + " allowlist " + e.count + " found " + actual);
    }
  }
  for (const g of groups.values()) {
    if (seen.has(groupKey(g))) continue;
    problems.push("new violation (not in the allowlist): " + g.file + ":" + g.lines[0] + " " + g.rule + " " + JSON.stringify(g.excerpt) + (g.count > 1 ? " x" + g.count : ""));
  }
  return problems;
}

function selfTest() {
  const failures = [];
  function check(name, cond) {
    if (!cond) failures.push(name);
  }

  const css = [
    "@theme { --color-accent: #ff5500; }",
    ":root { --accent: #ff5500; --muted: rgba(230, 232, 238, 0.55); }",
    "body { color: #111; background: rgba(255, 85, 0, 0.10); }",
    ':root, [data-theme="graphite"] { --header-bg: rgba(16, 19, 25, 0.95); }',
    '[data-theme="oled"] .glass { background: #050505; border-color: #222228; }',
    "/* #abcdef rgba(1, 2, 3, 1) */",
    ".note { color: #fff; }",
  ].join("\n");
  const colors = colorViolations("web/src/styles.css", css);
  const excerpts = colors.map((c) => c.excerpt);
  check("theme @theme hex allowed", !excerpts.includes("#ff5500"));
  check("theme :root rgba allowed", !excerpts.includes("rgba(230, 232, 238, 0.55)"));
  check("theme data-theme custom prop allowed", !excerpts.includes("rgba(16, 19, 25, 0.95)"));
  check("component hex flagged", excerpts.includes("#111") && excerpts.includes("#050505") && excerpts.includes("#fff"));
  check("component rgba flagged", excerpts.includes("rgba(255, 85, 0, 0.10)"));
  check("comment colour ignored", !excerpts.includes("#abcdef"));

  const imported = '@import "tailwindcss";\n@theme {\n  --color-accent: #aa0000;\n}\n@media (min-width: 1px) {\n  :root { --nested: #00aa00; }\n  .a { color: #bb0000; }\n}\n';
  const importedHits = colorViolations("web/src/styles.css", imported).map((c) => c.excerpt);
  check("@theme after @import allowed", !importedHits.includes("#aa0000"));
  check("theme block inside @media allowed", !importedHits.includes("#00aa00"));
  check("component colour inside @media flagged", importedHits.includes("#bb0000"));

  const other = colorViolations("web/src/theme.js", 'export const bg = "#101319";\n// #ffffff\nconst c = 0x101319;\n');
  check("js hex flagged", other.some((c) => c.excerpt === "#101319"));
  check("js comment hex ignored", !other.some((c) => c.excerpt === "#ffffff"));
  check("0x colour flagged", other.some((c) => c.excerpt === "0x101319"));

  const page = `
    export function PageHeader({ as: Tag = "h1" }) {
      return <header><Tag className="page-title">{title}</Tag></header>;
    }
    export function DetailHeader({ as: Tag = "h1" }) {
      return <header><Tag className="page-title">{title}</Tag><h1>nope</h1></header>;
    }
    export function DetailBack(props) {
      return <button type="button" className="detail-back-btn" {...props}>{props.children}</button>;
    }
    export function PageSearch() { return <h1>Search</h1>; }
  `;
  const pageHits = jsxViolations("web/src/ui/Page.jsx", page);
  check("h1 inside DetailHeader allowed", !pageHits.some((h) => h.rule === "raw-h1" && h.excerpt.includes("nope")));
  check("h1 outside header functions flagged", pageHits.some((h) => h.rule === "raw-h1" && h.excerpt.includes("Search")));
  check("DetailBack implementation allowed", !pageHits.some((h) => h.rule === "custom-back"));

  const ui = `
    export function App() {
      return <div>
        <h1 className="text-xl">Enter dashboard password</h1>
        <button type="button">Back</button>
        <button type="button">Backup now</button>
        <Button data-ob-back="1"><ArrowLeft /> Back</Button>
        <DetailBack data-action="back"><ArrowLeft /> Playbooks</DetailBack>
        <div className="space-y-4 max-w-4xl">form</div>
        <span className="truncate max-w-[180px]">name</span>
        <Modal className="max-w-lg">x</Modal>
        <div className="pb-view page-shell max-w-lg mx-auto">page</div>
        <PageShell className="max-w-full">ok</PageShell>
        <Toggle label="Wake immediately" />
        <Toggle ariaLabel="Global triggers active" />
        <Toggle id="bare" checked={on} onCheckedChange={setOn} />
        <label>GitHub comments <Toggle id="wrapped" checked={on} onCheckedChange={setOn} /></label>
        <button role="switch">Enabled</button>
        <button role="switch" aria-label=""></button>
      </div>;
    }
  `;
  const uiHits = jsxViolations("web/src/App.jsx", ui);
  const rulesOf = (rule) => uiHits.filter((h) => h.rule === rule);
  check("raw h1 flagged", rulesOf("raw-h1").length === 1);
  check("back buttons flagged", rulesOf("custom-back").length === 2);
  check("backup not a back button", !rulesOf("custom-back").some((h) => h.excerpt.includes("Backup")));
  check("DetailBack usage not flagged", !rulesOf("custom-back").some((h) => h.excerpt.includes("DetailBack")));
  check("page column flagged", rulesOf("page-container").some((h) => h.excerpt.includes("max-w-4xl")));
  check("truncate clamp ignored", !rulesOf("page-container").some((h) => h.excerpt.includes("180px")));
  check("modal width ignored", !rulesOf("page-container").some((h) => h.excerpt.includes("Modal") || h.excerpt.startsWith("max-w-lg ::")));
  check("page shell width flagged", rulesOf("page-container").some((h) => h.excerpt.includes("mx-auto")));
  check("max-w-full shell ignored", !rulesOf("page-container").some((h) => h.excerpt.includes("max-w-full")));
  check("labelled toggles ignored", rulesOf("unnamed-switch").length === 2);
  check("bare toggle flagged", rulesOf("unnamed-switch").some((h) => h.excerpt.includes('id="bare"') || h.excerpt.includes("id=\"bare\"")));
  check("empty switch flagged", rulesOf("unnamed-switch").some((h) => h.excerpt.includes('role="switch"')));

  const base = allowlistDocument(uiHits);
  check("fresh allowlist matches", compareAllowlist(uiHits, base.entries).length === 0);
  const grown = uiHits.concat([{ rule: "raw-h1", file: "web/src/App.jsx", line: 9, excerpt: "<h1>Extra</h1>" }]);
  check("new violation fails", compareAllowlist(grown, base.entries).some((p) => p.startsWith("new violation")));
  const shrunk = uiHits.filter((h) => h.rule !== "raw-h1");
  check("stale entry fails", compareAllowlist(shrunk, base.entries).some((p) => p.startsWith("stale allowlist")));
  const bad = parseAllowlist('{"version":1,"entries":[{"rule":"nope","file":"../x","excerpt":"","count":0}]}', "t");
  check("invalid allowlist rejected", bad.errors.length >= 3);

  if (failures.length) {
    console.error("ui-lint self-test failed:");
    for (const f of failures) console.error("  - " + f);
    if (process.env.UI_LINT_DEBUG) {
      console.error(JSON.stringify({ colors: excerpts, pageHits, uiHits }, null, 2));
    }
    return 1;
  }
  console.log("ui-lint self-test: ok");
  return 0;
}

function printStats(hits) {
  const by = new Map();
  for (const h of hits) by.set(h.rule, (by.get(h.rule) || 0) + 1);
  const parts = RULES.map((r) => r + "=" + (by.get(r) || 0));
  console.log("ui-lint violations: " + hits.length + " (" + parts.join(", ") + ")");
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
}

function resolveBase(root) {
  const env = process.env.UI_LINT_BASE_REF;
  const candidates = env ? [env] : ["origin/main", "main"];
  for (const ref of candidates) {
    try {
      if (env) return { ref, sha: git(root, ["rev-parse", "--verify", ref + "^{commit}"]).trim() };
      return { ref, sha: git(root, ["merge-base", "HEAD", ref]).trim() };
    } catch { /* try the next ref */ }
  }
  return null;
}

// Allowlist entries the base branch permits: its own allowlist, or the violations in its tree.
function baseAllowlist(root, sha) {
  try {
    const text = git(root, ["show", sha + ":" + ALLOWLIST_REL]);
    const parsed = parseAllowlist(text, "base " + ALLOWLIST_REL);
    return { entries: parsed.entries, source: "allowlist" };
  } catch { /* base predates the allowlist */ }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-lint-base-"));
  try {
    const tar = execFileSync("git", ["archive", sha, "web/src"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
    execFileSync("tar", ["-x", "-C", tmp], { input: tar, stdio: ["pipe", "ignore", "ignore"] });
    return { entries: allowlistDocument(lintTree(tmp)).entries, source: "base tree" };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function compareWithBase(entries, baseEntries) {
  const base = new Map(baseEntries.map((e) => [groupKey(e), e.count]));
  const problems = [];
  for (const e of entries) {
    const allowed = base.get(groupKey(e));
    if (allowed == null) {
      problems.push("allowlist grew vs base (new entry): " + e.file + " " + e.rule + " " + JSON.stringify(e.excerpt) + " count " + e.count);
    } else if (e.count > allowed) {
      problems.push("allowlist grew vs base (count): " + e.file + " " + e.rule + " " + JSON.stringify(e.excerpt) + " base " + allowed + " now " + e.count);
    }
  }
  return problems;
}

function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
  const rootArg = argv.indexOf("--root");
  const root = rootArg >= 0 ? path.resolve(argv[rootArg + 1]) : REPO_ROOT;
  const hits = lintTree(root);
  if (argv.includes("--stats")) printStats(hits);
  const allowPath = path.join(root, ALLOWLIST_REL);
  if (argv.includes("--write-allowlist")) {
    const doc = allowlistDocument(hits);
    fs.writeFileSync(allowPath, JSON.stringify(doc, null, 2) + "\n");
    console.log("wrote " + ALLOWLIST_REL + " (" + doc.entries.length + " entries, " + hits.length + " violations)");
    return 0;
  }
  if (!fs.existsSync(allowPath)) {
    console.error("ui-lint: missing " + ALLOWLIST_REL + ". Generate it with --write-allowlist after the tree is final.");
    printStats(hits);
    return 1;
  }
  const parsed = parseAllowlist(fs.readFileSync(allowPath, "utf8"), ALLOWLIST_REL);
  const problems = [...parsed.errors, ...compareAllowlist(hits, parsed.entries)];
  let baseNote = "";
  if (!argv.includes("--no-base")) {
    const base = resolveBase(root);
    if (!base) {
      baseNote = "; base ratchet skipped (no origin/main or main)";
    } else {
      const b = baseAllowlist(root, base.sha);
      problems.push(...compareWithBase(parsed.entries, b.entries));
      baseNote = "; base " + base.ref + "@" + base.sha.slice(0, 7) + " (" + b.source + ", " + b.entries.length + " entries)";
    }
  }
  if (problems.length) {
    console.error("ui-lint: " + problems.length + " problem(s)");
    for (const p of problems) console.error("  " + p);
    return 1;
  }
  console.log("ui-lint: ok (" + hits.length + " baselined violation(s), " + parsed.entries.length + " allowlist entries" + baseNote + ")");
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exit(main(process.argv.slice(2)));
