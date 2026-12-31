// Fixture checks for client -> route links. Run: node scripts/map-fixtures/run.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clientCalls, matchRoute } from "../map-links.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const routes = fs.readFileSync(path.join(dir, "routes.txt"), "utf8").trim().split("\n").map((l) => { const [method, p] = l.split(" "); return { method, path: p, file: "routes" }; });
const src = fs.readFileSync(path.join(dir, "client.jsx"), "utf8");
const { calls, unresolved } = clientCalls(src, "client.jsx");
const got = new Map();
for (const c of calls) {
  const m = matchRoute(routes, c.method, c.pattern);
  const key = src.slice(0, c.line ? 0 : 0);
  got.set(c.line, m.route ? m.route.method + " " + m.route.path : m.ambiguous ? "ambiguous" : "no route for " + c.method + " " + c.pattern);
}
for (const u of unresolved) got.set(u.line, "unresolved: " + u.reason);
const line = (needle) => src.split("\n").findIndex((l) => l.includes(needle)) + 1;
const expect = [
  ["function a(", "POST /api/tasks/:id/stop", "concatenated stop is not retry"],
  ["function b(", "POST /api/tasks/:id/retry", "concatenated retry"],
  ["function c(", "POST /api/missions/:id/approve", "concatenated approve keeps its suffix"],
  ["function d(", "PUT /api/triggers/settings", "static sibling wins over :param"],
  ["function e(", "PUT /api/triggers/:id", "dynamic segment maps to :param"],
  ["function f(", "GET /api/memory-scopes/search", "static search wins over :id"],
  ["function g(", "POST /api/missions/:id/nudge", "template literal"],
  ["function h(", "POST /api/topologies/:id/clone", "template literal with encodeURIComponent"],
  ["function i(", "DELETE /api/roles/:id", "method selects the route"],
  ["function j(", "ambiguous", "dynamic action segment is not guessed"],
  ["function k(", "unresolved: HTTP method not a literal", "non-literal method is unresolved"],
];
let fail = 0;
for (const [needle, want, why] of expect) {
  const ln = line(needle);
  const have = got.get(ln) || "nothing";
  const ok = have === want || (want === "ambiguous" && have === "ambiguous");
  if (!ok) fail++;
  console.log((ok ? "ok   " : "FAIL ") + why + ": " + have + (ok ? "" : " (expected " + want + ")"));
}
// method mismatch: DELETE on a path that only has GET/PUT
const mm = matchRoute(routes, "DELETE", "/api/triggers/*");
const mmOk = mm.none === true;
if (!mmOk) fail++;
console.log((mmOk ? "ok   " : "FAIL ") + "method mismatch is not linked");
process.exitCode = fail ? 1 : 0;
