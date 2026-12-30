// Reads hub secrets passed by bin/docker-entrypoint.js over an inherited pipe FD
// so they live only in Node's heap (process.env) and never in /proc/<pid>/environ.
import fs from "node:fs";

const rawFd = process.env.SWARM_SECRET_FD;
if (rawFd) {
  delete process.env.SWARM_SECRET_FD;
  const fd = Number(rawFd);
  if (Number.isInteger(fd) && fd >= 3) {
    let text = "";
    try {
      text = fs.readFileSync(fd, "utf8");
    } finally {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
    if (text.trim()) {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") process.env[k] = v;
        }
      }
    }
  }
}
