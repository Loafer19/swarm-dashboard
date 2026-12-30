// Attach the sync-log head to dashboard snapshot reads.
// The synchronous part of each GET handler, including serialization, runs in
// one SQLite transaction together with reading the head. If a handler awaited
// before responding, use the head from before it started: an earlier cursor can
// only cause a few duplicate invalidations, never a missed event.
import { databaseTransaction } from "../store/db.js";
import { syncHead } from "../store/sync-log.js";

export function snapshotTransaction(fn) {
  syncHead(); // ensure the sync tables exist before opening the transaction
  return databaseTransaction(fn);
}

export function attachSnapshotSeq(app) {
  for (const layer of app.router?.stack || []) {
    const route = layer.route;
    if (!route || typeof route.path !== "string" || !route.path.startsWith("/api/")) continue;
    if (route.path === "/api/events" || route.path === "/api/backup" || route.path === "/api/session") continue;
    for (const entry of route.stack) {
      if (entry.method !== "get" || entry.handle.length >= 4) continue;
      const handler = entry.handle;
      entry.handle = function snapshotHandler(req, res, next) {
        if (req.method !== "GET" && req.method !== "HEAD") return handler.call(this, req, res, next);
        const originalJson = res.json;
        let synchronous = true;
        let start;
        try {
          return snapshotTransaction(() => {
            start = syncHead();
            res.json = function snapshotJson(body) {
              res.json = originalJson;
              const stamp = () => {
                if (this.statusCode >= 200 && this.statusCode < 300 && !this.headersSent) {
                  const now = syncHead();
                  const seq = synchronous ? now : Math.min(start, now);
                  this.setHeader("X-Sync-Seq", String(seq));
                }
                return originalJson.call(this, body);
              };
              return snapshotTransaction(stamp);
            };
            if (route.path === "/api/state") {
              res.stampSnapshot = (send) => snapshotTransaction(() => {
                const now = syncHead();
                res.setHeader("X-Sync-Seq", String(synchronous ? now : Math.min(start, now)));
                return send();
              });
            }
            return handler.call(this, req, res, next);
          });
        } finally {
          synchronous = false;
        }
      };
    }
  }
}
