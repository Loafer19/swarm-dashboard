// Telegram control panel rebuilt around Projects.
// Main menu: Projects · Missions · Machines · Approvals · Spend.
// Pure-ish: all data comes through injected deps, all Telegram I/O through injected helpers,
// so handlers can be simulated without touching the real Bot API.
import { readJson, writeJson } from "../store/data-dir.js";

const REFS_FILE = "telegram-panel-refs.json";
const ENV_STATE_FILE = "telegram-env-health.json";
const PENDING_TTL_MS = 15 * 60 * 1000;
const PAGE = 8;
const ACTIVE = new Set(["running", "waiting_human"]);
const RESUMABLE = new Set(["stopped", "budget_stopped", "failed", "cancelled"]);
const STATUS_FILTERS = [
  ["active", "Active"],
  ["waiting", "Waiting"],
  ["done", "Done"],
  ["all", "All"],
];

export const ENV_WATCH_INTERVAL_MS = 60_000;
export const ENV_DEBOUNCE_CHECKS = 2;

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function short(s, n = 24) {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function usd(n) {
  return "$" + Number(n || 0).toFixed(2);
}

function missionIcon(status) {
  if (status === "waiting_human") return "🟡";
  if (status === "running") return "🧠";
  if (status === "done") return "✅";
  if (status === "budget_stopped") return "⛔";
  if (status === "stopped" || status === "cancelled") return "⏹";
  return "🔴";
}

export function envHealthLabel(status) {
  if (status === "ok" || status === "live") return "🟢 LIVE";
  if (status === "down") return "🔴 DOWN";
  return "⚪ unknown";
}

// Worst-of across a project's environments: DOWN beats unknown beats LIVE.
export function aggregateEnvStatus(checks) {
  const list = (checks || []).filter((c) => c && c.healthzUrl !== "");
  if (!list.length) return null;
  if (list.some((c) => c.status === "down")) return "down";
  if (list.every((c) => c.status === "ok")) return "ok";
  return "unknown";
}

export function escalationKindLabel(kind) {
  if (kind === "pr_ready") return "PR ready";
  if (kind === "no_progress") return "No progress";
  if (kind === "max_cycles") return "Max cycles";
  if (kind === "supervisor_output") return "Supervisor output";
  return "Escalation";
}

function missionPr(m) {
  if (m?.prUrl) return m.prUrl;
  for (const w of Array.isArray(m?.workers) ? m.workers : []) if (w?.prUrl) return w.prUrl;
  return null;
}

function prLabel(url) {
  const m = String(url || "").match(/\/pull\/(\d+)/);
  return m ? "PR #" + m[1] : "PR";
}

function fmtCpu(v) {
  return v == null || !Number.isFinite(Number(v)) ? "—" : Math.round(Number(v)) + "%";
}

function fmtRam(used, total) {
  const u = used == null ? null : Number(used);
  const t = total == null ? null : Number(total);
  if (u == null || !Number.isFinite(u)) return "—";
  if (t == null || !Number.isFinite(t) || t <= 0) return u > 0 ? u.toFixed(1) + " GB" : "—";
  return u.toFixed(1) + "/" + t.toFixed(1) + " GB";
}

// Debounced environment state machine. A new ok/down value must be seen on
// ENV_DEBOUNCE_CHECKS consecutive checks before it becomes the stable state.
// "unknown" never changes the stable state. Returns the transition to announce, or null.
export function stepEnvState(prev, observed, { debounce = ENV_DEBOUNCE_CHECKS } = {}) {
  const st = prev ? { ...prev } : { stable: null, pending: null, count: 0 };
  if (observed !== "ok" && observed !== "down") return { state: st, transition: null };
  if (!st.stable) {
    st.stable = observed;
    st.pending = null;
    st.count = 0;
    return { state: st, transition: null };
  }
  if (observed === st.stable) {
    st.pending = null;
    st.count = 0;
    return { state: st, transition: null };
  }
  if (st.pending === observed) st.count += 1;
  else { st.pending = observed; st.count = 1; }
  if (st.count >= debounce) {
    const from = st.stable;
    st.stable = observed;
    st.pending = null;
    st.count = 0;
    return { state: st, transition: { from, to: observed } };
  }
  return { state: st, transition: null };
}


function slugify(s) {
  return String(s || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function parseMissionCommand(arg, projectsList = []) {
  const raw = String(arg || "").trim();
  if (!raw) return null;
  let project = null;
  let goal = raw;
  const m = raw.match(/^@([^\s]+)\s+([\s\S]+)$/);
  if (m) {
    const token = m[1].trim().toLowerCase();
    const tokenSlug = slugify(token);
    goal = m[2].trim();
    project = (projectsList || []).find((p) => {
      if (!p) return false;
      const id = String(p.id || "").toLowerCase();
      const name = String(p.name || "").toLowerCase();
      const slug = slugify(p.name);
      return id === token || name === token || slug === tokenSlug || id === "proj-" + token;
    }) || (projectsList || []).find((p) => {
      if (!p) return false;
      const name = String(p.name || "").toLowerCase();
      const slug = slugify(p.name);
      return name.startsWith(token) || (tokenSlug && slug.startsWith(tokenSlug));
    }) || null;
    if (!project) return { error: "Unknown project @" + m[1], goal };
  } else if (Array.isArray(projectsList) && projectsList.length) {
    project = projectsList.find((p) => p.isDefault) || projectsList[0] || null;
  }
  if (!goal) return { error: "Mission goal is required" };
  return {
    projectId: project?.id || null,
    projectName: project?.name || null,
    topologyId: project?.defaultTopologyId || null,
    goal,
  };
}

export function parsePipelineCommand(arg, playbooksList = []) {
  const raw = String(arg || "").trim();
  if (!raw) return null;
  const list = Array.isArray(playbooksList) ? playbooksList : [];

  // 1. Quoted playbook name: /pipeline "Feature Ship" add dark mode
  const qm = raw.match(/^"([^"]+)"\s+([\s\S]+)$/) || raw.match(/^'([^']+)'\s+([\s\S]+)$/);
  if (qm) {
    const key = qm[1].trim().toLowerCase();
    const task = qm[2].trim();
    const pb = list.find((p) => p.id.toLowerCase() === key || p.name.toLowerCase() === key || slugify(p.name) === slugify(key));
    if (!pb) return { error: "Unknown playbook: " + qm[1] };
    return { playbook: pb, task };
  }

  // 2. Exact id or slug match on first token
  const sp = raw.match(/^([^\s]+)\s+([\s\S]+)$/);
  if (sp) {
    const first = sp[1].trim().toLowerCase();
    const rest = sp[2].trim();
    const exact = list.find((p) => p.id.toLowerCase() === first || p.name.toLowerCase() === first || slugify(p.name) === slugify(first));
    if (exact) return { playbook: exact, task: rest };
  }

  // 3. Longest multi-word playbook name prefix match
  const lower = raw.toLowerCase();
  const sorted = [...list].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));
  for (const pb of sorted) {
    const nm = String(pb.name || "").trim().toLowerCase();
    if (!nm) continue;
    if (lower.startsWith(nm + " ")) {
      const task = raw.slice(nm.length).trim();
      if (task) return { playbook: pb, task };
    }
  }

  // 4. Prefix match on first token
  if (sp) {
    const first = sp[1].trim().toLowerCase();
    const rest = sp[2].trim();
    const pref = list.find((p) => p.id.toLowerCase().startsWith(first) || slugify(p.name).startsWith(slugify(first)));
    if (pref) return { playbook: pref, task: rest };
    return { error: "Unknown playbook: " + sp[1] };
  }
  return { error: "Usage: /pipeline <playbook> <task>" };
}

export function createProjectsPanel(deps) {
  const {
    getState = () => ({}),
    projects = null,
    missions = null,
    playbooks = null,
    triggers = null,
    nodes = null,
    budgets = null,
    btn,
    urlBtn,
    openBtn,
    kyivTime = () => "",
  } = deps;

  const filters = new Map(); // chatId -> { status, projectId }
  const pending = new Map(); // chatId -> { kind: "nudge"|"newmission", id, messageId, at }
  const approvalSources = []; // extensible: [{ id, label, list() -> items, actions? }]
  let envTimer = null;
  let envBusy = false;

  // ---------- short refs for callback_data (64-byte limit) ----------
  let refs = null;
  function loadRefs() {
    if (refs) return refs;
    const raw = readJson(REFS_FILE, null);
    refs = raw && typeof raw === "object" && raw.byRef && raw.byId ? raw : { seq: 0, byRef: {}, byId: {} };
    return refs;
  }
  function ref(id) {
    const s = String(id);
    if (s.length <= 44 && !s.includes(":")) return s;
    const r = loadRefs();
    if (r.byId[s]) return r.byId[s];
    r.seq += 1;
    const k = "~" + r.seq.toString(36);
    r.byId[s] = k;
    r.byRef[k] = s;
    try { writeJson(REFS_FILE, r); } catch {}
    return k;
  }
  function deref(k) {
    if (!k) return null;
    if (String(k).startsWith("~")) return loadRefs().byRef[k] || null;
    return String(k);
  }

  // ---------- data helpers ----------
  function listProjects() {
    try { return projects?.list?.() || []; } catch { return []; }
  }
  function getProject(id) {
    try { return projects?.get?.(id) || null; } catch { return null; }
  }
  function listMissions() {
    try { return missions?.list?.() || []; } catch { return []; }
  }
  function getMission(id) {
    try { return missions?.get?.(id) || null; } catch { return null; }
  }
  function missionProjectIds(m) {
    if (Array.isArray(m?.projectIds) && m.projectIds.length) return m.projectIds.map(String);
    try { return projects?.inferProjectIdsForMission?.(m) || []; } catch { return []; }
  }
  function missionsOfProject(pid, all = listMissions()) {
    return all.filter((m) => missionProjectIds(m).includes(pid));
  }
  function projectNames(m) {
    const ids = missionProjectIds(m);
    if (!ids.length) return "";
    const map = new Map(listProjects().map((p) => [p.id, p.name]));
    return ids.map((id) => map.get(id) || id).join(", ");
  }
  async function healthOf(pid, force = false) {
    if (!projects?.checkHealth) return [];
    try {
      const res = await projects.checkHealth(pid, { force });
      return res?.environments || [];
    } catch { return []; }
  }
  function listNodes() {
    try { return nodes?.list?.() || []; } catch { return []; }
  }

  function menuRow() {
    return [btn("☰ Menu", "cp:menu")];
  }
  function backRow(data, label) {
    return [btn("‹ " + label, data), btn("☰ Menu", "cp:menu")];
  }
  function filterOf(chatId) {
    const key = String(chatId || "");
    if (!filters.has(key)) filters.set(key, { status: "active", projectId: null });
    return filters.get(key);
  }

  // ---------- Main menu ----------
  async function mainMenu() {
    const state = getState() || {};
    const ps = listProjects();
    const ms = listMissions();
    const active = ms.filter((m) => ACTIVE.has(m.status));
    const waiting = ms.filter((m) => m.status === "waiting_human");
    const ns = listNodes();
    const online = ns.filter((n) => n.status === "online").length;
    const approvals = waiting.length + (state.attention?.approvals?.length || 0) + (state.attention?.playbookGates?.length || 0) + extraApprovalCount();
    const envBits = [];
    for (const p of ps.slice(0, 6)) {
      const agg = aggregateEnvStatus(await healthOf(p.id));
      if (agg) envBits.push((agg === "down" ? "🔴" : agg === "ok" ? "🟢" : "⚪") + " " + esc(short(p.name, 18)));
    }
    const lines = [
      "<b>Swarm control panel</b>",
      "📁 Projects <b>" + ps.length + "</b>" + (envBits.length ? " · " + envBits.join(" · ") : ""),
      "🧠 Missions <b>" + active.length + "</b> active" + (waiting.length ? " · 🟡 " + waiting.length + " waiting" : ""),
      "🖥 Machines <b>" + online + "/" + ns.length + "</b> online",
      "✅ Approvals <b>" + approvals + "</b> pending",
      "💰 Spend today <b>" + usd((state.analytics?.todayCostCents || 0) / 100) + "</b>",
      "<i>Updated " + kyivTime() + "</i>",
    ];
    const rows = [
      [btn("📁 Projects", "cp:projects"), btn("🧠 Missions", "cp:missions")],
      [btn("🖥 Machines", "cp:nodes"), btn("✅ Approvals" + (approvals ? " (" + approvals + ")" : ""), "cp:approvals")],
      [btn("💰 Spend", "cp:spend"), btn("↻ Refresh", "cp:menu")],
      [btn("⚡ Triggers", "cp:triggers"), btn("Playbooks", "nav:playbooks"), btn("🔔 Notify", "cp:notify")],
      [btn("Agents", "nav:agents")],
    ];
    return { text: lines.join("\n"), rows };
  }

  // ---------- Projects ----------
  async function projectsList() {
    const ps = listProjects();
    if (!ps.length) return { text: "<b>📁 Projects</b>\nNo projects yet.", rows: [menuRow()] };
    const all = listMissions();
    const lines = ["<b>📁 Projects</b> · " + ps.length];
    const rows = [];
    for (const p of ps.slice(0, PAGE)) {
      const checks = await healthOf(p.id);
      const agg = aggregateEnvStatus(checks);
      const pm = missionsOfProject(p.id, all);
      const act = pm.filter((m) => ACTIVE.has(m.status)).length;
      const wait = pm.filter((m) => m.status === "waiting_human").length;
      lines.push(
        (agg ? envHealthLabel(agg).split(" ")[0] : "📁") + " <b>" + esc(p.name) + "</b>"
        + (agg ? " · " + envHealthLabel(agg).split(" ")[1] : "")
        + " · " + act + " active" + (wait ? " · 🟡 " + wait : "")
      );
      rows.push([btn(short(p.name, 28), "cp:proj:" + ref(p.id))]);
    }
    if (ps.length > PAGE) lines.push("… +" + (ps.length - PAGE) + " more");
    rows.push(menuRow());
    return { text: lines.join("\n"), rows };
  }

  function collectPrs(pm) {
    const out = [];
    const seen = new Set();
    const sorted = [...pm].sort((a, b) => new Date(b.finishedAt || b.startedAt || 0) - new Date(a.finishedAt || a.startedAt || 0));
    for (const m of sorted) {
      const urls = [m.prUrl, ...(m.workers || []).map((w) => w.prUrl)].filter(Boolean);
      for (const u of urls) {
        if (seen.has(u)) continue;
        seen.add(u);
        out.push({ url: u, mission: m });
      }
    }
    return out;
  }

  async function projectCard(pid, { force = false } = {}) {
    const p = getProject(pid);
    if (!p) return { text: "Project not found.", rows: [backRow("cp:projects", "Projects")] };
    const checks = await healthOf(pid, force);
    const pm = missionsOfProject(pid);
    const act = pm.filter((m) => ACTIVE.has(m.status));
    const lines = ["<b>📁 " + esc(p.name) + "</b>"];
    if (p.description) lines.push("<i>" + esc(short(p.description, 160)) + "</i>");
    const repos = (p.repos || []).map((r) => r.slug || r.path).filter(Boolean);
    if (repos.length) lines.push("Repos: " + esc(repos.slice(0, 3).join(", ")));
    lines.push("", "<b>Environments</b>");
    if (!(p.environments || []).length) lines.push("— none");
    for (const env of p.environments || []) {
      const c = checks.find((x) => x.envId === env.id);
      const label = env.healthzUrl ? envHealthLabel(c?.status) : "⚪ no healthz";
      const extra = c?.status === "down" && c.error ? " · " + esc(short(c.error, 40)) : c?.latencyMs != null && c.status === "ok" ? " · " + c.latencyMs + "ms" : "";
      const link = env.url ? " · <a href=\"" + esc(env.url) + "\">" + esc(short(env.url.replace(/^https?:\/\//, ""), 40)) + "</a>" : "";
      lines.push(label + " · " + esc(env.name) + extra + link);
    }
    lines.push("", "<b>Missions</b> · " + act.length + " active · " + pm.length + " total");
    const shown = [...act, ...pm.filter((m) => !ACTIVE.has(m.status))].slice(0, 5);
    for (const m of shown) {
      lines.push(missionIcon(m.status) + " " + esc(short(m.title, 40)) + " · " + esc(String(m.status).replace(/_/g, " ")));
    }
    const prs = collectPrs(pm).slice(0, 5);
    lines.push("", "<b>Recent PRs</b>");
    if (!prs.length) lines.push("— none");
    for (const x of prs) lines.push("🔀 <a href=\"" + esc(x.url) + "\">" + prLabel(x.url) + "</a> · " + esc(short(x.mission.title, 32)));
    const rows = [];
    for (const m of shown.slice(0, 4)) rows.push([btn(missionIcon(m.status) + " " + short(m.title, 30), "cp:msn:" + ref(m.id))]);
    rows.push([btn("➕ New mission", "cp:newm:" + ref(pid)), btn("↻ Health", "cp:projh:" + ref(pid))]);
    if (pm.length) rows.push([btn("🧠 All missions", "cp:mproj:" + ref(pid))]);
    const envLinks = (p.environments || []).filter((e) => e.url).slice(0, 2).map((e) => urlBtn("↗ " + short(e.name, 16), e.url));
    if (envLinks.length) rows.push(envLinks);
    rows.push(backRow("cp:projects", "Projects"));
    return { text: lines.join("\n"), rows };
  }

  // ---------- Missions ----------
  function missionsList(chatId) {
    const f = filterOf(chatId);
    const all = listMissions();
    let list = all;
    if (f.projectId) list = list.filter((m) => missionProjectIds(m).includes(f.projectId));
    if (f.status === "active") list = list.filter((m) => ACTIVE.has(m.status));
    else if (f.status === "waiting") list = list.filter((m) => m.status === "waiting_human");
    else if (f.status === "done") list = list.filter((m) => !ACTIVE.has(m.status));
    list = [...list].sort((a, b) => (Number(b.status === "waiting_human") - Number(a.status === "waiting_human"))
      || new Date(b.startedAt || 0) - new Date(a.startedAt || 0));
    const proj = f.projectId ? getProject(f.projectId) : null;
    const lines = ["<b>🧠 Missions</b> · " + list.length + " · " + (proj ? esc(short(proj.name, 20)) : "all projects") + " · " + f.status];
    if (!list.length) lines.push("No missions match.");
    const rows = [];
    for (const m of list.slice(0, PAGE)) {
      const pr = missionPr(m);
      const pn = projectNames(m);
      lines.push(
        missionIcon(m.status) + " <b>" + esc(short(m.title, 38)) + "</b> · " + esc(String(m.status).replace(/_/g, " "))
        + " · C" + (m.cycle || 0) + "/" + (m.maxCycles || 8) + (pr ? " · " + prLabel(pr) : "")
        + (pn && !proj ? "\n   📁 " + esc(short(pn, 50)) : "")
      );
      rows.push([btn(missionIcon(m.status) + " " + short(m.title, 30), "cp:msn:" + ref(m.id))]);
    }
    if (list.length > PAGE) lines.push("… +" + (list.length - PAGE) + " more");
    rows.push(STATUS_FILTERS.map(([k, lbl]) => btn((f.status === k ? "• " : "") + lbl, "cp:mf:" + k)));
    const ps = listProjects();
    if (ps.length) {
      const prow = [btn((!f.projectId ? "• " : "") + "All projects", "cp:mp:all")];
      for (const p of ps.slice(0, 5)) prow.push(btn((f.projectId === p.id ? "• " : "") + short(p.name, 14), "cp:mp:" + ref(p.id)));
      for (let i = 0; i < prow.length; i += 3) rows.push(prow.slice(i, i + 3));
    }
    rows.push([btn("↻ Refresh", "cp:missions"), btn("☰ Menu", "cp:menu")]);
    return { text: lines.join("\n"), rows };
  }

  function missionCard(id) {
    const m = getMission(id);
    if (!m) return { text: "Mission not found.", rows: [backRow("cp:missions", "Missions")] };
    const workers = Array.isArray(m.workers) ? m.workers : [];
    const activeW = workers.filter((w) => ["running", "pending", "starting", "stuck"].includes(w.status)).length;
    const doneW = workers.filter((w) => w.status === "succeeded").length;
    const pr = missionPr(m);
    const pn = projectNames(m);
    const waiting = m.status === "waiting_human";
    const lines = [
      missionIcon(m.status) + " <b>" + esc(short(m.title, 60)) + "</b>",
      "Status: <b>" + esc(String(m.status).replace(/_/g, " ")) + "</b> · Cycle <b>" + (m.cycle || 0) + "/" + (m.maxCycles || 8) + "</b>",
      "Workers: " + doneW + "/" + workers.length + " done" + (activeW ? " · " + activeW + " active" : ""),
    ];
    if (pn) lines.push("📁 " + esc(pn));
    if (m.topologyName) lines.push("Topology: " + esc(m.topologyName));
    lines.push("💰 " + usd(m.costUsd) + (m.budgetCapUsd ? " / " + usd(m.budgetCapUsd) : ""));
    if (pr) lines.push("🔀 <a href=\"" + esc(pr) + "\">" + prLabel(pr) + "</a>");
    if (waiting) {
      lines.push("", "🟡 <b>" + esc(escalationKindLabel(m.escalation?.kind)) + "</b>");
      const q = m.escalation?.question || m.escalation?.reason;
      if (q) lines.push("<blockquote>" + esc(short(q, 400)) + "</blockquote>");
    } else if (!ACTIVE.has(m.status) && (m.result || m.summary || m.error)) {
      if (m.status !== "done" && m.error) lines.push("⚠️ " + esc(short(m.error, 200)));
      const res = m.result || (m.status === "done" ? m.summary : m.error || m.summary);
      if (res) {
        lines.push("", "📋 <b>Result</b>");
        lines.push("<blockquote>" + esc(short(String(res).replace(/[#*`]+/g, "").trim(), 700)) + "</blockquote>");
      }
    }
    for (const w of workers.slice(0, 5)) lines.push("· " + esc(short(w.title, 36)) + " <i>(" + esc(w.status || "") + ")</i>");
    if (workers.length > 5) lines.push("… +" + (workers.length - 5) + " more");
    lines.push("<i>Updated " + kyivTime() + "</i>");
    const mid = ref(m.id);
    const rows = [];
    if (waiting) {
      rows.push([btn("✅ Approve", "ms:approve:" + m.id), btn("❌ Reject", "ms:reject:" + m.id)]);
      rows.push([btn("💬 Nudge", "cp:nudge:" + mid), btn("⏹ Stop", "ms:stop:" + m.id)]);
    } else if (m.status === "running") {
      rows.push([btn("⏹ Stop", "ms:stop:" + m.id), btn("💬 Nudge", "cp:nudge:" + mid)]);
    } else if (RESUMABLE.has(m.status)) {
      rows.push([btn("▶ Resume", "ms:resume:" + m.id)]);
    }
    const nav = [];
    if (pr) nav.push(urlBtn("Open " + prLabel(pr), pr));
    const ob = openBtn?.({ view: "missions", mission: m.id });
    if (ob) nav.push(ob);
    if (!ACTIVE.has(m.status)) {
      const fb = openBtn?.({ view: "missions", followup: m.id }, "↪ Follow-up mission");
      if (fb) nav.push(fb);
    }
    if (nav.length) rows.push(nav);
    rows.push([btn("↻ Refresh", "cp:msn:" + mid), btn("‹ Missions", "cp:missions"), btn("☰ Menu", "cp:menu")]);
    return { text: lines.join("\n"), rows, ctx: { type: "mission", missionId: m.id, label: m.title || m.id } };
  }

  // ---------- Approvals (extensible sources) ----------
  function extraApprovalCount() {
    let n = 0;
    for (const s of approvalSources) {
      try { n += (s.list?.() || []).length; } catch {}
    }
    return n;
  }

  // Register an extra approval source, e.g. memory retro proposals:
  //   { id: "retro", label: "Retro proposals", list: () => [{ id, title, detail }], actions?: (item) => rows,
  //     onAction?: (action, itemId) => note }. Buttons built with sourceButton() route to onAction.
  function sourceButton(sourceId, action, label, itemId) {
    return btn(label, "cp:src:" + sourceId + ":" + action + ":" + ref(itemId));
  }

  function registerApprovalSource(source) {
    if (!source || !source.id || typeof source.list !== "function") throw new Error("approval source needs id and list()");
    const i = approvalSources.findIndex((s) => s.id === source.id);
    if (i >= 0) approvalSources[i] = source;
    else approvalSources.push(source);
    return () => {
      const j = approvalSources.findIndex((s) => s.id === source.id);
      if (j >= 0) approvalSources.splice(j, 1);
    };
  }

  function approvalsPanel() {
    const state = getState() || {};
    const waiting = listMissions().filter((m) => m.status === "waiting_human");
    const approvals = state.attention?.approvals || [];
    const gates = state.attention?.playbookGates || [];
    const lines = [];
    const rows = [];
    let total = waiting.length + approvals.length + gates.length;
    lines.push("<b>✅ Approvals</b>");
    if (waiting.length) {
      lines.push("", "<b>Mission escalations</b> · " + waiting.length);
      for (const m of waiting.slice(0, 6)) {
        const pr = missionPr(m);
        lines.push("🟡 <b>" + esc(escalationKindLabel(m.escalation?.kind)) + "</b> · " + esc(short(m.title, 36)) + (pr ? " · " + prLabel(pr) : ""));
        const q = m.escalation?.question;
        if (q) lines.push("   " + esc(short(q, 160)));
        rows.push([btn("✅ " + short(m.title, 12), "ms:approve:" + m.id), btn("❌ Reject", "ms:reject:" + m.id), btn("Open", "cp:msn:" + ref(m.id))]);
      }
    }
    if (approvals.length || gates.length) {
      lines.push("", "<b>Agent approvals &amp; playbook gates</b> · " + (approvals.length + gates.length));
      approvals.slice(0, 5).forEach((ap, i) => {
        const summary = ap.payload?.summary || ap.payload?.title || ap.type || "approval";
        lines.push((i + 1) + ". " + esc(short(summary, 100)));
        rows.push([btn("Approve " + (i + 1), "appr:approve:" + ap.id), btn("Reject " + (i + 1), "appr:reject:" + ap.id)]);
      });
      gates.slice(0, 5).forEach((g, i) => {
        const key = g.runId && (g.stepId || g.nodeId) ? g.runId + ":" + (g.stepId || g.nodeId) : g.id;
        const repHint = g.gateContext?.reportLinks?.[0]?.missionId ? " · report <code>" + esc(g.gateContext.reportLinks[0].reportArtifactId || ("rep_" + g.gateContext.reportLinks[0].missionId)) + "</code>" : "";
        lines.push("⛩ " + esc(g.playbookName) + " · step " + ((g.stepIndex || 0) + 1) + "/" + (g.stepCount || "?") + " " + esc(g.stepLabel || "") + repHint);
        rows.push([btn("Approve gate " + (i + 1), "pb:approve:" + key), btn("Reject gate " + (i + 1), "pb:reject:" + key)]);
      });
    }
    for (const s of approvalSources) {
      let items = [];
      try { items = s.list() || []; } catch { items = []; }
      total += items.length;
      lines.push("", "<b>" + esc(s.label || s.id) + "</b> · " + items.length);
      for (const it of items.slice(0, 5)) {
        lines.push("• " + esc(short(it.title || it.id, 80)) + (it.detail ? " — " + esc(short(it.detail, 120)) : ""));
        const r = typeof s.actions === "function" ? s.actions(it) : null;
        if (Array.isArray(r) && r.length) rows.push(r);
      }
    }
    if (!approvalSources.some((s) => s.id === "retro")) {
      lines.push("", "<i>Retro proposals: memory module not connected yet.</i>");
    }
    if (!total) lines.splice(1, 0, "Nothing pending.");
    rows.push([btn("↻ Refresh", "cp:approvals"), btn("☰ Menu", "cp:menu")]);
    return { text: lines.join("\n"), rows };
  }

  // ---------- Nodes ----------
  function nodesPanel() {
    const ns = listNodes();
    if (!ns.length) return { text: "<b>🖥 Machines</b>\nNo machines.", rows: [menuRow()] };
    const online = ns.filter((n) => n.status === "online").length;
    const lines = ["<b>🖥 Machines</b> · " + online + "/" + ns.length + " online"];
    const rows = [];
    for (const n of ns.slice(0, PAGE)) {
      const on = n.status === "online";
      lines.push(
        (on ? "🟢" : "⚫") + " <b>" + esc(n.name || n.id) + "</b> · " + (on ? "online" : "offline")
        + (n.draining ? " · ⏸ draining" : "")
        + "\n   CPU " + fmtCpu(n.cpuPercent) + " · RAM " + fmtRam(n.memUsedGb, n.memTotalGb)
        + " · slots " + (n.activeRuns ?? 0) + "/" + (n.maxSlots ?? "—")
      );
      rows.push([btn((n.draining ? "▶ Undrain " : "⏸ Drain ") + short(n.name || n.id, 18), "cp:drain:" + ref(n.id) + ":" + (n.draining ? "0" : "1"))]);
    }
    rows.push([btn("↻ Refresh", "cp:nodes"), btn("☰ Menu", "cp:menu")]);
    return { text: lines.join("\n"), rows };
  }

  // ---------- Spend ----------
  function spendPanel() {
    const state = getState() || {};
    const a = state.analytics || {};
    const lines = ["<b>💰 Spend</b>"];
    lines.push("Today: <b>" + usd((a.todayCostCents || 0) / 100) + "</b>");
    if (a.spend24hCents != null) lines.push("24h: <b>" + usd(a.spend24hCents / 100) + "</b>" + (a.tokens24h ? " · " + Math.round(a.tokens24h).toLocaleString("en-US") + " tok" : ""));
    let budget = a.dailyBudgetUsd;
    try { if (budgets?.effective) budget = budgets.effective() ?? budget; } catch {}
    if (budget != null) {
      const pct = budget > 0 ? Math.round(((a.todayCostCents || 0) / 100 / budget) * 100) : 0;
      lines.push("Daily budget: " + usd(budget) + " · " + pct + "% used");
    }
    const ps = listProjects();
    if (ps.length) {
      const all = listMissions();
      lines.push("", "<b>Missions by project</b>");
      for (const p of ps.slice(0, 8)) {
        const pm = missionsOfProject(p.id, all);
        const sum = pm.reduce((s, m) => s + Number(m.costUsd || 0), 0);
        lines.push("📁 " + esc(short(p.name, 24)) + " · " + usd(sum) + " · " + pm.length + " missions");
      }
    }
    const byAgent = Array.isArray(a.byAgent) ? a.byAgent.slice(0, 5) : [];
    if (byAgent.length) {
      lines.push("", "<b>Top agents (24h window)</b>");
      for (const x of byAgent) lines.push("· " + esc(x.name || x.agentId || "agent") + " · " + usd((x.costCents || 0) / 100));
    }
    const active = listMissions().filter((m) => ACTIVE.has(m.status));
    if (active.length) {
      lines.push("", "<b>Active missions</b>");
      for (const m of active.slice(0, 5)) lines.push("· " + esc(short(m.title, 32)) + " · " + usd(m.costUsd) + (m.budgetCapUsd ? " / " + usd(m.budgetCapUsd) : ""));
    }
    lines.push("<i>Updated " + kyivTime() + "</i>");
    return { text: lines.join("\n"), rows: [[btn("↻ Refresh", "cp:spend"), btn("☰ Menu", "cp:menu")]] };
  }


  function listPlaybooksSafe() {
    if (!playbooks || typeof playbooks.list !== "function") return [];
    const res = playbooks.list();
    return Array.isArray(res) ? res : (Array.isArray(res?.playbooks) ? res.playbooks : []);
  }

  function triggersPanel() {
    if (!triggers) return { text: "<b>⚡ Triggers</b>\nTriggers engine unavailable.", rows: [menuRow()] };
    const list = triggers.list();
    const paused = triggers.isPaused();
    const lines = ["<b>⚡ Triggers</b> · " + list.length + (paused ? " · ⏸ <b>PAUSED</b>" : "")];
    const rows = [];
    if (!list.length) {
      lines.push("No triggers configured yet.");
    } else {
      for (const t of list.slice(0, PAGE)) {
        const icon = t.enabled ? "🟢" : "⚪";
        const kindTag = t.kind === "cron" ? "⏰" : t.kind === "webhook" ? "🔗" : "⚡";
        const fires = Number(t.fireCount || 0);
        const last = t.lastResult?.status ? " · last: " + esc(t.lastResult.status) : "";
        lines.push(icon + " " + kindTag + " <b>" + esc(short(t.name, 30)) + "</b> · " + fires + " fires" + last);
        const r = ref(t.id);
        rows.push([
          btn((t.enabled ? "⏸ Disable " : "▶ Enable ") + short(t.name, 16), "cp:trgt:" + r),
          btn("⚡ Fire", "cp:trgf:" + r),
        ]);
      }
    }
    if (!triggers.envPaused()) {
      rows.push([btn(paused ? "▶ Resume all triggers" : "⏸ Pause all triggers", "cp:trgp:" + (paused ? "0" : "1"))]);
    }
    rows.push([btn("↻ Refresh", "cp:triggers"), openBtn("?view=triggers", "Open Triggers")]);
    rows.push(menuRow());
    return { text: lines.join("\n"), rows };
  }

  // ---------- Commands ----------
  // Returns a panel or null if the command is not ours.
  async function handleCommand(cmd, arg, chatId) {
    if (cmd === "start" || cmd === "menu") return mainMenu();
    if (cmd === "projects" || cmd === "project") {
      if (arg) {
        const p = listProjects().find((x) => x.id === arg || x.name.toLowerCase() === arg.toLowerCase());
        if (p) return projectCard(p.id);
      }
      return projectsList();
    }
    if (cmd === "mission" && arg && !STATUS_FILTERS.some(([k]) => k === arg.trim().toLowerCase())) {
      if (!missions || typeof missions.create !== "function") {
        return { text: "🔴 Missions engine unavailable.", rows: [menuRow()] };
      }
      const parsed = parseMissionCommand(arg, listProjects());
      if (!parsed || parsed.error) {
        return { text: "🔴 " + esc(parsed?.error || "Usage: /mission [@project] <goal>"), rows: [menuRow()] };
      }
      const created = missions.create({
        goal: parsed.goal,
        projectIds: parsed.projectId ? [parsed.projectId] : [],
        topologyId: parsed.topologyId || null,
      });
      return missionCard(created.id);
    }
    if (cmd === "missions" || cmd === "mission") {
      const f = filterOf(chatId);
      if (arg && STATUS_FILTERS.some(([k]) => k === arg.toLowerCase())) f.status = arg.toLowerCase();
      return missionsList(chatId);
    }
    if (cmd === "pipeline") {
      if (!playbooks || typeof playbooks.start !== "function") {
        return { text: "🔴 Playbooks engine unavailable.", rows: [menuRow()] };
      }
      const pbs = listPlaybooksSafe();
      const parsed = parsePipelineCommand(arg, pbs);
      if (!parsed || parsed.error) {
        const names = pbs.slice(0, 8).map((p) => "• <code>" + esc(p.id) + "</code> — " + esc(p.name)).join("\n");
        return {
          text: "<b>/pipeline &lt;playbook&gt; &lt;task&gt;</b>\n" + (parsed?.error ? "🔴 " + esc(parsed.error) + "\n" : "") + (names ? "\nAvailable:\n" + names : ""),
          rows: [menuRow()],
        };
      }
      const run = playbooks.start(parsed.playbook.id, { task: parsed.task });
      return {
        text: "🚀 <b>Pipeline started</b>\n" + esc(parsed.playbook.name) + "\n<i>" + esc(short(parsed.task, 160)) + "</i>",
        rows: [[openBtn("?view=playbooks&run=" + encodeURIComponent(run.id), "Open run")], menuRow()],
      };
    }
    if (cmd === "triggers") return triggersPanel();
    if (cmd === "nodes" || cmd === "machines") return nodesPanel();
    if (cmd === "spend") return spendPanel();
    if (cmd === "approvals") return approvalsPanel();
    if (cmd === "cancel") {
      if (pending.delete(String(chatId))) return { text: "Cancelled.", rows: [menuRow()] };
      return null;
    }
    return null;
  }

  // ---------- Callbacks ----------
  // Returns null if not ours, else { panel?, note, ok?, alert? }.
  async function handleCallback(query) {
    const data = String(query.data || "");
    if (!data.startsWith("cp:")) return null;
    const chatId = query.message?.chat?.id;
    const parts = data.split(":");
    const op = parts[1];
    const a1 = parts[2];
    const a2 = parts[3];
    try {
      if (op === "menu") return { panel: await mainMenu(), note: "Menu" };
      if (op === "projects") return { panel: await projectsList(), note: "Projects" };
      if (op === "proj") return { panel: await projectCard(deref(a1)), note: "Project" };
      if (op === "projh") return { panel: await projectCard(deref(a1), { force: true }), note: "Health checked" };
      if (op === "missions") return { panel: missionsList(chatId), note: "Missions" };
      if (op === "mproj") {
        const f = filterOf(chatId);
        f.projectId = deref(a1);
        f.status = "all";
        return { panel: missionsList(chatId), note: "Missions" };
      }
      if (op === "mf") {
        if (STATUS_FILTERS.some(([k]) => k === a1)) filterOf(chatId).status = a1;
        return { panel: missionsList(chatId), note: "Filter" };
      }
      if (op === "mp") {
        filterOf(chatId).projectId = a1 === "all" ? null : deref(a1);
        return { panel: missionsList(chatId), note: "Filter" };
      }
      if (op === "msn") return { panel: missionCard(deref(a1)), note: "Mission" };
      if (op === "nodes") return { panel: nodesPanel(), note: "Machines" };
      if (op === "approvals") return { panel: approvalsPanel(), note: "Approvals" };
      if (op === "src") {
        // cp:src:<sourceId>:<action>:<itemRef> — generic action on an extra approval source
        const src = approvalSources.find((x) => x.id === a1);
        if (!src || typeof src.onAction !== "function") return { panel: approvalsPanel(), note: "Source not available" };
        const note = await src.onAction(a2, deref(parts[4]));
        return { panel: approvalsPanel(), note: note || "Done" };
      }
      if (op === "spend") return { panel: spendPanel(), note: "Spend" };
      if (op === "triggers") return { panel: triggersPanel(), note: "Triggers" };
      if (op === "trgt") {
        if (!triggers) throw new Error("triggers unavailable");
        const id = deref(a1);
        const cur = triggers.get(id);
        triggers.update(id, { enabled: !cur.enabled });
        return { panel: triggersPanel(), note: cur.enabled ? "Disabled" : "Enabled" };
      }
      if (op === "trgf") {
        if (!triggers) throw new Error("triggers unavailable");
        const id = deref(a1);
        const res = triggers.fireManual(id, {});
        const st = res.run?.status || "fired";
        return { panel: triggersPanel(), note: st === "fired" ? "Triggered!" : "Result: " + st };
      }
      if (op === "trgp") {
        if (!triggers) throw new Error("triggers unavailable");
        const nextPaused = a1 === "1";
        triggers.setPaused(nextPaused);
        return { panel: triggersPanel(), note: nextPaused ? "All triggers paused" : "Triggers resumed" };
      }
      if (op === "drain") {
        const id = deref(a1);
        if (!nodes?.setDraining) throw new Error("nodes unavailable");
        const out = nodes.setDraining(id, a2 === "1");
        return { panel: nodesPanel(), note: out.draining ? "Draining" : "Drain off" };
      }
      if (op === "nudge") {
        const id = deref(a1);
        const m = getMission(id);
        if (!m) throw new Error("mission not found");
        if (!ACTIVE.has(m.status)) throw new Error("mission is not active");
        pending.set(String(chatId), { kind: "nudge", id, messageId: query.message?.message_id || null, at: Date.now() });
        return {
          panel: {
            text: "💬 <b>Nudge</b> · " + esc(short(m.title, 50)) + "\nSend the nudge text as your next message, or /cancel.",
            rows: [[btn("Cancel", "cp:pcancel:" + ref(id))]],
          },
          note: "Send nudge text",
        };
      }
      if (op === "newm") {
        const pid = deref(a1);
        const p = getProject(pid);
        if (!p) throw new Error("project not found");
        pending.set(String(chatId), { kind: "newmission", id: pid, messageId: query.message?.message_id || null, at: Date.now() });
        return {
          panel: {
            text: "➕ <b>New mission</b> · 📁 " + esc(p.name) + "\nSend the mission goal as your next message, or /cancel.",
            rows: [[btn("Cancel", "cp:pcancel")]],
          },
          note: "Send mission goal",
        };
      }
      if (op === "pcancel") {
        const p = pending.get(String(chatId));
        pending.delete(String(chatId));
        if (p?.kind === "nudge") return { panel: missionCard(p.id), note: "Cancelled" };
        if (p?.kind === "newmission") return { panel: await projectCard(p.id), note: "Cancelled" };
        return { panel: await mainMenu(), note: "Cancelled" };
      }
      return { note: "unknown action", ok: false };
    } catch (e) {
      return { note: e.message || "failed", ok: false, alert: true };
    }
  }

  // Called after an existing ms:* action so the panel mission card stays a panel card.
  function isPanelMissionMessage(query) {
    const kb = query?.message?.reply_markup?.inline_keyboard || [];
    return kb.some((row) => row.some((b) => String(b.callback_data || "").startsWith("cp:")));
  }

  // ---------- Pending text input ----------
  // Returns a reply panel or null when nothing is pending.
  async function handleText(chatId, text) {
    const key = String(chatId);
    const p = pending.get(key);
    if (!p) return null;
    pending.delete(key);
    if (Date.now() - p.at > PENDING_TTL_MS) return { text: "Prompt expired. Open the panel again.", rows: [menuRow()] };
    const body = String(text || "").trim();
    if (p.kind === "nudge") {
      try {
        const m = missions.nudge(p.id, body, "telegram");
        const card = missionCard(m.id);
        return { text: "💬 <b>Nudged</b> · " + esc(short(m.title, 50)) + "\n<blockquote>" + esc(short(body, 240)) + "</blockquote>\n\n" + card.text, rows: card.rows, ctx: card.ctx };
      } catch (e) {
        return { text: "🔴 <b>Nudge failed</b> · " + esc(e.message || "error"), rows: [[btn("Open mission", "cp:msn:" + ref(p.id))], menuRow()] };
      }
    }
    if (p.kind === "newmission") {
      try {
        const proj = getProject(p.id);
        const payload = { goal: body.slice(0, 4000), projectIds: [p.id] };
        if (proj?.defaultTopologyId) payload.topologyId = proj.defaultTopologyId;
        const m = missions.create(payload);
        const card = missionCard(m.id);
        return { text: "🧠 <b>Mission started</b> · 📁 " + esc(proj?.name || p.id) + "\n\n" + card.text, rows: card.rows, ctx: card.ctx };
      } catch (e) {
        return { text: "🔴 <b>Could not start mission</b> · " + esc(e.message || "error"), rows: [[btn("‹ Project", "cp:proj:" + ref(p.id))], menuRow()] };
      }
    }
    return null;
  }

  // ---------- Environment health watch (debounced DOWN/UP pushes) ----------
  async function checkEnvironments({ notify } = {}) {
    if (!projects || envBusy) return [];
    envBusy = true;
    const events = [];
    try {
      const stored = readJson(ENV_STATE_FILE, null);
      const states = stored && typeof stored === "object" ? stored : {};
      const live = new Set();
      for (const p of listProjects()) {
        const checks = await healthOf(p.id);
        for (const c of checks) {
          if (!c.healthzUrl) continue;
          const key = p.id + ":" + c.envId;
          live.add(key);
          const { state, transition } = stepEnvState(states[key], c.status);
          states[key] = state;
          if (transition) events.push({ project: p, env: c, ...transition });
        }
      }
      for (const k of Object.keys(states)) if (!live.has(k)) delete states[k];
      try { writeJson(ENV_STATE_FILE, states); } catch {}
    } finally {
      envBusy = false;
    }
    if (notify) {
      for (const ev of events) {
        const down = ev.to === "down";
        const text = (down ? "🔴 <b>Environment DOWN</b>" : "🟢 <b>Environment UP</b>") + " · " + esc(ev.project.name) + " · " + esc(ev.env.name)
          + (down && ev.env.error ? "\n" + esc(short(ev.env.error, 120)) : "")
          + (ev.env.url ? "\n<a href=\"" + esc(ev.env.url) + "\">" + esc(ev.env.url) + "</a>" : "")
          + "\n<i>" + kyivTime() + "</i>";
        const rows = [[btn("📁 " + short(ev.project.name, 20), "cp:proj:" + ref(ev.project.id)), btn("☰ Menu", "cp:menu")]];
        try { await notify(text, rows, { category: "environments" }); } catch {}
      }
    }
    return events;
  }

  function startEnvWatch(notify, intervalMs = ENV_WATCH_INTERVAL_MS) {
    if (envTimer || !projects) return;
    envTimer = setInterval(() => { checkEnvironments({ notify }).catch(() => {}); }, intervalMs);
    envTimer.unref?.();
  }

  return {
    mainMenu,
    projectsList,
    projectCard,
    missionsList,
    missionCard,
    approvalsPanel,
    nodesPanel,
    spendPanel,
    handleCommand,
    handleCallback,
    handleText,
    isPanelMissionMessage,
    registerApprovalSource,
    sourceButton,
    checkEnvironments,
    startEnvWatch,
    menuRow,
  };
}
