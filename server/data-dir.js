// Writable directory for budgets, telegram config, and dedupe state.
import fs from "node:fs";
import path from "node:path";

let cached = null;

function writable(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, ".write-probe");
  fs.writeFileSync(probe, "1");
  fs.unlinkSync(probe);
  return dir;
}

export function dataDir() {
  if (cached) return cached;
  const explicit = process.env.SWARM_DATA_DIR;
  const candidates = explicit
    ? [explicit, path.resolve("data"), "/tmp/swarm-dashboard"]
    : [path.resolve("data"), "/tmp/swarm-dashboard"];
  for (const dir of candidates) {
    try {
      cached = writable(dir);
      if (explicit && path.resolve(dir) !== path.resolve(explicit)) {
        console.warn("swarm-dashboard: SWARM_DATA_DIR is not writable, using " + cached);
      }
      return cached;
    } catch {
      /* try the next candidate */
    }
  }
  cached = "/tmp/swarm-dashboard";
  fs.mkdirSync(cached, { recursive: true });
  return cached;
}

export function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir(), name), "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(name, value) {
  const target = path.join(dataDir(), name);
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, target);
}
