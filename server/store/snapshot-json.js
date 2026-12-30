import crypto from "node:crypto";
import { slimState } from "./slim-state.js";

// Keep independent copies of JSON data because adapters share some nested
// objects with their live stores. Reuse serialized items and sections that
// did not change; every field except the top-level generatedAt is compared.
const omitted = (v) => v === undefined || typeof v === "function" || typeof v === "symbol";

function same(x, y) {
  if (x !== null && typeof x === "object") {
    if (typeof x.toJSON === "function") return same(x.toJSON(), y);
    if (y === null || typeof y !== "object" || Array.isArray(x) !== Array.isArray(y)) return false;
    if (Array.isArray(x)) {
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) if (!same(omitted(x[i]) ? null : x[i], y[i])) return false;
      return true;
    }
    const keys = Object.keys(y);
    let n = 0;
    for (const k of Object.keys(x)) {
      const v = x[k];
      if (omitted(v)) continue;
      if (keys[n++] !== k || !same(v, y[k])) return false;
    }
    return n === keys.length;
  }
  if (typeof x === "number" && !Number.isFinite(x)) return y === null;
  return x === y;
}

function chunk(value, arrayItem = false) {
  let json = JSON.stringify(value);
  if (json === undefined) {
    if (!arrayItem) return undefined;
    json = "null";
  }
  return { json, value: JSON.parse(json) };
}

export function recordSnapshot(memory, state) {
  const prev = memory.snapshotCache;
  const sections = new Map();
  let changed = !prev;

  for (const key of Object.keys(state)) {
    const value = state[key];
    if (omitted(value)) continue;
    if (key === "generatedAt") {
      sections.set(key, null);
      if (prev && !prev.sections.has(key)) changed = true;
      continue;
    }
    const old = prev?.sections.get(key);
    let next = old;
    if (!old) {
      if (Array.isArray(value) && typeof value.toJSON !== "function") {
        const items = Array.from(value, (v) => chunk(v, true));
        next = { array: true, items, json: null };
      } else next = chunk(value);
      changed = true;
    } else if (old.array && Array.isArray(value)) {
      let items = old.items;
      if (items.length !== value.length) {
        items = items.slice(0, value.length);
        changed = true;
      }
      for (let i = 0; i < value.length; i++) {
        if (i < old.items.length && same(omitted(value[i]) ? null : value[i], old.items[i].value)) continue;
        const item = chunk(value[i], true);
        if (i < old.items.length && item.json === old.items[i].json) continue;
        if (items === old.items) items = old.items.slice();
        items[i] = item;
        changed = true;
      }
      if (items !== old.items) next = { array: true, items, json: null };
    } else if (old.array || !same(value, old.value)) {
      const item = chunk(value);
      if (old.array || item.json !== old.json) {
        next = item;
        changed = true;
      }
    }
    sections.set(key, next);
    if (prev && !prev.sections.size) changed = true;
  }

  if (prev) {
    if (sections.size !== prev.sections.size) changed = true;
    else {
      const a = sections.keys(), b = prev.sections.keys();
      for (const key of a) if (key !== b.next().value) { changed = true; break; }
    }
  }

  if (!changed) {
    prev.state = state;
    return false;
  }

  const cache = { state, sections, full: null, slim: null, hash: "" };
  const normalized = join(sections, state, true);
  cache.hash = crypto.createHash("sha1").update(normalized).digest("hex");
  const changedHash = cache.hash !== memory.stateHash;
  memory.stateHash = cache.hash;
  memory.snapshotCache = cache;
  return changedHash;
}

function join(sections, state, normalize = false) {
  const parts = [];
  for (const [key, c] of sections) {
    let json;
    if (key === "generatedAt") json = JSON.stringify(normalize ? 0 : state.generatedAt);
    else {
      if (c.json == null) c.json = "[" + c.items.map((item) => item.json).join(",") + "]";
      json = c.json;
    }
    parts.push(JSON.stringify(key) + ":" + json);
  }
  return "{" + parts.join(",") + "}";
}

function sectionJson(c) {
  if (c.json == null) c.json = "[" + c.items.map((item) => item.json).join(",") + "]";
  return c.json;
}

function template(cache, slim) {
  const before = [], after = [];
  let found = false;
  const add = (key, json) => (found ? after : before).push(JSON.stringify(key) + ":" + json);
  for (const [key, c] of cache.sections) {
    if (key === "generatedAt") { found = true; continue; }
    if (slim && key === "slim") {
      add(key, "true");
    } else if (slim && (key === "issues" || key === "runs") && c.array) {
      if (c.slimJson == null) {
        c.slimJson = "[" + c.items.map((item) => {
          if (item.slimJson == null) item.slimJson = JSON.stringify(slimState({ [key]: [item.value] })[key][0]);
          return item.slimJson;
        }).join(",") + "]";
      }
      add(key, c.slimJson);
    } else add(key, sectionJson(c));
  }
  if (slim && !cache.sections.has("slim")) add("slim", "true");
  return { before: before.join(","), after: after.join(","), found };
}

function render(t, state) {
  if (!t.found) return "{" + t.before + "}";
  return "{" + (t.before ? t.before + "," : "") + '"generatedAt":' + JSON.stringify(state.generatedAt) + (t.after ? "," + t.after : "") + "}";
}

export function serializedSnapshot(memory, state, slim = false) {
  const cache = memory.snapshotCache;
  if (!cache || cache.state !== state) {
    return { json: JSON.stringify(slim ? slimState(state) : state), etag: null };
  }
  let c = slim ? cache.slim : cache.full;
  if (!c) {
    c = template(cache, slim);
    if (slim) cache.slim = c; else cache.full = c;
  }
  return { json: render(c, state), etag: 'W/"' + cache.hash + (slim ? '-slim"' : '-full"') };
}

export function stateMessage(memory, message, state) {
  const { json } = serializedSnapshot(memory, state, true);
  const metadata = { ...message };
  delete metadata.state;
  const prefix = JSON.stringify(metadata);
  return (prefix.length > 2 ? prefix.slice(0, -1) + "," : "{") + '"state":' + json + "}";
}
