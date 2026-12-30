// Smoke: scoped run tokens for mission workers.
// Starts nothing itself when BASE is set; otherwise spawns the server on a temp data dir with a password.
// Proves: no token -> 401; run token -> 200 on memory search/entries and artifact reads/uploads of its mission;
// run token -> 403 on other endpoints, writes, and other missions' artifacts.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PORT = Number(process.env.SMOKE_PORT || 4197);
const BASE = "http://127.0.0.1:" + PORT;
const PASSWORD = "smoke-password-" + Math.random().toString(36).slice(2);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-smoke-token-"));
let failures = 0;
function check(name, ok, extra = "") {
  console.log((ok ? "PASS " : "FAIL ") + name + (extra ? " " + extra : ""));
  if (!ok) failures++;
}

const srv = spawn(process.execPath, ["server/index.js"], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), SWARM_DATA_DIR: DATA, SWARM_FORCE_DEMO: "1", DASHBOARD_PASSWORD: PASSWORD, SWARM_PUBLIC_URL: BASE },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
srv.stdout.on("data", (d) => { log += d; });
srv.stderr.on("data", (d) => { log += d; });

async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + "/api/health"); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server did not start\n" + log);
}

async function main() {
  await waitUp();
  const login = await fetch(BASE + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  check("login", login.ok && cookie.startsWith("swarm_session="));
  const owner = (p, opts = {}) => fetch(BASE + p, { ...opts, headers: { cookie, "content-type": "application/json", ...(opts.headers || {}) } });

  const scopeId = "global";
  const item = await (await owner("/api/memory-scopes/" + scopeId + "/items", { method: "POST", body: JSON.stringify({ text: "Smoke memory entry about tracking", key: "smoke" }) })).json();
  const entryId = item.item?.id;
  check("seed memory", Boolean(scopeId && entryId), scopeId + " " + entryId);

  const created = await (await owner("/api/missions", { method: "POST", body: JSON.stringify({ goal: "smoke mission for run token" }) })).json();
  const missionId = created.mission?.id;
  check("seed mission", Boolean(missionId));

  process.env.DASHBOARD_PASSWORD = PASSWORD;
  const { mintMemoryReadToken } = await import("../store/memory-token.js");
  const token = mintMemoryReadToken({ missionId, role: "coder", kind: "worker" });
  const run = (p, opts = {}) => fetch(BASE + p, { ...opts, headers: { authorization: "Bearer " + token, ...(opts.headers || {}) } });
  const anon = (p, opts = {}) => fetch(BASE + p, opts);

  check("no token: memory search -> 401", (await anon("/api/memory-scopes/search?q=tracking")).status === 401);
  check("no token: memory entry -> 401", (await anon("/api/memory-scopes/entries/" + entryId)).status === 401);
  const s = await run("/api/memory-scopes/search?q=tracking&missionId=" + missionId + "&role=coder");
  const sj = await s.json();
  check("run token: memory search -> 200", s.status === 200, "results=" + (sj.results || []).length);
  const e = await run("/api/memory-scopes/entries/" + entryId + "?missionId=" + missionId);
  check("run token: memory entry -> 200", e.status === 200, "got " + e.status);
  // Query params cannot widen: role=supervisor in query is ignored for tokens.
  check("run token: search with role=supervisor still 200 (scoped by token)", (await run("/api/memory-scopes/search?q=tracking&role=supervisor")).status === 200);

  for (const [m, p] of [["GET", "/api/missions"], ["GET", "/api/memory-scopes"], ["GET", "/api/projects"], ["POST", "/api/memory-scopes/" + scopeId + "/items"], ["DELETE", "/api/missions/" + missionId], ["GET", "/api/memory-scopes/events"]]) {
    const r = await run(p, { method: m, headers: m === "POST" ? { "content-type": "application/json" } : {}, body: m === "POST" ? "{}" : undefined });
    check("run token: " + m + " " + p.replace(scopeId || "", ":id").replace(missionId || "", ":mid") + " -> 403", r.status === 403, "got " + r.status);
  }
  const bad = await fetch(BASE + "/api/memory-scopes/search?q=x", { headers: { authorization: "Bearer swm1.abc.def" } });
  check("forged run token -> 401", bad.status === 401);

  // Artifact upload with run token (multipart + base64 JSON)
  const fd = new FormData();
  fd.append("file", new Blob(["a,b\n1,2\n"], { type: "text/csv" }), "gaps.csv");
  fd.append("summary", "smoke csv");
  const up = await run("/api/missions/" + missionId + "/artifacts", { method: "POST", body: fd });
  const upj = await up.json();
  check("run token: multipart upload -> 201", up.status === 201, upj.artifact?.id || JSON.stringify(upj));
  const up2 = await run("/api/missions/" + missionId + "/artifacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "../..//evil<script>.md", contentBase64: Buffer.from("# hi").toString("base64"), type: "report" }) });
  const up2j = await up2.json();
  check("run token: base64 upload -> 201", up2.status === 201, up2j.artifact?.name);
  check("filename sanitized", up2j.artifact && !/[\/<>]/.test(up2j.artifact.name) && !up2j.artifact.name.startsWith("."), up2j.artifact?.name);
  const other = await (await owner("/api/missions", { method: "POST", body: JSON.stringify({ goal: "other mission" }) })).json();
  const otherId = other.mission?.id;
  const upOther = await run("/api/missions/" + otherId + "/artifacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x.txt", content: "x" }) });
  check("run token: upload to another mission -> 403", upOther.status === 403, "got " + upOther.status);

  const list = await run("/api/missions/" + missionId + "/artifacts");
  check("run token: list own artifacts -> 200", list.status === 200);
  const aid = upj.artifact?.id;
  const rd = await run("/api/artifacts/" + aid);
  const rdj = await rd.json();
  check("run token: read own artifact -> 200", rd.status === 200 && /a,b/.test(rdj.text || ""));
  const dl = await run("/api/artifacts/" + aid + "/download");
  check("download headers: attachment + nosniff", dl.status === 200 && /^attachment/.test(dl.headers.get("content-disposition") || "") && dl.headers.get("x-content-type-options") === "nosniff");

  const otherUp = await (await owner("/api/missions/" + otherId + "/artifacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "secret.txt", content: "other" }) })).json();
  const foreign = await run("/api/artifacts/" + otherUp.artifact?.id);
  check("run token: read another mission's artifact -> 403", foreign.status === 403, "got " + foreign.status);

  const html = await (await owner("/api/missions/" + missionId + "/artifacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "page.html", content: "<script>alert(1)</script>" }) })).json();
  const hd = await owner("/api/artifacts/" + html.artifact?.id + "/download?inline=1");
  check("html never inline", /^attachment/.test(hd.headers.get("content-disposition") || ""));

  const big = await run("/api/missions/" + missionId + "/artifacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "big.bin", contentBase64: Buffer.alloc(26 * 1024 * 1024).toString("base64") }) });
  check("over per-file cap -> 413", big.status === 413, "got " + big.status);
}

main().catch((e) => { failures++; console.error(e); }).finally(() => {
  srv.kill("SIGTERM");
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  console.log(failures ? "SMOKE FAILED: " + failures : "SMOKE OK");
  process.exit(failures ? 1 : 0);
});
