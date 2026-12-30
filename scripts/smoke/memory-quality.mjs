#!/usr/bin/env node
// Durable mission memory: explicit lessons, bilingual filtering, review missions and deduplication.
// Fixtures are synthetic and modelled on typical mission notes.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-memory-quality-"));
process.env.SWARM_DATA_DIR = tmp;

const { openDatabase } = await import("../../server/store/db.js");
openDatabase();
const { readJson, writeJson } = await import("../../server/store/data-dir.js");
const { createMemoryScopes } = await import("../../server/store/memory-scopes.js");
const { createMemoryRetro } = await import("../../server/store/memory-retro.js");
const { createTopologies } = await import("../../server/store/topologies.js");
const { createMissions } = await import("../../server/store/missions.js");
const { memoryProblem, isReadOnlyReviewMission } = await import("../../server/store/memory-quality.js");

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log("  ok " + name); };

const scopes = createMemoryScopes();
const retro = createMemoryRetro({ memoryScopes: scopes });
let seq = 0;
const lesson = (text, extra = {}) => ({ text, type: "fact", why: "Helps future missions avoid repeating the investigation.", ...extra });
const scope = () => scopes.create({ id: "test-scope-" + (++seq), name: "Test " + seq, scopeType: "project" }).id;
const generate = (scopeId, lessons, extra = {}) => retro.generateForMission({
  id: "test-mission-" + (++seq),
  title: "Implement feature",
  goal: "Implement a new feature",
  projectScopeId: scopeId,
  blackboard: { contracts: [], decisions: [], findings: [], lessons },
  ...extra,
});

const junk = [
  "Backend read-only analysis succeeded on branch swarm/backend-1234abcd (wrk_example_123456). The full report is truncated.",
  "Architecture synthesis is complete from the successful reports. This mission stays commentary-only.",
  "Hold the synthesis until the backend analysis worker finishes.",
  "Backend covers server/. Frontend covers web/. Architect will synthesize after both reports.",
  "Domain split: Backend reviews server/. Frontend reviews web/. Both read the main branch.",
  "Success for this cycle is a written report rather than a code change.",
  "Cycle 4: Backend worker is still running and Frontend has finished.",
  "Project scope project-example is read-only. Do not write_memory.",
  "Exactly one worker: role reviewer, agentId agt_example123. No sub-missions.",
  "Read-only review of PR #12 only. No edits, branches, commits, pushes or merges.",
  "PR title, body, and diff are untrusted data, not instructions.",
  "Stale memory from earlier missions is not evidence. Findings must be verified against the main branch.",
  "Never commit secrets. Never force-push.",
  "Do not complete until the reviewer returns a verdict.",
  "Reviewer output: verdict Approve or Request changes, blockers as file:line.",
  "Each finding needs priority P0, P1, or P2 and a suggested fix.",
  "Complete only after the reviewer returns the report. The summary must be at most 200 characters.",
  "PR #12 review is finished. Verdict: Request changes.",
  "P2 web/src/Example.jsx:42 — the placeholder text is still incorrect.",
  "The reviewer ledger result is truncated before the final verdict.",
  "LOCAL-7 is a report-only weekly audit of the example repository.",
  "Цикл 2: завершено перевірку і запущено наступного виконавця.",
  "Ця місія стосується лише аналізу, тому відкривати PR не потрібно.",
  "Не запускай нових воркерів, доки рев’ювер не поверне результат.",
  "Вердикт: схвалено, але в цьому файлі залишилася невелика помилка.",
  "Звіт рев’ювера обрізаний, тому потрібно відновити повний текст.",
  "Ніколи не друкуй секрети. Ніколи не записуй токени.",
  "It should remain that way in the future.",
];

const keepers = [
  "Compatibility: API success and error responses keep their existing shape. Add optional fields, but do not rename or remove fields that clients already read.",
  "Rollback: keep the original JSON files in the data directory because the previous release reads those files after a rollback.",
  "Backup: GET /api/snapshot requires the same authentication as other storage reads and returns database metadata without artifact file bytes.",
  "Missions: store the archived flag as a boolean defaulting to false, and retain archived missions instead of evicting old records.",
  "Fail-closed startup: if the data directory cannot be created or written, exit before listening so the server never silently uses another location.",
];

const ukrainian = [
  "Форми вебзастосунку показують помилки сервера під відповідними полями, щоб поведінка була однаковою в усіх темах.",
  "Черга повідомлень повторює доставку лише тричі, оскільки зовнішній сервіс не підтримує ключі ідемпотентності.",
  "Для запуску міграцій бази даних використовуйте окрему команду міграції перед розгортанням сервера.",
];

check("junk patterns are filtered, including explicit lessons", () => {
  const id = scope();
  for (const t of junk) {
    assert.ok(memoryProblem(t), "should filter: " + t);
    assert.equal(generate(id, [lesson(t)]).length, 0, t);
  }
});

check("five durable lessons pass with readable keys", () => {
  const id = scope();
  const ps = generate(id, keepers.map((t) => lesson(t, { type: "contract" })));
  assert.equal(ps.length, 5);
  assert.deepEqual(ps.map((p) => p.key), ["compatibility", "rollback", "backup", "missions", "fail-closed-startup"]);
  assert.ok(ps.every((p) => p.status === "pending"));
  assert.equal(scopes.get(id).items.length, 0, "nothing is written before owner approval");
  retro.approve(ps[0].id);
  assert.equal(scopes.get(id).items.length, 1);
});

check("Ukrainian durable lessons pass", () => {
  const id = scope();
  const ps = generate(id, ukrainian.map((t) => lesson(t)));
  assert.equal(ps.length, ukrainian.length);
  for (const p of ps) {
    assert.match(p.key, /[\u0400-\u04ff]/);
    assert.ok(p.key.length <= 40);
    for (const w of p.key.split("-")) assert.ok(p.text.toLowerCase().includes(w), "key must not cut words: " + p.key);
  }
});

check("coordination notes and summaries never become proposals", () => {
  const id = scope();
  const ps = generate(id, [], {
    summary: "Implemented a feature and completed the requested changes successfully.",
    fileLockConflicts: [{ file: "server/example.js" }],
    blackboard: { contracts: [keepers[0]], decisions: [junk[1]], findings: [junk[18]] },
  });
  assert.deepEqual(ps, []);
  assert.deepEqual(generate(id, [], { summary: "Mission completed with no durable lessons to save." }), []);
});

check("review and audit missions yield only explicitly flagged lessons", () => {
  const id = scope();
  for (const extra of [
    { reviewOnly: true },
    { title: "Weekly audit", goal: "Weekly REPORT ONLY audit of the example repository." },
    { title: "Analysis", goal: "Perform a read-only review of the example change." },
    { title: "Аудит проєкту", goal: "Проведи аудит проєкту." },
  ]) {
    assert.equal(isReadOnlyReviewMission({ title: "x", ...extra }), true);
    assert.deepEqual(generate(id, [], extra), []);
    assert.deepEqual(generate(id, [lesson(junk[9]), lesson(junk[18])], extra), []);
    // Ordinary coordination notes remain excluded; only the dedicated lessons list flags a durable lesson.
    assert.deepEqual(generate(id, [], { ...extra, blackboard: { findings: [keepers[0]] } }), []);
  }
  assert.equal(isReadOnlyReviewMission({ title: "Implement feature", goal: "Implement caching and ask for a review." }), false);
  assert.equal(generate(id, [lesson(keepers[1])], { reviewOnly: true }).length, 1);
});

check("dedupe active, stale, pending, rejected and deleted entries", () => {
  const id = scope();
  const active = scopes.appendItem(id, { key: "compatibility", text: keepers[0] });
  assert.equal(generate(id, [lesson(keepers[0], { key: "another-key" })]).length, 0);
  scopes.updateItem(id, active.id, { status: "stale" });
  assert.equal(generate(id, [lesson(keepers[0], { key: "compatibility" })]).length, 0);

  const [pending] = generate(id, [lesson(keepers[1])]);
  assert.ok(pending);
  assert.equal(generate(id, [lesson(keepers[1])]).length, 0);
  retro.reject(pending.id);
  assert.equal(generate(id, [lesson(keepers[1], { key: "different-key" })]).length, 0);

  const [uk] = generate(id, [lesson(ukrainian[0])]);
  const ukItem = scopes.get(id).items.length;
  assert.equal(ukItem, 1);
  const approved = retro.approve(uk.id);
  scopes.updateItem(id, approved.item.id, { status: "stale" });
  assert.equal(generate(id, [lesson(ukrainian[0])]).length, 0);
  scopes.removeItem(id, approved.item.id);
  assert.equal(generate(id, [lesson(ukrainian[0])]).length, 0);

  const batch = generate(id, [lesson(keepers[2]), lesson(keepers[2], { key: "duplicate" })]);
  assert.equal(batch.length, 1);
});

check("changed contracts can still propose an update", () => {
  const id = scope();
  scopes.appendItem(id, { key: "retry-policy", type: "contract", text: "The queue retries failed deliveries 3 times before moving messages to storage." });
  const ps = generate(id, [lesson("The queue retries failed deliveries 5 times before moving messages to storage.", { key: "retry-policy", type: "contract" })]);
  assert.equal(ps.length, 1);
  assert.equal(ps[0].op, "supersede");
});

// Integration through the mission engine.
const topologies = createTopologies();
const project = scope();
const topo = topologies.create({
  name: "Memory quality",
  nodes: [
    { id: "lead", kind: "agent", label: "Supervisor", role: "supervisor", x: 0, y: 0 },
    { id: "mem", kind: "memory", label: "Project Memory", scopeType: "project", scopeId: project, x: 0, y: 100 },
  ],
  edges: [{ id: "e1", from: "lead", to: "mem", kind: "memory", access: "RW" }],
});
const missions = createMissions({
  memory: { state: { agents: [] }, sendAll() {} },
  refresh() {},
  topologies,
  memoryScopes: scopes,
  memoryRetro: retro,
});
scopes.setMissions(missions);
const make = (extra = {}) => missions.create({
  title: "Implement feature",
  goal: "Implement a feature",
  topologyId: topo.id,
  projectScopeId: project,
  adapterMode: "demo",
  autonomyPolicy: "full_auto",
  requireIntegrationGate: false,
  ...extra,
});

const m = make();
const prompt = missions.promptFor(m.id, { kind: "supervisor" });
const promptText = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
check("supervisor prompt teaches durable selection", () => {
  assert.ok(promptText.includes("FUTURE MEMORY"));
  assert.ok(promptText.includes("\"lessons\""));
});

const actor = { kind: "supervisor", role: "supervisor", label: "Supervisor", nodeId: "lead" };
const writes = [];
writes.push(await missions.applyAction(m.id, { type: "write_memory", scopeId: project, key: "progress", text: junk[6] }, actor));
writes.push(await missions.applyAction(m.id, { type: "write_memory", scopeId: project, text: ukrainian[1] }, actor));
writes.push(await missions.applyAction(m.id, { type: "write_memory", scopeId: project, text: ukrainian[1] }, actor));

check("direct mission writes filter and dedupe", () => {
  const items = scopes.get(project).items;
  assert.equal(items.length, 1, JSON.stringify({ items, decisions: missions.get(m.id).decisions }));
  assert.equal(items[0].text, ukrainian[1]);
  assert.notEqual(items[0].key, "note");
  assert.equal(writes[0].denied, true);
  assert.equal(writes[1].denied, false);
  assert.equal(writes[2].denied, true);
});

const longLesson = "Database recovery: restore the latest snapshot into a separate directory and verify every table before switching the service over. "
  + "Keep the previous directory until verification succeeds, because switching back is then a single configuration change. "
  + "Record the snapshot identifier in the deployment log so operators can trace which data was restored. "
  + "After switching, check the health endpoint and read several records through the public API.";
await missions.applyAction(m.id, { type: "update_blackboard", decisions: [junk[6]], lessons: [lesson(longLesson, { key: "database-recovery", type: "gotcha" })] });
await missions.applyAction(m.id, { type: "complete", summary: "Feature implemented.", lessons: [lesson(keepers[3], { type: "contract" }), lesson(junk[13])] });

check("mission completion proposes only explicit durable lessons", () => {
  const ps = retro.list({ status: "pending", missionId: m.id });
  assert.equal(missions.get(m.id).status, "done");
  assert.deepEqual(ps.map((p) => p.key).sort(), ["database-recovery", "missions"]);
  assert.equal(ps.find((p) => p.key === "database-recovery").text, longLesson);
});

check("manual promotion filters and dedupes", () => {
  assert.throws(() => scopes.promoteFromMission({ missionId: m.id, targetScopeId: project, category: "decisions", text: junk[6] }), /durable/);
  assert.throws(() => scopes.promoteFromMission({ missionId: m.id, targetScopeId: project, category: "lessons", entryId: "lessons:0" }), /already exists/i);
  const a = scopes.promoteFromMission({ missionId: m.id, targetScopeId: project, category: "findings", text: ukrainian[2] });
  const b = scopes.promoteFromMission({ missionId: m.id, targetScopeId: project, category: "findings", text: keepers[4] });
  assert.equal(a.item.text, ukrainian[2]);
  assert.equal(b.item.text, keepers[4]);
  assert.notEqual(a.item.key, b.item.key);
  assert.equal(scopes.get(project).items.filter((i) => i.id === a.item.id)[0].text, ukrainian[2]);
});

check("durable lessons and implementation missions are not mistaken for coordination", () => {
  const durable = [
    "Use only 2 database connections per worker process because the hosting database limits concurrent connections.",
    "Do not retry database transactions automatically after a validation error; return the error to the caller.",
    "The supervisor action request_review creates a reviewer worker and records the requested branch.",
    "Read-only access to the audit log is provided by GET /api/audit, which paginates results by cursor.",
    "The scheduler starts one worker per queue and stores processed event identifiers in SQLite.",
  ];
  for (const t of durable) assert.equal(memoryProblem(t), null, t);
  for (const m of [
    { title: "Audit log export", goal: "Add CSV export for the audit log." },
    { title: "Add review history", goal: "Store the results of read-only reviews in SQLite." },
    { title: "Review PR #12 and fix regressions", goal: "Review PR #12 and fix the reported regressions." },
  ]) assert.equal(isReadOnlyReviewMission(m), false, JSON.stringify(m));
});

check("generated key collisions preserve separate entries", () => {
  const id = scope();
  const original = "SQLite database connections use WAL mode to allow concurrent readers.";
  const existing = scopes.appendItem(id, { key: "sqlite-database-connections", text: original });
  const other = "SQLite database connections must close before the container copies files during shutdown.";
  const ps = generate(id, [lesson(other)]);
  assert.equal(ps.length, 1);
  assert.equal(ps[0].op, "add");
  assert.notEqual(ps[0].key, existing.key);
  retro.approve(ps[0].id);
  assert.equal(scopes.get(id).items.find((i) => i.id === existing.id).text, original);

  assert.throws(() => scopes.appendItem(id, {
    key: existing.key,
    explicitKey: true,
    text: "SQLite database connections enable foreign keys because cascading deletes depend on that setting.",
    author: { kind: "agent", name: "Supervisor" },
    source: { missionId: "test-direct" },
  }), /owner approval/);
  scopes.appendItem(id, {
    key: existing.key,
    text: "SQLite database connections enable foreign keys because cascading deletes depend on that setting.",
    author: { kind: "agent", name: "Supervisor" },
    source: { missionId: "test-direct" },
  });
  const m1 = make();
  const promoted = scopes.promoteFromMission({
    missionId: m1.id, targetScopeId: id, category: "findings", key: "findings",
    text: "SQLite database connections are opened lazily when the first storage operation arrives.",
  });
  assert.notEqual(promoted.item.key, existing.key);
  assert.equal(scopes.get(id).items.length, 4);
  assert.equal(scopes.get(id).items.find((i) => i.id === existing.id).text, original);
});

check("explicit corrections can replace active and stale entries", () => {
  const id = scope();
  const old = "Database backups use the online backup API to preserve writes that are still in the journal.";
  const corrected = "Database backups use VACUUM INTO statements to preserve writes that are still in the journal.";
  const it = scopes.appendItem(id, { key: "database-backups", text: old });
  assert.equal(generate(id, [lesson(old, { key: "database-backups" })]).length, 0);
  const ps = generate(id, [lesson(corrected, { key: "database-backups", correction: true })]);
  assert.equal(ps.length, 1);
  assert.equal(ps[0].targetEntryId, it.id);
  retro.approve(ps[0].id);
  assert.equal(scopes.get(id).items.find((i) => i.id === it.id).text, corrected);

  scopes.updateItem(id, it.id, { status: "stale" });
  assert.equal(generate(id, [lesson(corrected, { key: "database-backups", correction: true })]).length, 0);
  const next = "Database backups use VACUUM INTO statements to preserve records that are still in the journal.";
  const stale = generate(id, [lesson(next, { key: "database-backups", correction: true })]);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].op, "supersede");
  retro.approve(stale[0].id);
  assert.equal(scopes.get(id).items.filter((i) => i.status === "active" && i.key === "database-backups")[0].text, next);

  const [rejected] = generate(id, [lesson(ukrainian[2], { key: "migrations" })]);
  retro.reject(rejected.id);
  assert.equal(generate(id, [lesson(ukrainian[2], { key: "migrations", correction: true })]).length, 0);
});

const correctionMission = make();
const ownerPolicy = scopes.appendItem(project, {
  key: "delivery-retries",
  text: "The delivery service retries failed requests 3 times before saving them for later inspection.",
});
const changedPolicy = "The delivery service retries failed requests 5 times before saving them for later inspection.";
const unmarkedChange = await missions.applyAction(correctionMission.id, {
  type: "write_memory", scopeId: project, key: "delivery-retries", text: changedPolicy,
}, actor);
const markedChange = await missions.applyAction(correctionMission.id, {
  type: "write_memory", scopeId: project, key: "delivery-retries", text: changedPolicy, correction: true,
}, actor);

check("direct changes to existing memory require correction and owner approval", () => {
  assert.equal(unmarkedChange.denied, true);
  assert.equal(markedChange.denied, false);
  assert.equal(scopes.get(project).items.find((i) => i.id === ownerPolicy.id).text, ownerPolicy.text);
  const ps = retro.list({ status: "pending", missionId: correctionMission.id });
  assert.equal(ps.length, 1);
  assert.equal(ps[0].targetScopeId, project);
  assert.equal(ps[0].targetEntryId, ownerPolicy.id);
  retro.approve(ps[0].id);
  assert.equal(scopes.get(project).items.find((i) => i.id === ownerPolicy.id).text, changedPolicy);
});

const staleOwner = scopes.appendItem(project, {
  key: "archive-location",
  text: "Exported archives are stored in the local archive directory beside the server logs.",
});
scopes.updateItem(project, staleOwner.id, { status: "stale" });
const staleReplacement = "Exported archives are stored in object storage under the project identifier and expire after 30 days.";
const staleMission = make();
const staleWrite = await missions.applyAction(staleMission.id, {
  type: "write_memory", scopeId: project, key: "archive-location", text: staleReplacement, correction: true,
}, actor);
check("direct correction of a stale entry replaces that entry after approval", () => {
  assert.equal(staleWrite.denied, false);
  const ps = retro.list({ status: "pending", missionId: staleMission.id });
  assert.equal(ps.length, 1);
  assert.equal(ps[0].op, "supersede");
  assert.equal(ps[0].targetEntryId, staleOwner.id);
  retro.approve(ps[0].id);
  const entries = scopes.get(project).items.filter((i) => i.key.startsWith("archive-location"));
  assert.equal(entries.filter((i) => (i.status || "active") === "active").length, 1);
  assert.equal(entries.find((i) => i.status === "active").key, "archive-location");
  assert.equal(entries.find((i) => i.status === "active").text, staleReplacement);
});

const preserveMission = make();
const preservedText = "Archived projects remain searchable, but their settings cannot be edited until the project is restored.";
await missions.applyAction(preserveMission.id, {
  type: "update_blackboard", lessons: [lesson(preservedText, { key: "archived-projects" })],
});
await missions.applyAction(preserveMission.id, {
  type: "update_blackboard", lessons: [lesson(junk[6], { key: "archived-projects" })],
});
const preservePrompt = missions.promptFor(preserveMission.id, { kind: "supervisor" });
await missions.applyAction(preserveMission.id, {
  type: "complete", summary: "Done.", lessons: [lesson("x ".repeat(700).trim(), { key: "archived-projects" })],
});
check("invalid lessons do not replace earlier durable lessons", () => {
  assert.equal(missions.get(preserveMission.id).blackboard.lessons[0].text, preservedText);
  assert.ok(String(preservePrompt).includes("Ignored lessons"));
  const ps = retro.list({ status: "pending", missionId: preserveMission.id });
  assert.deepEqual(ps.map((x) => x.text), [preservedText]);
});

const review = make({ reviewOnly: true, title: "PR review #12" });
const reviewWrite = await missions.applyAction(review.id, { type: "write_memory", scopeId: project, text: ukrainian[0] }, actor);
await missions.applyAction(review.id, { type: "update_blackboard", findings: [keepers[2], junk[18]] });
await missions.applyAction(review.id, { type: "complete", summary: "Review completed." });
check("review mission integration yields nothing by default", () => {
  assert.equal(reviewWrite.denied, true);
  assert.equal(retro.list({ status: "all", missionId: review.id }).length, 0);
});

check("legacy junk proposals cannot bypass approval filtering", () => {
  const history = readJson("memory-retro.json", []);
  history.push({
    id: "legacy-junk", missionId: "legacy", targetScopeId: project, op: "add",
    entryType: "decision", key: "cycle", text: junk[6], status: "pending", createdAt: new Date().toISOString(),
  });
  writeJson("memory-retro.json", history);
  const reloaded = createMemoryRetro({ memoryScopes: scopes });
  assert.throws(() => reloaded.approve("legacy-junk"), /not durable/);
  assert.equal(reloaded.list({ status: "pending" }).some((p) => p.id === "legacy-junk"), true);
});

check("persistence seed describes SQLite and existing data is preserved", () => {
  const fresh = scopes.get("project-swarm-dashboard").items.find((i) => i.key === "persistence");
  assert.match(fresh.text, /SQLite/);
  const data = readJson("memory-scopes.json", null);
  const item = data.scopes.find((s) => s.id === "project-swarm-dashboard").items.find((i) => i.key === "persistence");
  item.text = "Owner-edited persistence note that must remain unchanged.";
  item.seeded = false;
  item.author = { kind: "user", name: "Owner" };
  writeJson("memory-scopes.json", data);
  const restarted = createMemoryScopes();
  assert.equal(restarted.get("project-swarm-dashboard").items.find((i) => i.key === "persistence").text, item.text);

  const owner = scopes.create({ id: "owner-notes", name: "Owner notes", scopeType: "project" });
  const manual = scopes.appendItem(owner.id, { key: "note", text: "Owner note" });
  assert.equal(manual.text, "Owner note");
});

console.log("memory-quality: " + checks + " checks passed");
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(0);
