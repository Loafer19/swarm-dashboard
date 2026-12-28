// BM25 memory search powered by node:sqlite FTS5 with a pure-JS BM25 fallback.
// Enforces topology access rights via allowedScopeIds.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  DatabaseSync = null;
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9_\u0400-\u04ff-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function buildFtsQuery(query) {
  const tokens = [...new Set(tokenize(query))].slice(0, 20);
  if (!tokens.length) return null;
  // Prefix/OR match with quoted terms so punctuation never causes FTS5 syntax errors.
  return tokens.map((t) => '"' + t.replace(/"/g, "") + '"*').join(" OR ");
}

function jsBm25Search(entries, query, limit) {
  const qTokens = [...new Set(tokenize(query))];
  if (!qTokens.length || !entries.length) return [];
  const k1 = 1.5;
  const b = 0.75;
  const docs = entries.map((e) => {
    const keyToks = tokenize(e.item.key);
    const tagToks = tokenize((e.item.tags || []).join(" "));
    const textToks = tokenize(e.item.text);
    // Boost key (3x) and tags (2x)
    const toks = [...keyToks, ...keyToks, ...keyToks, ...tagToks, ...tagToks, ...textToks];
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    return { entry: e, tf, len: toks.length || 1 };
  });
  const avgdl = docs.reduce((n, d) => n + d.len, 0) / docs.length;
  const df = new Map();
  for (const qt of qTokens) {
    let c = 0;
    for (const d of docs) {
      if (d.tf.has(qt) || [...d.tf.keys()].some((k) => k.startsWith(qt))) c++;
    }
    df.set(qt, c);
  }
  const N = docs.length;
  const scored = [];
  for (const d of docs) {
    let score = 0;
    for (const qt of qTokens) {
      let freq = d.tf.get(qt) || 0;
      if (!freq) {
        for (const [k, v] of d.tf) if (k.startsWith(qt)) freq += v * 0.7;
      }
      if (!freq) continue;
      const n = df.get(qt) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * d.len) / avgdl)));
    }
    if (score > 0) scored.push({ ...d.entry, score: Number(score.toFixed(4)) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

export function createMemorySearchIndex() {
  let db = null;
  let ftsAvailable = false;
  let indexedVersion = -1;
  let entryMap = new Map();
  let flatEntries = [];

  function initDb() {
    if (!DatabaseSync) return false;
    try {
      db = new DatabaseSync(":memory:");
      db.exec(`
        CREATE VIRTUAL TABLE mem_fts USING fts5(
          entry_id UNINDEXED,
          scope_id UNINDEXED,
          scope_type UNINDEXED,
          entry_type UNINDEXED,
          status UNINDEXED,
          key,
          tags,
          text,
          tokenize = 'porter unicode61'
        );
      `);
      ftsAvailable = true;
      return true;
    } catch {
      db = null;
      ftsAvailable = false;
      return false;
    }
  }

  initDb();

  function sync(scopes, version) {
    if (indexedVersion === version) return;
    entryMap = new Map();
    flatEntries = [];
    if (ftsAvailable && db) {
      try {
        db.exec("DELETE FROM mem_fts;");
      } catch {
        ftsAvailable = false;
      }
    }
    const insert = ftsAvailable && db
      ? db.prepare("INSERT INTO mem_fts(entry_id, scope_id, scope_type, entry_type, status, key, tags, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      : null;

    for (const s of scopes || []) {
      for (const it of s.items || []) {
        const rec = { scopeId: s.id, scopeName: s.name, scopeType: s.scopeType, role: s.role || null, item: it };
        entryMap.set(it.id, rec);
        flatEntries.push(rec);
        if (insert) {
          insert.run(
            it.id,
            s.id,
            s.scopeType,
            it.type || "fact",
            it.status || "active",
            it.key || "",
            Array.isArray(it.tags) ? it.tags.join(" ") : "",
            it.text || ""
          );
        }
      }
    }
    indexedVersion = version;
  }

  function search(scopes, version, opts = {}) {
    sync(scopes, version);
    const query = String(opts.query || "").trim();
    const limit = Math.max(1, Math.min(50, Number(opts.limit) || 10));
    const allowedSet = Array.isArray(opts.allowedScopeIds) ? new Set(opts.allowedScopeIds) : null;
    const layer = opts.layer && opts.layer !== "all" ? String(opts.layer) : null;
    const type = opts.type && opts.type !== "all" ? String(opts.type) : null;
    const status = opts.status || "active"; // "active" | "stale" | "superseded" | "all" | "active_or_stale"

    const passes = (rec) => {
      if (allowedSet && !allowedSet.has(rec.scopeId)) return false;
      if (layer && rec.scopeType !== layer) return false;
      if (type && (rec.item.type || "fact") !== type) return false;
      const st = rec.item.status || "active";
      if (status === "active" && st !== "active") return false;
      if (status === "stale" && st !== "stale") return false;
      if (status === "superseded" && st !== "superseded") return false;
      if (status === "active_or_stale" && st === "superseded") return false;
      return true;
    };

    if (!query) {
      return flatEntries.filter(passes).slice(0, limit).map((r) => ({ ...r, score: 0 }));
    }

    if (ftsAvailable && db) {
      const ftsQ = buildFtsQuery(query);
      if (ftsQ) {
        try {
          // bm25 returns more negative = better match; invert to positive score
          const stmt = db.prepare(`
            SELECT entry_id, (-bm25(mem_fts, 0, 0, 0, 0, 0, 3.0, 2.0, 1.0)) AS score
            FROM mem_fts
            WHERE mem_fts MATCH ?
            ORDER BY score DESC
            LIMIT 200
          `);
          const rows = stmt.all(ftsQ);
          const out = [];
          for (const row of rows) {
            const rec = entryMap.get(row.entry_id);
            if (!rec || !passes(rec)) continue;
            out.push({ ...rec, score: Number(Math.max(0, Number(row.score || 0)).toFixed(4)) });
            if (out.length >= limit) break;
          }
          if (out.length) return out;
        } catch {
          // Fall through to pure-JS BM25
        }
      }
    }

    const candidates = flatEntries.filter(passes);
    return jsBm25Search(candidates, query, limit);
  }

  function engineName() {
    return ftsAvailable ? "sqlite-fts5" : "js-bm25";
  }

  return { search, engineName };
}
