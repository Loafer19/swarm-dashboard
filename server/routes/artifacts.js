// Mission artifacts API: reports (virtual, from finished missions) + uploaded files.
// Agents upload via POST /api/missions/:id/artifacts with their scoped run token.
import fs from "node:fs";
import {
  ARTIFACT_MAX_BYTES, listFileArtifacts, getFileArtifact, saveFileArtifact, sanitizeFilename, mimeFor,
} from "../store/artifacts.js";

const FINISHED = new Set(["done", "failed", "stopped", "cancelled", "budget_stopped", "error"]);

function bad(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }

export function reportArtifactId(missionId) { return "rep_" + missionId; }

function plain(text, max = 200) {
  const s = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`|]+/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

export function reportArtifactOf(m) {
  if (!m || !FINISHED.has(m.status) || !m.result) return null;
  const text = String(m.result);
  return {
    id: reportArtifactId(m.id),
    missionId: m.id,
    type: "report",
    name: "report.md",
    title: "Report · " + (m.title || m.id),
    summary: plain(text, 200),
    mime: "text/markdown",
    kind: "markdown",
    size: Buffer.byteLength(text),
    createdBy: { role: "supervisor", via: "mission_result" },
    createdAt: m.finishedAt || m.createdAt,
    missionTitle: m.title || m.id,
    missionStatus: m.status,
    virtual: true,
  };
}

export function missionArtifacts(missions, missionId) {
  const m = missions.get(missionId);
  const rep = reportArtifactOf(m);
  const files = listFileArtifacts(missionId).map((a) => ({ ...a, missionTitle: m.title || m.id }));
  return [...(rep ? [rep] : []), ...files];
}

// Resolve any artifact id to { meta, text?, path? }.
export function resolveArtifact(missions, id) {
  const s = String(id || "");
  if (s.startsWith("rep_")) {
    let m = null;
    try { m = missions.get(s.slice(4)); } catch { return null; }
    const meta = reportArtifactOf(m);
    return meta ? { meta, text: String(m.result) } : null;
  }
  const f = getFileArtifact(s);
  if (!f) return null;
  let title = null;
  try { title = missions.get(f.meta.missionId)?.title || null; } catch {}
  return { meta: { ...f.meta, missionTitle: title }, path: f.path };
}

export function artifactText(a) {
  if (a.text != null) return a.text;
  if (!a.path) return null;
  const k = a.meta.kind;
  if (!["markdown", "csv", "text"].includes(k)) return null;
  if (a.meta.size > 2 * 1024 * 1024) return null;
  return fs.readFileSync(a.path, "utf8");
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > limit) { reject(Object.assign(new Error("artifact too large (max " + ARTIFACT_MAX_BYTES + " bytes)"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Minimal multipart/form-data parser: returns { fields, file: { filename, buffer } | null }.
export function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!m) bad("missing multipart boundary");
  const boundary = Buffer.from("--" + (m[1] || m[2]).trim());
  const fields = {};
  let file = null;
  let pos = buf.indexOf(boundary);
  while (pos >= 0) {
    let start = pos + boundary.length;
    if (buf.slice(start, start + 2).toString() === "--") break;
    if (buf.slice(start, start + 2).toString() === "\r\n") start += 2;
    const next = buf.indexOf(boundary, start);
    if (next < 0) break;
    const part = buf.slice(start, next - 2 >= start ? next - 2 : next);
    const sep = part.indexOf("\r\n\r\n");
    if (sep >= 0) {
      const head = part.slice(0, sep).toString("utf8");
      const body = part.slice(sep + 4);
      const name = /name="([^"]*)"/i.exec(head)?.[1];
      const filename = /filename\*=UTF-8''([^;\r\n]+)/i.exec(head)?.[1] || /filename="([^"]*)"/i.exec(head)?.[1];
      if (filename != null) {
        let fn = filename;
        try { fn = decodeURIComponent(filename); } catch {}
        if (!file) file = { filename: fn, buffer: body };
      } else if (name) fields[name] = body.toString("utf8");
    }
    pos = next;
  }
  return { fields, file };
}

function disposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
}

export function mountArtifacts(app, missions) {
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) { if (!res.headersSent) res.status(e.status || 500).json({ error: String(e.message || e) }); }
  };

  // Run-token scope: own mission's artifacts + artifacts declared as inputs of that mission.
  function grantCanRead(grant, meta) {
    if (!grant) return true;
    if (meta.missionId === grant.missionId) return true;
    let m = null;
    try { m = missions.get(grant.missionId); } catch { return false; }
    const ids = Array.isArray(m?.inputs?.artifactIds) ? m.inputs.artifactIds : [];
    return ids.includes(meta.id);
  }

  app.get("/api/missions/:id/artifacts", wrap((req, res) => {
    if (req.memoryGrant && req.memoryGrant.missionId !== req.params.id) {
      // A run may list a parent mission's artifacts only if they are its inputs; expose just those.
      const own = missions.get(req.memoryGrant.missionId);
      const ids = new Set(Array.isArray(own?.inputs?.artifactIds) ? own.inputs.artifactIds : []);
      const list = missionArtifacts(missions, req.params.id).filter((a) => ids.has(a.id));
      if (!list.length) return res.status(403).json({ error: "forbidden_for_run_token" });
      return res.json({ artifacts: list });
    }
    res.json({ artifacts: missionArtifacts(missions, req.params.id) });
  }));

  app.post("/api/missions/:id/artifacts", wrap(async (req, res) => {
    const missionId = String(req.params.id);
    if (req.memoryGrant && req.memoryGrant.missionId !== missionId) return res.status(403).json({ error: "run token belongs to another mission" });
    const mission = missions.get(missionId);
    const ct = String(req.headers["content-type"] || "");
    const raw = await readRaw(req, Math.ceil(ARTIFACT_MAX_BYTES * 1.4) + 64 * 1024);
    let name, title, summary, type, buffer;
    if (/^multipart\/form-data/i.test(ct)) {
      const { fields, file } = parseMultipart(raw, ct);
      if (!file) bad("multipart field with a file is required");
      buffer = file.buffer;
      name = fields.name || file.filename;
      ({ title, summary, type } = fields);
    } else if (/^application\/json/i.test(ct) || (!ct && raw[0] === 0x7b)) {
      let body;
      try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { bad("invalid JSON"); }
      name = body.name;
      title = body.title;
      summary = body.summary;
      type = body.type;
      if (typeof body.contentBase64 === "string") buffer = Buffer.from(body.contentBase64, "base64");
      else if (typeof body.content === "string") buffer = Buffer.from(body.content, "utf8");
      else bad("contentBase64 or content is required");
    } else {
      // Raw binary body: name via ?name= or X-Artifact-Name.
      buffer = raw;
      name = req.query.name || req.headers["x-artifact-name"];
      title = req.query.title;
      summary = req.query.summary;
      type = req.query.type;
    }
    if (!name) bad("name is required");
    const grant = req.memoryGrant;
    const artifact = saveFileArtifact({
      missionId: mission.id,
      name: sanitizeFilename(name),
      buffer,
      title: title || null,
      summary: summary || null,
      type: type === "report" ? "report" : "file",
      createdBy: grant
        ? { role: grant.role || grant.kind, via: "run_token" }
        : { role: "owner", via: "ui" },
    });
    res.status(201).json({ ok: true, artifact });
  }));

  app.get("/api/artifacts/:id", wrap((req, res) => {
    const a = resolveArtifact(missions, req.params.id);
    if (!a) return res.status(404).json({ error: "artifact not found" });
    if (!grantCanRead(req.memoryGrant, a.meta)) return res.status(403).json({ error: "artifact not available to this run" });
    const text = artifactText(a);
    res.json({ artifact: a.meta, ...(text != null ? { text } : { text: null, note: "binary artifact: use /download" }) });
  }));

  app.get("/api/artifacts/:id/download", wrap((req, res) => {
    const a = resolveArtifact(missions, req.params.id);
    if (!a) return res.status(404).json({ error: "artifact not found" });
    if (!grantCanRead(req.memoryGrant, a.meta)) return res.status(403).json({ error: "artifact not available to this run" });
    const buf = a.text != null ? Buffer.from(a.text, "utf8") : fs.readFileSync(a.path);
    const inline = req.query.inline === "1" && a.meta.kind === "image";
    res.setHeader("Content-Type", a.meta.mime || mimeFor(a.meta.name));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", inline ? disposition(a.meta.name).replace(/^attachment/, "inline") : disposition(a.meta.name));
    res.setHeader("Cache-Control", "private, no-store");
    res.send(buf);
  }));
}
