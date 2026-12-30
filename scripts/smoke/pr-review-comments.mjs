#!/usr/bin/env node
// PR review comments smoke: signed triggers, opt-in, redaction, dedupe, restart, failures.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-pr-comments-"));
const stateFile = path.join(tmp, "gh-state.json");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(stateFile, JSON.stringify({ comments: [], calls: [], failures: 0, loseResponse: false }));
fs.writeFileSync(path.join(bin, "gh"), "#!/usr/bin/env node\nconst fs = require(\"fs\");\nconst file = " + JSON.stringify(stateFile) + ";\nconst st = JSON.parse(fs.readFileSync(file, \"utf8\"));\nconst args = process.argv.slice(2);\nconst save = () => { const t = file + \".tmp\"; fs.writeFileSync(t, JSON.stringify(st)); fs.renameSync(t, file); };\nif (args[0] === \"api\" && args[1] === \"user\") { console.log(\"hub-user\"); process.exit(0); }\nconst method = args[2], endpoint = args[3] || \"\";\nst.calls.push({ method, endpoint });\nif (st.failures > 0) {\n  st.failures--; save();\n  console.error(\"HTTP 502 fake-secret-value-123456\");\n  process.exit(1);\n}\nconst m = endpoint.match(/^repos\\/owner\\/repo\\/issues\\/(?:(\\d+)\\/comments|comments\\/(\\d+))/);\nif (!m) { save(); console.error(\"HTTP 404\"); process.exit(1); }\nconst input = () => JSON.parse(fs.readFileSync(0, \"utf8\"));\nif (method === \"GET\") {\n  save(); console.log(JSON.stringify(st.comments.filter((c) => c.pr === Number(m[1]))));\n} else if (method === \"POST\") {\n  const c = { id: st.comments.length + 1, pr: Number(m[1]), body: input().body, user: { login: \"hub-user\" } };\n  st.comments.push(c);\n  const lost = st.loseResponse; st.loseResponse = false; save();\n  if (lost) { console.error(\"HTTP 504\"); process.exit(1); }\n  console.log(JSON.stringify(c));\n} else if (method === \"PATCH\") {\n  const c = st.comments.find((x) => x.id === Number(m[2]));\n  if (!c) { save(); console.error(\"HTTP 404\"); process.exit(1); }\n  c.body = input().body; save(); console.log(JSON.stringify(c));\n} else if (method === \"DELETE\") {\n  const id = Number(m[2]);\n  const before = st.comments.length;\n  st.comments = st.comments.filter((x) => x.id !== id);\n  save();\n  if (st.comments.length === before) { console.error(\"HTTP 404\"); process.exit(1); }\n  console.log(\"{}\");\n} else { save(); process.exit(1); }\n", { mode: 0o755 });

process.env.SWARM_DATA_DIR = path.join(tmp, "data");
process.env.GH_STUB_STATE = stateFile;
process.env.PATH = bin + path.delimiter + process.env.PATH;
process.env.TEST_SECRET_TOKEN = "fake-secret-value-123456";
process.env.TEST_PLAIN_VALUE = "ordinary-env-content";
process.env.SWARM_PUBLIC_URL = "https://swarm.example.test";

const { openDatabase } = await import("../../server/store/db.js");
const { createTriggers } = await import("../../server/store/triggers.js");
const { renderComment, redactPublic, markerFor } = await import("../../server/store/pr-review-comments.js");

const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
const mutate = (fn) => { const s = state(); fn(s); fs.writeFileSync(stateFile + ".main.tmp", JSON.stringify(s)); fs.renameSync(stateFile + ".main.tmp", stateFile); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const comments = (pr) => state().comments.filter((c) => c.pr === pr);
async function until(fn, label) {
  for (let i = 0; i < 240; i++) {
    if (fn()) return;
    await sleep(25);
  }
  throw new Error("timeout: " + label + "\n" + JSON.stringify(state(), null, 2).replace(/\n/g, "\n"));
}

const logs = [];
const realWarn = console.warn;
let engine = null;
try {
  const db = openDatabase();
  const missionsMap = new Map();
  const missions = {
    create(p) {
      const m = { id: "msn_test_" + (missionsMap.size + 1), status: "running", workers: [], ...p };
      missionsMap.set(m.id, m);
      return m;
    },
    get(id) {
      const m = missionsMap.get(id);
      if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
      return m;
    },
    list() { return [...missionsMap.values()]; },
  };
  const projects = { get(id) {
    if (id !== "proj") throw new Error("unknown project");
    return { id, repos: [{ slug: "owner/repo", path: "/data/repos/repo" }], agentEnv: { CUSTOM: "project-private-value" } };
  } };
  const memory = { listCommentNodes: () => [{ id: "local", name: "Local (Hub)", hostname: "hub-machine" }, { id: "node-x", name: "workstation-x", hostname: "workstation-x" }] };
  const boot = () => {
    engine = createTriggers({ memory, missions, projects, tickMs: 60000 });
    engine.boot();
  };
  const restart = () => { engine.stop(); boot(); };
  boot();
  console.warn = (...a) => logs.push(a.join(" "));

  const make = (extra = {}, concurrency = "allow") => engine.create({
    name: "review", kind: "webhook", concurrency,
    webhook: { filter: { headerEvent: "pull_request" }, ...extra },
    target: { type: "mission", missionTemplate: { goal: "Review PR", projectId: "proj" } },
  });
  let delivery = 0;
  const send = (t, pr, { repo = "owner/repo", action = "opened", id = "d" + (++delivery), bad = false } = {}) => {
    const rawBody = Buffer.from(JSON.stringify({ action, number: pr, repository: { full_name: repo }, pull_request: { number: pr } }));
    const sig = crypto.createHmac("sha256", t.webhook.secret).update(rawBody).digest("hex");
    return engine.handleWebhook(t.id, { rawBody, headers: {
      "x-github-event": "pull_request", "x-github-delivery": id,
      "x-hub-signature-256": "sha256=" + (bad ? "0".repeat(64) : sig),
    } });
  };
  const finish = (run, status, extra = {}) => Object.assign(missions.get(run.run.missionId), { status, ...extra });

  const off = make();
  assert.equal(off.webhook.githubComments, false);
  send(off, 1);

  const t = make({ githubComments: true, rateLimitPerMin: 600 });
  assert.throws(() => send(t, 2, { bad: true }), /signature/);
  send(t, 3, { repo: "attacker/repo" });

  const first = send(t, 2, { id: "same-delivery" });
  await until(() => comments(2).length === 1, "start comment");
  assert.match(comments(2)[0].body, /^🔍 Рев'ю почалось/);
  assert.ok(comments(2)[0].body.includes("https://swarm.example.test/?view=missions&mission=" + first.run.missionId));
  assert.equal(engine.update(t.id, { webhook: { filter: t.webhook.filter } }).webhook.githubComments, true);
  await sleep(200);

  finish(first, "done", {
    summary: "PR #2: Request changes. Blockers: server/app.js:12 — проблема",
    result: "Request changes",
    workers: [{ role: "reviewer", status: "succeeded", output: [
      "Request changes", "", "Blockers:",
      "- server/app.js:12 — @someone бачить fake-secret-value-123456 ordinary-env-content project-private-value",
      "- /data/repos/repo/a.js:4 — http://127.0.0.1:3000 workstation-x", "",
      "Non-blocking:", "- none",
    ].join("\n") }],
  });
  restart();
  await until(() => /Вердикт/.test(comments(2)[0].body), "final comment");
  const final = comments(2)[0].body;
  assert.match(final, /Request changes/);
  assert.match(final, /server\/app\.js:12/);
  for (const leak of ["fake-secret-value-123456", "ordinary-env-content", "project-private-value", "/data/repos", "127.0.0.1", "workstation-x", "@someone"]) {
    assert.ok(!final.includes(leak), "leaked " + leak + ": " + final);
  }
  await sleep(200);

  send(t, 2, { id: "same-delivery" });
  await sleep(100);
  assert.equal(comments(2)[0].body, final);

  // Recover the existing comment by its marker when the stored id is missing.
  const stored = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='pr_review_comments'").get().value);
  stored.records["owner/repo#2"].commentId = null;
  db.prepare("UPDATE meta SET value=? WHERE key='pr_review_comments'").run(JSON.stringify(stored));
  const again = send(t, 2, { action: "reopened" });
  await until(() => /повторно/.test(comments(2)[0].body), "re-review start");
  await sleep(100);
  finish(again, "done", { summary: "Completed automatically: PR https://github.com/owner/repo/pull/2 is ready", workers: [{ role: "reviewer", status: "succeeded", output: "Approve\n\nLooks good." }] });
  restart();
  await until(() => /Схвалено/.test(comments(2)[0].body), "re-review final");
  assert.equal(comments(2).length, 1);

  let n = 10;
  for (const [status, re] of [["failed", /помилкою/], ["stopped", /зупинено/], ["budget_stopped", /бюджету/]]) {
    const pr = n++;
    const r = send(t, pr);
    await until(() => comments(pr).length === 1, status + " start");
    await sleep(100);
    finish(r, status, { error: "failed fake-secret-value-123456" });
    restart();
    await until(() => re.test(comments(pr)[0].body), status);
    assert.ok(!comments(pr)[0].body.includes("fake-secret-value-123456"));
    assert.equal(comments(pr).length, 1);
  }

  const q = make({ githubComments: true, rateLimitPerMin: 600 }, "queue");
  const q1 = send(q, 20);
  assert.equal(send(q, 21).status, "queued");
  await until(() => comments(20).length === 1, "queue first");
  assert.equal(comments(21).length, 0);
  finish(q1, "stopped");
  engine.onInternalEvent("mission.completed", { mission: missions.get(q1.run.missionId) });
  await until(() => comments(21).length === 1, "queued start");

  const sk = make({ githubComments: true, rateLimitPerMin: 600 }, "skip");
  send(sk, 30);
  await until(() => comments(30).length === 1, "skip first");
  assert.equal(send(sk, 31).status, "skipped");
  await until(() => /пропущено/.test(comments(31)[0]?.body || ""), "skipped comment");

  // A later skipped delivery for a PR whose review already finished must keep the verdict.
  const sk2 = make({ githubComments: true, rateLimitPerMin: 600 }, "skip");
  const done7 = send(sk2, 70);
  await until(() => comments(70).length === 1, "skip-keep start");
  finish(done7, "done", { summary: "PR #70: Request changes.", workers: [{ role: "reviewer", status: "succeeded", output: "Request changes\n\nBlockers:\n- a.js:1" }] });
  await until(() => /Потрібні зміни/.test(comments(70)[0].body), "skip-keep verdict");
  const verdict70 = comments(70)[0].body;
  const busy = send(sk2, 71);
  assert.equal(busy.status, "fired");
  assert.equal(send(sk2, 70, { action: "synchronize" }).status, "skipped");
  await sleep(300);
  assert.equal(comments(70)[0].body, verdict70, "skip after verdict keeps the verdict comment");
  // closed/labeled deliveries do not restart the comment.
  finish(busy, "done", { summary: "Approve" });
  assert.equal(send(sk2, 70, { action: "closed" }).status, "fired");
  await sleep(300);
  assert.equal(comments(70)[0].body, verdict70, "closed delivery leaves the verdict comment");
  assert.equal(comments(70).length, 1);

  // An ambiguous POST must not create a duplicate on retry.
  await sleep(200);
  mutate((s) => { s.loseResponse = true; });
  send(t, 40);
  await until(() => comments(40).length === 1, "ambiguous post");
  await sleep(1500);
  assert.equal(comments(40).length, 1);

  mutate((s) => { s.failures = 100; });
  const bad = send(t, 41);
  assert.equal(bad.status, "fired");
  await until(() => logs.filter((l) => l.includes("GitHub request failed")).length >= 4, "github failures");
  assert.equal(missions.get(bad.run.missionId).status, "running");

  assert.equal(comments(1).length, 0);
  assert.equal(comments(3).length, 0);
  assert.ok(!logs.join("\n").includes("fake-secret-value-123456"));
  assert.ok(state().calls.every((c) => c.endpoint.startsWith("repos/owner/repo/")));

  const ctx = { env: { SWARM_PUBLIC_URL: "https://swarm.example.test" }, hosts: ["workstation-x"] };
  const long = renderComment({ repo: "owner/repo", number: 5, missionId: "msn_x" },
    { workers: [{ role: "reviewer", status: "succeeded", output: "Request changes\nBlockers:\n" + Array.from({ length: 30 }, (_, i) => "- src/a.js:" + i + " " + "текст ".repeat(200)).join("\n") }] },
    "done", ctx);
  assert.ok(long.length <= 6000);
  assert.ok(long.endsWith(markerFor("owner/repo", 5)));
  assert.equal(redactPublic("src/a.js:12 і README.md", ctx), "src/a.js:12 і README.md");
  console.log("pr-review-comments smoke: ok");
} catch (e) {
  console.error(logs.join("\n"));
  throw e;
} finally {
  console.warn = realWarn;
  engine?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
