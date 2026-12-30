// Telegram control panel rebuilt around Projects & standardized UI system.
// Pure-ish: all data comes through injected deps, all Telegram I/O through injected helpers,
// so handlers can be simulated without touching the real Bot API.
import { readJson, writeJson } from "../store/data-dir.js";
import { isReportOnlyAudit, auditExcerpt } from "../store/review-report.js";
import {
  ICONS,
  esc,
  short,
  usd,
  fmtTokens,
  fmtDurSec,
  progressBar,
  missionIcon,
  envHealthLabel,
  escalationKindLabel,
  triggerKindIcon,
  statusDot,
  btn as uiBtn,
  urlBtn as uiUrlBtn,
  footerRow,
  pagerRow,
  grid2,
  renderRichCard,
  buildHelpCard,
} from "./telegram-ui.js";

const REFS_FILE = "telegram-panel-refs.json";
const ENV_STATE_FILE = "telegram-env-health.json";
const PENDING_TTL_MS = 15 * 60 * 1000;
const PAGE = 6;
const ACTIVE = new Set(["running", "waiting_human"]);
const RESUMABLE = new Set(["stopped", "budget_stopped", "failed", "cancelled"]);
const STATUS_FILTERS = [
  ["active", ICONS.running + " Active"],
  ["waiting", ICONS.waiting + " Waiting"],
  ["done", ICONS.done + " Done"],
  ["all", ICONS.tasks + " All"],
];

export const ENV_WATCH_INTERVAL_MS = 60_000;
export const ENV_DEBOUNCE_CHECKS = 2;

export { envHealthLabel, escalationKindLabel };

// Worst-of across a project's environments: DOWN beats unknown beats LIVE.
export function aggregateEnvStatus(checks) {
  const list = (checks || []).filter((c) => c && c.healthzUrl !== "");
  if (!list.length) return null;
  if (list.some((c) => c.status === "down")) return "down";
  if (list.every((c) => c.status === "ok")) return "ok";
  return "unknown";
}

function missionPr(m) {
  if (isReportOnlyAudit(m)) return null;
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

function pageSlice(list, pageArg, size = PAGE) {
  const pages = Math.max(1, Math.ceil(list.length / size));
  const n = Math.floor(Number(pageArg));
  const page = Number.isFinite(n) && n >= 1 ? Math.min(n, pages) : 1;
  const start = (page - 1) * size;
  return { page, pages, start, items: list.slice(start, start + size) };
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
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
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

import { getCiGate, ciGateTelegramLine } from "../store/ci-gate.js";

export function createProjectsPanel(deps) {
  const {
    getState = () => ({}),
    projects = null,
    missions = null,
    playbooks = null,
    triggers = null,
    nodes = null,
    budgets = null,
    btn = uiBtn,
    urlBtn = uiUrlBtn,
    openBtn = null,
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
    if (s.length <= 40 && !s.includes(":")) return s;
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
  function listPlaybooksSafe() {
    if (!playbooks || typeof playbooks.list !== "function") return [];
    const res = playbooks.list();
    return Array.isArray(res) ? res : (Array.isArray(res?.playbooks) ? res.playbooks : []);
  }

  function homeFooter(refresh = null, back = null) {
    return footerRow({ back, refresh, home: true });
  }
  function filterOf(chatId) {
    const key = String(chatId || "");
    if (!filters.has(key)) filters.set(key, { status: "active", projectId: null });
    return filters.get(key);
  }

  // ---------- Main Control Panel (symmetric 2-column grid) ----------
  async function mainMenu() {
    const state = getState() || {};
    const ps = listProjects();
    const ms = listMissions();
    const active = ms.filter((m) => ACTIVE.has(m.status));
    const waiting = ms.filter((m) => m.status === "waiting_human");
    const ns = listNodes();
    const online = ns.filter((n) => n.status === "online").length;
    const approvals = waiting.length + (state.attention?.approvals?.length || 0) + (state.attention?.playbookGates?.length || 0) + extraApprovalCount();
    const trgs = triggers ? (triggers.list?.() || []) : [];
    const trgsEnabled = trgs.filter((t) => t.enabled).length;
    const trgsPaused = triggers ? Boolean(triggers.isPaused?.()) : false;

    const envBits = [];
    for (const p of ps.slice(0, 6)) {
      const agg = aggregateEnvStatus(await healthOf(p.id));
      if (agg) envBits.push((agg === "down" ? ICONS.down : agg === "ok" ? ICONS.live : ICONS.unknown) + " " + esc(short(p.name, 18)));
    }

    const lines = [
      ICONS.projects + " Projects <b>" + ps.length + "</b>" + (envBits.length ? " · " + envBits.join(" · ") : ""),
      ICONS.missions + " Missions <b>" + active.length + "</b> active" + (waiting.length ? " · " + ICONS.waiting + " <b>" + waiting.length + "</b> waiting" : ""),
      ICONS.machines + " Machines <b>" + online + "/" + ns.length + "</b> online",
      ICONS.approvals + " Approvals <b>" + approvals + "</b> pending",
      ICONS.triggers + " Triggers <b>" + trgsEnabled + "/" + trgs.length + "</b> active" + (trgsPaused ? " · " + ICONS.pause + " paused" : ""),
      ICONS.spend + " Spend today <b>" + usd((state.analytics?.todayCostCents || 0) / 100) + "</b>",
    ];

    const rows = [
      [btn(ICONS.projects + " Projects", "cp:projects"), btn(ICONS.missions + " Missions", "cp:missions")],
      [
        btn(ICONS.machines + " Machines", "cp:nodes"),
        btn(ICONS.approvals + " Approvals" + (approvals ? " (" + approvals + ")" : ""), "cp:approvals", approvals > 0 ? "primary" : null),
      ],
      [btn(ICONS.triggers + " Triggers", "cp:triggers"), btn(ICONS.playbooks + " Playbooks", "nav:playbooks")],
      [btn(ICONS.agents + " Agents", "nav:agents"), btn(ICONS.spend + " Spend", "cp:spend")],
      [btn(ICONS.notify + " Notify", "cp:notify"), btn(ICONS.help + " Help", "cp:help")],
      openBtn
        ? [openBtn({}, ICONS.open + " Swarm UI"), btn(ICONS.refresh + " Refresh", "cp:menu")]
        : [btn(ICONS.refresh + " Refresh", "cp:menu")],
    ];

    const card = renderRichCard({
      icon: ICONS.home,
      title: "Swarm Control Panel",
      lines,
      footer: "Updated " + kyivTime(),
      buttons: rows,
    });
    return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
  }

  // ---------- Projects ----------
  async function projectsList(pageArg = 1) {
    const ps = listProjects();
    if (!ps.length) {
      const card = renderRichCard({
        icon: ICONS.projects,
        title: "Projects",
        lines: ["No projects configured yet."],
        buttons: [homeFooter("cp:projects")],
      });
      return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
    }
    const all = listMissions();
    const { page, pages, items } = pageSlice(ps, pageArg);
    const lines = [];
    const projButtons = [];
    for (const p of items) {
      const checks = await healthOf(p.id);
      const agg = aggregateEnvStatus(checks);
      const pm = missionsOfProject(p.id, all);
      const act = pm.filter((m) => ACTIVE.has(m.status)).length;
      const wait = pm.filter((m) => m.status === "waiting_human").length;
      const dot = agg ? envHealthLabel(agg).split(" ")[0] : ICONS.projects;
      lines.push(
        dot + " <b>" + esc(p.name) + "</b>"
        + (agg ? " · " + envHealthLabel(agg).split(" ")[1] : "")
        + " · " + act + " active" + (wait ? " · " + ICONS.waiting + " " + wait : "")
      );
      projButtons.push(btn(ICONS.projects + " " + short(p.name, 20), "cp:proj:" + ref(p.id)));
    }
    const rows = [...grid2(projButtons)];
    const pager = pagerRow("cp:projects", page, pages);
    if (pager) rows.push(pager);
    rows.push(homeFooter("cp:projects:" + page));
    const card = renderRichCard({
      icon: ICONS.projects,
      title: "Projects",
      statusLine: "<b>" + ps.length + "</b> total" + (pages > 1 ? " · page " + page + "/" + pages : ""),
      lines,
      footer: "Updated " + kyivTime(),
      buttons: rows,
    });
    return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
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
    if (!p) {
      return { text: ICONS.failed + " Project not found.", rows: [homeFooter(null, { label: "Projects", data: "cp:projects" })] };
    }
    const checks = await healthOf(pid, force);
    const pm = missionsOfProject(pid);
    const act = pm.filter((m) => ACTIVE.has(m.status));
    const lines = [];
    const repos = (p.repos || []).map((r) => r.slug || r.path).filter(Boolean);
    if (repos.length) lines.push("Repos: <code>" + esc(repos.slice(0, 3).join(", ")) + "</code>");
    lines.push("", "<b>Environments</b>");
    if (!(p.environments || []).length) lines.push("— none");
    for (const env of p.environments || []) {
      const c = checks.find((x) => x.envId === env.id);
      const label = env.healthzUrl ? envHealthLabel(c?.status) : ICONS.unknown + " no healthz";
      const extra = c?.status === "down" && c.error ? " · " + esc(short(c.error, 40)) : c?.latencyMs != null && c.status === "ok" ? " · " + c.latencyMs + "ms" : "";
      const link = env.url ? " · <a href=\"" + esc(env.url) + "\">" + esc(short(env.url.replace(/^https?:\/\//, ""), 36)) + "</a>" : "";
      lines.push(label + " · " + esc(env.name) + extra + link);
    }
    lines.push("", "<b>" + ICONS.missions + " Missions</b> · " + act.length + " active · " + pm.length + " total");
    const shown = [...act, ...pm.filter((m) => !ACTIVE.has(m.status))].slice(0, 4);
    for (const m of shown) {
      lines.push(missionIcon(m.status) + " " + esc(short(m.title, 38)) + " · " + esc(String(m.status).replace(/_/g, " ")));
    }
    const prs = collectPrs(pm).slice(0, 4);
    lines.push("", "<b>" + ICONS.pr + " Recent PRs</b>");
    if (!prs.length) lines.push("— none");
    for (const pr of prs) {
      lines.push(ICONS.pr + " <a href=\"" + esc(pr.url) + "\">" + prLabel(pr.url) + "</a> · " + esc(short(pr.mission.title, 34)));
    }
    const r = ref(p.id);
    const rows = [
      [btn(ICONS.add + " New Mission", "cp:newm:" + r, "primary"), btn(ICONS.inspect + " Check Health", "cp:projh:" + r)],
    ];
    const row2 = [btn(ICONS.missions + " Missions (" + pm.length + ")", "cp:mproj:" + r)];
    const ob = openBtn?.({ view: "projects", project: p.id }, ICONS.open + " Open Project");
    if (ob) row2.push(ob);
    rows.push(row2);
    rows.push(homeFooter("cp:proj:" + r, { label: "Projects", data: "cp:projects" }));

    const card = renderRichCard({
      icon: ICONS.projects,
      title: p.name,
      subtitle: p.description || "",
      lines,
      footer: "Updated " + kyivTime(),
      buttons: rows,
    });
    return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
  }

  // ---------- Missions ----------
  function missionsList(chatId, pageArg = 1) {
    const f = filterOf(chatId);
    let list = listMissions();
    if (f.projectId) list = list.filter((m) => missionProjectIds(m).includes(f.projectId));
    if (f.status === "active") list = list.filter((m) => ACTIVE.has(m.status));
    else if (f.status === "waiting") list = list.filter((m) => m.status === "waiting_human");
    else if (f.status === "done") list = list.filter((m) => !ACTIVE.has(m.status));
    list.sort((a, b) => (b.status === "waiting_human" ? 1 : 0) - (a.status === "waiting_human" ? 1 : 0)
      || (ACTIVE.has(b.status) ? 1 : 0) - (ACTIVE.has(a.status) ? 1 : 0)
      || new Date(b.startedAt || 0) - new Date(a.startedAt || 0));

    const proj = f.projectId ? getProject(f.projectId) : null;
    const { page, pages, items } = pageSlice(list, pageArg);
    const lines = [];
    const rows = [];
    if (!list.length) {
      lines.push("No missions match this filter.");
    } else {
      for (const m of items) {
        const pr = missionPr(m);
        const pn = projectNames(m);
        lines.push(
          missionIcon(m.status) + " <b>" + esc(short(m.title, 38)) + "</b> · " + esc(String(m.status).replace(/_/g, " "))
          + " · C" + (m.cycle || 0) + "/" + (m.maxCycles || 8) + (pr ? " · " + prLabel(pr) : "")
          + (pn && !proj ? "\n   " + ICONS.projects + " " + esc(short(pn, 44)) : "")
        );
        rows.push([btn(missionIcon(m.status) + " " + short(m.title, 32), "cp:msn:" + ref(m.id))]);
      }
    }
    const pager = pagerRow("cp:missions", page, pages);
    if (pager) rows.push(pager);

    // 2x2 status filter grid
    rows.push(...grid2(STATUS_FILTERS.map(([k, lbl]) => btn(lbl, "cp:mf:" + k, f.status === k ? "primary" : null))));

    // Project filter (2-column grid)
    const ps = listProjects();
    if (ps.length) {
      const pBtns = [btn(ICONS.projects + " All Projects", "cp:mp:all", !f.projectId ? "primary" : null)];
      for (const p of ps.slice(0, 5)) {
        pBtns.push(btn(ICONS.projects + " " + short(p.name, 14), "cp:mp:" + ref(p.id), f.projectId === p.id ? "primary" : null));
      }
      rows.push(...grid2(pBtns));
    }

    rows.push(homeFooter("cp:missions:" + page));
    const card = renderRichCard({
      icon: ICONS.missions,
      title: "Missions",
      statusLine: "<b>" + list.length + "</b> · " + (proj ? esc(short(proj.name, 20)) : "all projects") + " · " + esc(f.status) + (pages > 1 ? " · page " + page + "/" + pages : ""),
      lines,
      footer: "Updated " + kyivTime(),
      buttons: rows,
    });
    return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
  }

  function missionCard(id) {
    const m = getMission(id);
    if (!m) {
      return { text: ICONS.failed + " Mission not found.", rows: [homeFooter(null, { label: "Missions", data: "cp:missions" })] };
    }
    const workers = Array.isArray(m.workers) ? m.workers : [];
    const activeW = workers.filter((w) => ["running", "pending", "starting", "stuck"].includes(w.status)).length;
    const doneW = workers.filter((w) => w.status === "succeeded").length;
    const pr = missionPr(m);
    const pn = projectNames(m);
    const waiting = m.status === "waiting_human";
    const tokStr = Number(m.tokens || 0) > 0
      ? " · " + fmtTokens(m.tokens) + " tok" + (Number(m.cachedTokens || 0) > 0 ? " (" + fmtTokens(m.cachedTokens) + " cached)" : "")
      : "";

    const lines = [
      ICONS.agents + " Workers: <b>" + doneW + "/" + workers.length + "</b> done" + (activeW ? " · " + activeW + " active" : ""),
    ];
    if (pn) lines.push(ICONS.projects + " " + esc(pn) + (m.topologyName ? " · " + esc(m.topologyName) : ""));
    else if (m.topologyName) lines.push("Topology: " + esc(m.topologyName));
    lines.push(ICONS.spend + " <b>" + usd(m.costUsd) + "</b>" + (m.budgetCapUsd ? " / " + usd(m.budgetCapUsd) : "") + tokStr);
    if (pr) lines.push(ICONS.pr + " <a href=\"" + esc(pr) + "\">" + prLabel(pr) + "</a>");
    if (waiting) {
      const ciLine = ciGateTelegramLine(getCiGate()?.peek?.(m.id));
      if (ciLine) lines.push(ciLine);
    }

    for (const w of workers.slice(0, 5)) {
      lines.push(statusDot(w.status) + " " + esc(short(w.title, 34)) + " <i>(" + esc(w.status || "") + (w.elapsedSec ? " · " + fmtDurSec(w.elapsedSec) : "") + ")</i>");
    }
    if (workers.length > 5) lines.push("… +" + (workers.length - 5) + " more workers");

    let expandableQuote = "";
    if (waiting) {
      lines.push("", ICONS.waiting + " <b>" + esc(escalationKindLabel(m.escalation?.kind)) + "</b>");
      expandableQuote = String(m.escalation?.question || m.escalation?.reason || "").trim();
    } else if (!ACTIVE.has(m.status) && (m.result || m.summary || m.error)) {
      if (m.status !== "done" && m.error) lines.push(ICONS.failed + " " + esc(short(m.error, 200)));
      const res = m.result || (m.status === "done" ? m.summary : m.error || m.summary);
      if (res) {
        lines.push("", ICONS.tasks + " <b>Result</b>");
        expandableQuote = String(res).replace(/[#*`]+/g, "").trim();
        if (m.status === "done" && isReportOnlyAudit(m)) expandableQuote = auditExcerpt(res, 800).text;
      }
    }

    const mid = ref(m.id);
    const rows = [];
    if (waiting) {
      rows.push([btn(ICONS.approve + " Approve", "ms:approve:" + m.id, "success"), btn(ICONS.reject + " Reject", "ms:reject:" + m.id, "danger")]);
      rows.push([btn(ICONS.nudge + " Nudge", "cp:nudge:" + mid, "primary"), btn(ICONS.stop + " Stop", "ms:stop:" + m.id, "danger")]);
    } else if (m.status === "running") {
      rows.push([btn(ICONS.nudge + " Nudge", "cp:nudge:" + mid, "primary"), btn(ICONS.stop + " Stop", "ms:stop:" + m.id, "danger")]);
    } else if (RESUMABLE.has(m.status)) {
      rows.push([btn(ICONS.resume + " Resume", "ms:resume:" + m.id, "success")]);
    }
    const nav = [];
    if (pr) nav.push(urlBtn(ICONS.pr + " Open " + prLabel(pr), pr));
    const ob = m.status === "done" && isReportOnlyAudit(m) && m.result
      ? openBtn?.({ view: "missions", mission: m.id }, ICONS.report + " Full report")
      : openBtn?.({ view: "missions", mission: m.id }, ICONS.open + " Open in Swarm");
    if (ob) nav.push(ob);
    if (!ACTIVE.has(m.status)) {
      const fb = openBtn?.({ view: "missions", followup: m.id }, ICONS.followup + " Follow-up");
      if (fb) nav.push(fb);
    }
    if (nav.length) rows.push(...grid2(nav));
    rows.push(homeFooter("cp:msn:" + mid, { label: "Missions", data: "cp:missions" }));

    const cardOptions = {
      icon: missionIcon(m.status),
      title: short(m.title, 54),
      id: m.id ? String(m.id).slice(-6) : "",
      statusLine: "Status: <b>" + esc(String(m.status).replace(/_/g, " ")) + "</b> · Cycle <b>" + (m.cycle || 0) + "/" + (m.maxCycles || 8) + "</b>",
      elapsedMs: m.elapsedSec != null ? Number(m.elapsedSec) * 1000 : null,
      lines,
      expandableQuote,
      footer: "Updated " + kyivTime() + (ACTIVE.has(m.status) ? " · Reply to nudge Supervisor" : ""),
      buttons: rows,
      linkPreviewUrl: pr || "",
    };
    let card = renderRichCard(cardOptions);
    let html = card.html;
    if (m.status === "done" && isReportOnlyAudit(m) && m.result && ob?.url) {
      const link = '<a href="' + esc(ob.url) + '">Full report</a>';
      for (let max = 400; html.length + link.length + 1 > 3900 && max >= 25; max = Math.floor(max / 2)) {
        card = renderRichCard({ ...cardOptions, expandableQuote: auditExcerpt(m.result, max).text });
        html = card.html;
      }
      if (html.length + link.length + 1 > 3900) {
        card = renderRichCard({ ...cardOptions, lines: [], expandableQuote: auditExcerpt(m.result, 100).text });
        html = card.html;
      }
      html += String.fromCharCode(10) + link;
    }
    return {
      text: html,
      rows: card.rows,
      link_preview_options: card.link_preview_options,
      ctx: { type: "mission", missionId: m.id, label: m.title || m.id },
    };
  }

  // ---------- Approvals (extensible sources) ----------
  function extraApprovalCount() {
    let n = 0;
    for (const s of approvalSources) {
      try { n += (s.list?.() || []).length; } catch {}
    }
    return n;
  }

  function sourceButton(sourceId, action, label, itemId, style = null) {
    return btn(label, "cp:src:" + sourceId + ":" + action + ":" + ref(itemId), style);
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

    if (waiting.length) {
      lines.push("<b>" + ICONS.missions + " Mission escalations</b> · " + waiting.length);
      for (const m of waiting.slice(0, 5)) {
        const pr = missionPr(m);
        lines.push(ICONS.waiting + " <b>" + esc(escalationKindLabel(m.escalation?.kind)) + "</b> · " + esc(short(m.title, 34)) + (pr ? " · " + prLabel(pr) : ""));
        const q = m.escalation?.question;
        if (q) lines.push("   <i>" + esc(short(q, 140)) + "</i>");
        rows.push([
          btn(ICONS.approve + " " + short(m.title, 12), "ms:approve:" + m.id, "success"),
          btn(ICONS.reject + " Reject", "ms:reject:" + m.id, "danger"),
        ]);
        rows.push([btn(ICONS.inspect + " Inspect " + short(m.title, 16), "cp:msn:" + ref(m.id))]);
      }
    }
    if (approvals.length || gates.length) {
      if (lines.length) lines.push("");
      lines.push("<b>" + ICONS.gate + " Agent approvals &amp; playbook gates</b> · " + (approvals.length + gates.length));
      approvals.slice(0, 5).forEach((ap, i) => {
        const summary = ap.payload?.summary || ap.payload?.title || ap.type || "approval";
        lines.push((i + 1) + ". " + esc(short(summary, 100)));
        rows.push([
          btn(ICONS.approve + " Approve #" + (i + 1), "appr:approve:" + ap.id, "success"),
          btn(ICONS.reject + " Reject #" + (i + 1), "appr:reject:" + ap.id, "danger"),
        ]);
      });
      gates.slice(0, 5).forEach((g, i) => {
        const key = g.runId && (g.stepId || g.nodeId) ? g.runId + ":" + (g.stepId || g.nodeId) : g.id;
        const rep = g.gateContext?.reportLinks?.[0];
        const repHint = rep?.missionId ? " · report <code>" + esc(rep.reportArtifactId || ("rep_" + rep.missionId)) + "</code>" : "";
        lines.push(ICONS.gate + " <b>" + esc(g.playbookName) + "</b> · step " + ((g.stepIndex || 0) + 1) + "/" + (g.stepCount || "?") + " " + esc(g.stepLabel || "") + repHint);
        rows.push([
          btn(ICONS.approve + " Gate #" + (i + 1), "pb:approve:" + key, "success"),
          btn(ICONS.reject + " Reject #" + (i + 1), "pb:reject:" + key, "danger"),
        ]);
        if (rep?.missionId && openBtn) {
          rows.push([openBtn({ view: "missions", mission: rep.missionId, tab: "artifacts" }, ICONS.report + " Open Report")]);
        }
      });
    }
    for (const s of approvalSources) {
      let items = [];
      try { items = s.list() || []; } catch { items = []; }
      total += items.length;
      if (lines.length) lines.push("");
      lines.push("<b>" + esc(s.label || s.id) + "</b> · " + items.length);
      for (const it of items.slice(0, 5)) {
        lines.push("• " + esc(short(it.title || it.id, 80)) + (it.detail ? " — " + esc(short(it.detail, 120)) : ""));
        const r = typeof s.actions === "function" ? s.actions(it) : null;
        if (Array.isArray(r) && r.length) rows.push(r);
      }
    }
    if (!total) lines.push("Nothing pending right now.");
    rows.push(homeFooter("cp:approvals"));

    const card = renderRichCard({
      icon: ICONS.approvals,
      title: "Approvals",
      statusLine: "<b>" + total + "</b> pending",
      lines,
      footer: "Updated " + kyivTime(),
      buttons: rows,
    });
    return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
  }

  // ---------- Machines (Nodes) ----------
  function nodesPanel(pageArg = 1) {
    const ns = listNodes();
    if (!ns.length) {
      const card = renderRichCard({
        icon: ICONS.machines,
        title: "Machines",
        lines: ["No worker machines connected."],
        buttons: [homeFooter("cp:nodes")],
      });
      return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
    }
    const online = ns.filter((n) => n.status === "online").length;
    const { page, pages, items } = pageSlice(ns, pageArg);
    const lines = [];
    const drainBtns = [];
    for (const n of items) {
      const on = n.status === "online";
      lines.push(
        (on ? ICONS.online : ICONS.offline) + " <b>" + esc(n.name || n.id) + "</b> · " + (on ? "online" : "offline")
        + (n.draining ? " · " + ICONS.pause + " draining" : "")
        + "\n   CPU " + fmtCpu(n.cpuPercent) + " · RAM " + fmtRam(n.memUsedGb, n.memTotalGb)
        + " · slots " + (n.activeRuns ?? 0) + "/" + (n.maxSlots ?? "—")
      );
      drainBtns.push(
        btn(
          (n.draining ? ICONS.resume + " Undrain " : ICONS.pause + " Drain ") + short(n.name || n.id, 14),
          "cp:drain:" + ref(n.id) + ":" + (n.draining ? "0" : "1"),
          n.draining ? "success" : null
        )
      );
    }
    const rows = [...grid2(drainBtns)];
    const pager = pagerRow("cp:nodes", page, pages);
    if (pager) rows.push(pager);
    rows.push(homeFooter("cp:nodes:" + page));

    const card = renderRichCard({
      icon: ICONS.machines,
      title: "Machines",
      statusLine: "<b>" + online + "/" + ns.length + "</b> online" + (pages > 1 ? " · page " + page + "/" + pages : ""),
      lines,
      footer: "Updated " + kyivTime(),
      buttons: rows,
    });
    return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
  }

  // ---------- Spend ----------
  function spendPanel() {
    const state = getState() || {};
    const a = state.analytics || {};
    const lines = [];
    lines.push("Today: <b>" + usd((a.todayCostCents || 0) / 100) + "</b>");
    if (a.spend24hCents != null) {
      lines.push("24h: <b>" + usd(a.spend24hCents / 100) + "</b>" + (a.tokens24h ? " · " + fmtTokens(a.tokens24h) + " tok" : ""));
    }
    let budget = a.dailyBudgetUsd;
    try { if (budgets?.effective) budget = budgets.effective() ?? budget; } catch {}
    let pct = null;
    if (budget != null) {
      pct = budget > 0 ? Math.round(((a.todayCostCents || 0) / 100 / budget) * 100) : 0;
      lines.push("Daily budget: <b>" + usd(budget) + "</b> · <code>" + progressBar(pct, 10) + "</code>");
    }
    const ps = listProjects();
    if (ps.length) {
      const all = listMissions();
      lines.push("", "<b>" + ICONS.projects + " Missions by project</b>");
      for (const p of ps.slice(0, 6)) {
        const pm = missionsOfProject(p.id, all);
        const sum = pm.reduce((s, m) => s + Number(m.costUsd || 0), 0);
        lines.push(ICONS.projects + " " + esc(short(p.name, 24)) + " · <b>" + usd(sum) + "</b> · " + pm.length + " missions");
      }
    }
    const byAgent = Array.isArray(a.byAgent) ? a.byAgent.slice(0, 5) : [];
    if (byAgent.length) {
      lines.push("", "<b>" + ICONS.agents + " Top agents (24h)</b>");
      for (const x of byAgent) lines.push("· " + esc(x.name || x.agentId || "agent") + " · <b>" + usd((x.costCents || 0) / 100) + "</b>");
    }
    const active = listMissions().filter((m) => ACTIVE.has(m.status));
    if (active.length) {
      lines.push("", "<b>" + ICONS.missions + " Active missions</b>");
      for (const m of active.slice(0, 5)) lines.push("· " + esc(short(m.title, 30)) + " · " + usd(m.costUsd) + (m.budgetCapUsd ? " / " + usd(m.budgetCapUsd) : ""));
    }
    const card = renderRichCard({
      icon: ICONS.spend,
      title: "Spend",
      lines,
      footer: "Updated " + kyivTime(),
      buttons: [homeFooter("cp:spend")],
    });
    return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
  }

  // ---------- Triggers ----------
  function triggersPanel(pageArg = 1) {
    if (!triggers) {
      return { text: ICONS.triggers + " <b>Triggers</b>\nTriggers engine unavailable.", rows: [homeFooter()] };
    }
    const list = triggers.list();
    const paused = triggers.isPaused();
    const { page, pages, items } = pageSlice(list, pageArg);
    const lines = [];
    const rows = [];
    if (!list.length) {
      lines.push("No triggers configured yet.");
    } else {
      for (const t of items) {
        const dot = t.enabled ? ICONS.live : ICONS.offline;
        const kindIcon = triggerKindIcon(t.kind);
        const fires = Number(t.fireCount || 0);
        const last = t.lastResult?.status ? " · last: " + esc(t.lastResult.status) : "";
        lines.push(dot + " " + kindIcon + " <b>" + esc(short(t.name, 28)) + "</b> · " + fires + " fires" + last);
        const r = ref(t.id);
        rows.push([
          btn((t.enabled ? ICONS.disable + " Disable " : ICONS.enable + " Enable ") + short(t.name, 14), "cp:trgt:" + r),
          btn(ICONS.fire + " Fire", "cp:trgf:" + r, "primary"),
        ]);
      }
    }
    const pager = pagerRow("cp:triggers", page, pages);
    if (pager) rows.push(pager);

    const ctrl = [];
    if (!triggers.envPaused()) {
      ctrl.push(
        btn(
          paused ? ICONS.resume + " Resume All" : ICONS.pause + " Pause All",
          "cp:trgp:" + (paused ? "0" : "1"),
          paused ? "success" : "danger"
        )
      );
    }
    if (openBtn) ctrl.push(openBtn({ view: "triggers" }, ICONS.open + " Open Triggers"));
    if (ctrl.length) rows.push(ctrl);
    rows.push(homeFooter("cp:triggers:" + page));

    const card = renderRichCard({
      icon: ICONS.triggers,
      title: "Triggers",
      statusLine: "<b>" + list.length + "</b> configured" + (paused ? " · " + ICONS.pause + " <b>PAUSED</b>" : "") + (pages > 1 ? " · page " + page + "/" + pages : ""),
      lines,
      footer: "Updated " + kyivTime(),
      buttons: rows,
    });
    return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
  }

  // ---------- Commands ----------
  async function handleCommand(cmd, arg, chatId) {
    if (cmd === "start" || cmd === "panel" || cmd === "menu") return mainMenu();
    if (cmd === "help") {
      const card = buildHelpCard({ openBtn });
      return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
    }
    if (cmd === "projects" || cmd === "project") {
      if (arg) {
        const p = listProjects().find((x) => x.id === arg || x.name.toLowerCase() === arg.toLowerCase());
        if (p) return projectCard(p.id);
      }
      return projectsList(1);
    }
    if (cmd === "mission" && arg && !STATUS_FILTERS.some(([k]) => k === arg.trim().toLowerCase())) {
      if (!missions || typeof missions.create !== "function") {
        return { text: ICONS.failed + " Missions engine unavailable.", rows: [homeFooter()] };
      }
      const parsed = parseMissionCommand(arg, listProjects());
      if (!parsed || parsed.error) {
        return { text: ICONS.failed + " " + esc(parsed?.error || "Usage: /mission [@project] <goal>"), rows: [homeFooter()] };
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
      return missionsList(chatId, 1);
    }
    if (cmd === "pipeline") {
      if (!playbooks || typeof playbooks.start !== "function") {
        return { text: ICONS.failed + " Playbooks engine unavailable.", rows: [homeFooter()] };
      }
      const pbs = listPlaybooksSafe();
      const parsed = parsePipelineCommand(arg, pbs);
      if (!parsed || parsed.error) {
        const names = pbs.slice(0, 8).map((p) => "• <code>" + esc(p.id) + "</code> — " + esc(p.name)).join("\n");
        const card = renderRichCard({
          icon: ICONS.playbooks,
          title: "/pipeline <playbook> <task>",
          lines: [
            parsed?.error ? ICONS.failed + " " + esc(parsed.error) : null,
            names ? "Available playbooks:\n" + names : "No playbooks configured.",
          ],
          buttons: [homeFooter()],
        });
        return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
      }
      const run = playbooks.start(parsed.playbook.id, { task: parsed.task });
      const rows = [];
      if (openBtn) rows.push([openBtn({ view: "playbooks", run: run.id }, ICONS.open + " Open Run", "primary")]);
      rows.push(homeFooter());
      const card = renderRichCard({
        icon: ICONS.playbooks,
        title: "Pipeline started",
        statusLine: "<b>" + esc(parsed.playbook.name) + "</b>",
        subtitle: short(parsed.task, 200),
        footer: "Started " + kyivTime(),
        buttons: rows,
      });
      return { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options };
    }
    if (cmd === "triggers") return triggersPanel(1);
    if (cmd === "nodes" || cmd === "machines") return nodesPanel(1);
    if (cmd === "spend") return spendPanel();
    if (cmd === "approvals") return approvalsPanel();
    if (cmd === "cancel") {
      if (pending.delete(String(chatId))) return { text: ICONS.cancel + " Cancelled.", rows: [homeFooter()] };
      return null;
    }
    return null;
  }

  // ---------- Callbacks ----------
  async function handleCallback(query) {
    const data = String(query.data || "");
    if (!data.startsWith("cp:")) return null;
    const chatId = query.message?.chat?.id;
    const parts = data.split(":");
    const op = parts[1];
    const a1 = parts[2];
    const a2 = parts[3];
    try {
      if (op === "menu") return { panel: await mainMenu(), note: "Home" };
      if (op === "help") {
        const card = buildHelpCard({ openBtn });
        return { panel: { text: card.html, rows: card.rows, link_preview_options: card.link_preview_options }, note: "Help" };
      }
      if (op === "projects") return { panel: await projectsList(a1 || 1), note: "Projects" };
      if (op === "proj") return { panel: await projectCard(deref(a1)), note: "Project" };
      if (op === "projh") return { panel: await projectCard(deref(a1), { force: true }), note: "Health checked" };
      if (op === "missions") return { panel: missionsList(chatId, a1 || 1), note: "Missions" };
      if (op === "mproj") {
        const f = filterOf(chatId);
        f.projectId = deref(a1);
        f.status = "all";
        return { panel: missionsList(chatId, 1), note: "Missions" };
      }
      if (op === "mf") {
        if (STATUS_FILTERS.some(([k]) => k === a1)) filterOf(chatId).status = a1;
        return { panel: missionsList(chatId, 1), note: "Filter" };
      }
      if (op === "mp") {
        filterOf(chatId).projectId = a1 === "all" ? null : deref(a1);
        return { panel: missionsList(chatId, 1), note: "Filter" };
      }
      if (op === "msn") return { panel: missionCard(deref(a1)), note: "Mission" };
      if (op === "nodes") return { panel: nodesPanel(a1 || 1), note: "Machines" };
      if (op === "approvals") return { panel: approvalsPanel(), note: "Approvals" };
      if (op === "src") {
        const src = approvalSources.find((x) => x.id === a1);
        if (!src || typeof src.onAction !== "function") return { panel: approvalsPanel(), note: "Source not available" };
        const note = await src.onAction(a2, deref(parts[4]));
        return { panel: approvalsPanel(), note: note || "Done" };
      }
      if (op === "spend") return { panel: spendPanel(), note: "Spend" };
      if (op === "triggers") return { panel: triggersPanel(a1 || 1), note: "Triggers" };
      if (op === "trgt") {
        if (!triggers) throw new Error("triggers unavailable");
        const id = deref(a1);
        const cur = triggers.get(id);
        triggers.update(id, { enabled: !cur.enabled });
        return { panel: triggersPanel(1), note: cur.enabled ? "Disabled" : "Enabled" };
      }
      if (op === "trgf") {
        if (!triggers) throw new Error("triggers unavailable");
        const id = deref(a1);
        const res = triggers.fireManual(id, {});
        const st = res.run?.status || "fired";
        return { panel: triggersPanel(1), note: st === "fired" ? "Triggered!" : "Result: " + st };
      }
      if (op === "trgp") {
        if (!triggers) throw new Error("triggers unavailable");
        const nextPaused = a1 === "1";
        triggers.setPaused(nextPaused);
        return { panel: triggersPanel(1), note: nextPaused ? "All triggers paused" : "Triggers resumed" };
      }
      if (op === "drain") {
        const id = deref(a1);
        if (!nodes?.setDraining) throw new Error("nodes unavailable");
        const out = nodes.setDraining(id, a2 === "1");
        return { panel: nodesPanel(1), note: out.draining ? "Draining" : "Drain off" };
      }
      if (op === "nudge") {
        const id = deref(a1);
        const m = getMission(id);
        if (!m) throw new Error("mission not found");
        if (!ACTIVE.has(m.status)) throw new Error("mission is not active");
        pending.set(String(chatId), { kind: "nudge", id, messageId: query.message?.message_id || null, at: Date.now() });
        return {
          panel: {
            text: ICONS.nudge + " <b>Nudge</b> · " + esc(short(m.title, 50)) + "\nSend the nudge text as your next message, or /cancel.",
            rows: [[btn(ICONS.cancel + " Cancel", "cp:pcancel:" + ref(id), "danger")]],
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
            text: ICONS.add + " <b>New Mission</b> · " + ICONS.projects + " " + esc(p.name) + "\nSend the mission goal as your next message, or /cancel.",
            rows: [[btn(ICONS.cancel + " Cancel", "cp:pcancel", "danger")]],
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
      return { note: "Unknown action — tap Home to refresh", ok: false };
    } catch (e) {
      return { note: e.message || "failed", ok: false, alert: true };
    }
  }

  function isPanelMissionMessage(query) {
    const kb = query?.message?.reply_markup?.inline_keyboard || [];
    return kb.some((row) => row.some((b) => String(b.callback_data || "").startsWith("cp:")));
  }

  // ---------- Pending text input ----------
  async function handleText(chatId, text) {
    const key = String(chatId);
    const p = pending.get(key);
    if (!p) return null;
    pending.delete(key);
    if (Date.now() - p.at > PENDING_TTL_MS) return { text: ICONS.waiting + " Prompt expired. Open the panel again.", rows: [homeFooter()] };
    const body = String(text || "").trim();
    if (p.kind === "nudge") {
      try {
        const m = missions.nudge(p.id, body, "telegram");
        const card = missionCard(m.id);
        return { ...card, text: ICONS.nudge + " <b>Nudge sent</b>\n\n" + card.text };
      } catch (e) {
        return { text: ICONS.failed + " Nudge failed: " + esc(e.message || "error"), rows: [homeFooter()] };
      }
    }
    if (p.kind === "newmission") {
      try {
        const proj = getProject(p.id);
        const m = missions.create({
          goal: body,
          projectIds: [p.id],
          topologyId: proj?.defaultTopologyId || null,
        });
        const card = missionCard(m.id);
        return { ...card, text: ICONS.missions + " <b>Mission started</b>\n\n" + card.text };
      } catch (e) {
        return { text: ICONS.failed + " Could not start mission: " + esc(e.message || "error"), rows: [homeFooter()] };
      }
    }
    return null;
  }

  // ---------- Debounced environment DOWN/UP alerts ----------
  async function checkEnvironments(notifyFn, { force = true } = {}) {
    if (!projects?.list || !projects?.checkHealth || envBusy) return [];
    envBusy = true;
    const transitions = [];
    try {
      const store = readJson(ENV_STATE_FILE, null);
      const saved = store && typeof store === "object" ? { ...store } : {};
      let dirty = false;
      for (const p of listProjects()) {
        const envs = (p.environments || []).filter((e) => e.healthzUrl);
        if (!envs.length) continue;
        const checks = await healthOf(p.id, force);
        for (const env of envs) {
          const c = checks.find((x) => x.envId === env.id);
          const key = p.id + ":" + env.id;
          const { state, transition } = stepEnvState(saved[key], c?.status);
          saved[key] = state;
          dirty = true;
          if (!transition) continue;
          const down = transition.to === "down";
          const card = renderRichCard({
            icon: down ? ICONS.down : ICONS.live,
            title: p.name + " · " + env.name + (down ? " is DOWN" : " recovered"),
            lines: [
              down
                ? (c?.error ? esc(short(c.error, 160)) : "Health check failed")
                : (c?.latencyMs != null ? "Responding in <b>" + c.latencyMs + "ms</b>" : "Healthy again"),
              env.url ? "<a href=\"" + esc(env.url) + "\">" + esc(env.url) + "</a>" : null,
            ],
            footer: "Checked " + kyivTime(),
            buttons: [[btn(ICONS.projects + " Open " + short(p.name, 16), "cp:proj:" + ref(p.id)), btn(ICONS.home + " Home", "cp:menu")]],
          });
          transitions.push({ projectId: p.id, envId: env.id, ...transition });
          if (typeof notifyFn === "function") {
            await notifyFn(card.html, card.rows, { category: "environments", critical: down }).catch(() => {});
          }
        }
      }
      if (dirty) try { writeJson(ENV_STATE_FILE, saved); } catch {}
    } finally {
      envBusy = false;
    }
    return transitions;
  }

  function startEnvWatch(notifyFn) {
    if (envTimer) return;
    envTimer = setInterval(() => { checkEnvironments(notifyFn).catch(() => {}); }, ENV_WATCH_INTERVAL_MS);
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
    triggersPanel,
    handleCommand,
    handleCallback,
    handleText,
    isPanelMissionMessage,
    registerApprovalSource,
    sourceButton,
    checkEnvironments,
    startEnvWatch,
  };
}
