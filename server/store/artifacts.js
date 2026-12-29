// Mission artifacts: finished-mission reports (virtual, type "report") and files produced by runs.
// Files live in SWARM_DATA_DIR/artifacts/<missionId>/<artifactId>__<name>; metadata in artifacts/index.json.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataDir, readJson, writeJson } from "./data-dir.js";

const INDEX = "artifacts/index.json";
export const ARTIFACT_MAX_BYTES = Math.max(1024, Number(process.env.SWARM_ARTIFACT_MAX_BYTES || 25 * 1024 * 1024));
export const ARTIFACT_MISSION_MAX_BYTES = Math.max(ARTIFACT_MAX_BYTES, Number(process.env.SWARM_ARTIFACT_MISSION_MAX_BYTES || 200 * 1024 * 1024));
const MAX_FILES_PER_MISSION = 200;

const MIME = {
  md: "text/markdown", markdown: "text/markdown", txt: "text/plain", log: "text/plain", csv: "text/csv", tsv: "text/tab-separated-values",
  json: "application/json", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml",
  html: "text/html", htm: "text/html", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
};
const TEXT_EXT = new Set(["md", "markdown", "txt", "log", "csv", "tsv", "json", "xml", "yaml", "yml"]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

function bad(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }

export function safeMissionId(id) {
  const s = String(id || "");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(s)) bad("bad mission id");
  return s;
}

export function sanitizeFilename(name) {
  let s = String(name || "").replace(/\\/g, "/");
  s = s.split("/").pop() || "";
  s = s.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[^\p{L}\p{N}._ ()+-]/gu, "_").replace(/^\.+/, "").trim();
  if (!s) s = "artifact";
  if (s.length > 120) {
    const ext = path.extname(s).slice(0, 12);
    s = s.slice(0, 120 - ext.length) + ext;
  }
  return s;
}

function extOf(name) { return path.extname(String(name || "")).slice(1).toLowerCase(); }
export function mimeFor(name) { return MIME[extOf(name)] || "application/octet-stream"; }
export function kindFor(name, mime) {
  const e = extOf(name);
  if (IMAGE_EXT.has(e)) return "image";
  if (e === "md" || e === "markdown") return "markdown";
  if (e === "csv" || e === "tsv") return "csv";
  if (TEXT_EXT.has(e) || String(mime || "").startsWith("text/")) return "text";
  if (e === "pdf") return "pdf";
  return "file";
}

function root() { return path.join(dataDir(), "artifacts"); }

function loadIndex() {
  const d = readJson(INDEX, null);
  return d && Array.isArray(d.artifacts) ? d : { artifacts: [] };
}
function saveIndex(d) { writeJson(INDEX, d); }

function filePath(a) {
  const dir = path.join(root(), safeMissionId(a.missionId));
  const p = path.join(dir, a.storedAs);
  if (!p.startsWith(dir + path.sep)) bad("bad artifact path");
  return p;
}

function pub(a) {
  return {
    id: a.id, missionId: a.missionId, type: a.type === "report" ? "report" : "file", name: a.name, summary: a.summary || "", title: a.title || a.name, mime: a.mime, kind: a.kind,
    size: a.size, sha256: a.sha256, createdBy: a.createdBy || null, createdAt: a.createdAt,
  };
}

export function listFileArtifacts(missionId) {
  return loadIndex().artifacts.filter((a) => !missionId || a.missionId === missionId).map(pub);
}

export function getFileArtifact(id) {
  const a = loadIndex().artifacts.find((x) => x.id === id);
  return a ? { meta: pub(a), path: filePath(a) } : null;
}

export function missionBytes(missionId) {
  return loadIndex().artifacts.filter((a) => a.missionId === missionId).reduce((n, a) => n + (a.size || 0), 0);
}

export function saveFileArtifact({ missionId, name, buffer, createdBy = null, title = null, summary = null, type = "file" }) {
  const mid = safeMissionId(missionId);
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer || "");
  if (!buffer.length) bad("empty artifact");
  if (buffer.length > ARTIFACT_MAX_BYTES) bad("artifact too large (max " + ARTIFACT_MAX_BYTES + " bytes)", 413);
  const clean = sanitizeFilename(name);
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const idx = loadIndex();
  const dup = idx.artifacts.find((a) => a.missionId === mid && a.name === clean && a.sha256 === sha256);
  if (dup) return pub(dup);
  const mine = idx.artifacts.filter((a) => a.missionId === mid);
  if (mine.length >= MAX_FILES_PER_MISSION) bad("too many artifacts for this mission", 413);
  const total = mine.reduce((n, a) => n + (a.size || 0), 0);
  if (total + buffer.length > ARTIFACT_MISSION_MAX_BYTES) bad("mission artifact quota exceeded", 413);
  const id = "art_" + crypto.randomBytes(6).toString("hex");
  const a = {
    id, missionId: mid, type: type === "report" ? "report" : "file", summary: summary ? String(summary).replace(/\s+/g, " ").trim().slice(0, 300) : "",
    name: clean, title: title ? String(title).slice(0, 160) : clean,
    mime: mimeFor(clean), kind: kindFor(clean), size: buffer.length, sha256,
    storedAs: id + "__" + clean.replace(/[^A-Za-z0-9._-]/g, "_"),
    createdBy: createdBy ? {
      runId: createdBy.runId ? String(createdBy.runId).slice(0, 80) : null,
      workerId: createdBy.workerId ? String(createdBy.workerId).slice(0, 80) : null,
      role: createdBy.role ? String(createdBy.role).slice(0, 60) : null,
      via: createdBy.via ? String(createdBy.via).slice(0, 30) : null,
    } : null,
    createdAt: new Date().toISOString(),
  };
  const dir = path.join(root(), mid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath(a), buffer);
  idx.artifacts.push(a);
  saveIndex(idx);
  return pub(a);
}

export function removeMissionArtifacts(missionId) {
  const idx = loadIndex();
  idx.artifacts = idx.artifacts.filter((a) => a.missionId !== missionId);
  saveIndex(idx);
  try { fs.rmSync(path.join(root(), safeMissionId(missionId)), { recursive: true, force: true }); } catch {}
}
