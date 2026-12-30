// Unauthenticated liveness/readiness for Dokploy / Docker healthchecks.
// Returns no secrets, paths or error details.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../store/db.js";
import { dataDir } from "../store/data-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version || null; } catch { return null; }
}
const VERSION = readVersion();

function readCommit() {
  for (const k of ["SWARM_COMMIT", "SOURCE_COMMIT", "GIT_COMMIT", "COMMIT_SHA", "GITHUB_SHA"]) {
    const v = String(process.env[k] || "").trim();
    if (v) return v.slice(0, 40);
  }
  try {
    const head = fs.readFileSync(path.join(root, ".git", "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 12);
    const m = /^ref: (.+)$/.exec(head);
    if (m) return fs.readFileSync(path.join(root, ".git", m[1]), "utf8").trim().slice(0, 12) || null;
  } catch { /* no git metadata in the image */ }
  return null;
}
const COMMIT = readCommit();

export function healthPayload() {
  let dbOk = false;
  try {
    const db = openDatabase();
    dbOk = Number(db.prepare("SELECT 1 AS one").get()?.one) === 1;
  } catch { dbOk = false; }
  let diskOk = true;
  try { fs.accessSync(dataDir(), fs.constants.W_OK); } catch { diskOk = false; }
  const ok = dbOk && diskOk;
  return {
    status: ok ? 200 : 503,
    body: {
      ok,
      version: VERSION,
      commit: COMMIT,
      uptime: Math.round(process.uptime()),
      db: dbOk ? "ok" : "error",
      dataDirWritable: diskOk,
      ts: new Date().toISOString(),
    },
  };
}

export function mountHealth(app) {
  const handler = (_req, res) => {
    const { status, body } = healthPayload();
    res.setHeader("Cache-Control", "no-store");
    res.status(status).json(body);
  };
  app.get("/api/health", handler);
  app.head("/api/health", handler);
}
