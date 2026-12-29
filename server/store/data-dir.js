// Writable directory for budgets, telegram config, missions, and other JSON state.
// SWARM_DATA_DIR, when set, is the only directory used. A missing file may fall
// back to the caller's default; a corrupt or unreadable file must not.
// openDatabase() installs a sqlite backend. After that, readJson and writeJson
// persist through server/store/db.js and leave the JSON files untouched.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

let cached = null;
let jsonBackend = null;

// Installed by server/store/db.js once the database is open. Null keeps the
// atomic file path used by the JSON durability smoke and by rollback snapshots.
export function setJsonBackend(backend) {
  jsonBackend = backend || null;
}

function writable(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, ".write-probe");
  fs.writeFileSync(probe, "1");
  fs.unlinkSync(probe);
  return dir;
}

function dataDirError(dir, err) {
  const e = new Error("swarm-dashboard: SWARM_DATA_DIR is not writable: " + dir + (err && err.message ? ": " + err.message : ""));
  e.code = (err && err.code) || "EACCES";
  e.cause = err;
  return e;
}

// Explicit SWARM_DATA_DIR fails closed. With the variable unset, local dev still
// tries ./data and then /tmp/swarm-dashboard. A failed probe never switches dirs.
export function dataDir() {
  if (cached) return cached;
  const explicit = process.env.SWARM_DATA_DIR;
  if (explicit) {
    try {
      cached = writable(explicit);
    } catch (err) {
      throw dataDirError(explicit, err);
    }
    return cached;
  }
  const candidates = [path.resolve("data"), "/tmp/swarm-dashboard"];
  let last = null;
  for (const dir of candidates) {
    try {
      cached = writable(dir);
      return cached;
    } catch (err) {
      last = err;
    }
  }
  throw dataDirError(candidates.join(", "), last);
}

function jsonFileError(target, err, overwrite) {
  const parse = err instanceof SyntaxError || (err && err.name === "SyntaxError");
  const kind = parse ? "corrupt JSON" : "unreadable JSON";
  const lead = overwrite ? "refusing to overwrite " + kind : kind;
  const e = new Error("swarm-dashboard: " + lead + " at " + target + ": " + (err && err.message ? err.message : err));
  e.code = parse ? "ECORRUPT" : ((err && err.code) || "ECORRUPT");
  e.cause = err;
  return e;
}

function uniqueTmp(target) {
  return target + "." + process.pid + "." + crypto.randomBytes(6).toString("hex") + ".tmp";
}

function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (n <= 0) {
      const e = new Error("short write");
      e.code = "EIO";
      throw e;
    }
    off += n;
  }
}

// Best-effort. A failed directory fsync must not undo a rename that already landed.
function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    /* some filesystems reject directory fsync */
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function atomicWriteFile(target, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  const tmp = uniqueTmp(target);
  let fd;
  try {
    fd = fs.openSync(tmp, "wx");
    writeAll(fd, buf);
    fs.fsyncSync(fd);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  try {
    fs.closeSync(fd);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  fsyncDir(path.dirname(target));
}

// null when the file is absent. Throws when it exists but cannot be parsed or read.
function readExistingValid(target) {
  let buf;
  try {
    buf = fs.readFileSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw jsonFileError(target, err, true);
  }
  try {
    JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw jsonFileError(target, err, true);
  }
  return buf;
}

export function readJson(name, fallback) {
  if (jsonBackend) return jsonBackend.read(name, fallback);
  const target = path.join(dataDir(), name);
  let buf;
  try {
    buf = fs.readFileSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") return fallback;
    throw jsonFileError(target, err, false);
  }
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw jsonFileError(target, err, false);
  }
}

export function writeJson(name, value) {
  if (jsonBackend) return jsonBackend.write(name, value);
  const target = path.join(dataDir(), name);
  const body = JSON.stringify(value, null, 2);
  if (typeof body !== "string") {
    const e = new TypeError("swarm-dashboard: refusing to write a non-JSON value to " + target);
    e.code = "ECORRUPT";
    throw e;
  }
  // Validate before any temp file so a corrupt target stays byte-for-byte.
  // The previous bytes are durable in .bak before the target name is replaced.
  const previous = readExistingValid(target);
  if (previous) atomicWriteFile(target + ".bak", previous);
  atomicWriteFile(target, body);
}
