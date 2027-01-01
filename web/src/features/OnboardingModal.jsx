import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Bot, Check, Circle, Clock, Copy, ExternalLink, Folder, GitPullRequest, Inbox, Play, Send, Server, ShieldCheck, Workflow, X, Zap } from "lucide-react";
import { api } from "../api.js";
import { Button, DetailBack } from "../ui/index.js";
import { OverlayHeader } from "../ui/DrawerShell.jsx";
import "./onboarding.css";

const STEPS = ["What is Swarm", "How to start", "Telegram", "Checklist"];
const DISMISS_KEY = "swarm.onboarding.dismissed";
const CARD_KEY = "swarm.onboarding.cardDismissed";

export function onboardingDismissed() {
  try { return localStorage.getItem(DISMISS_KEY) === "1"; } catch { return false; }
}
export function setOnboardingDismissed() {
  try { localStorage.setItem(DISMISS_KEY, "1"); } catch { /* ignore */ }
}

const DEFINITIONS = [
  ["Project", "a repository (or several) with its memory scope and default topology."],
  ["Mission", "a goal the Supervisor breaks into parallel worker tasks."],
  ["Playbook", "a fixed DAG of steps that runs the same way every time."],
  ["Topology", "who is on the team: roles, agents and how they hand off."],
  ["Trigger", "starts a mission or playbook on a schedule, webhook or event."],
  ["Node", "a machine that runs agents: the hub itself or a remote one over Tailscale."],
  ["Memory", "facts and decisions agents keep and reuse across runs."],
];

function FlowDiagram() {
  return (
    <div className="ob-flow" role="img" aria-label="Project to mission, playbook or trigger, to supervisor, to workers, to pull request, to your approval">
      <div className="ob-node ob-node-project"><Folder size={15} /><span>Project</span><small>repo</small></div>
      <div className="ob-arrow" aria-hidden="true" />
      <div className="ob-branch">
        <div className="ob-node"><Play size={14} /><span>Mission</span></div>
        <div className="ob-node"><Workflow size={14} /><span>Playbook</span></div>
        <div className="ob-node"><Zap size={14} /><span>Trigger</span></div>
      </div>
      <div className="ob-arrow" aria-hidden="true" />
      <div className="ob-node ob-node-sup"><Bot size={15} /><span>Supervisor</span><small>plans &amp; steers</small></div>
      <div className="ob-arrow" aria-hidden="true" />
      <div className="ob-node ob-node-workers">
        <Server size={15} /><span>Workers</span>
        <small>agents on nodes</small>
        <span className="ob-chips"><i>local</i><i>remote · Tailscale</i></span>
      </div>
      <div className="ob-arrow" aria-hidden="true" />
      <div className="ob-node"><GitPullRequest size={15} /><span>PR</span></div>
      <div className="ob-arrow" aria-hidden="true" />
      <div className="ob-node ob-node-approve"><ShieldCheck size={15} /><span>Your approval</span><small className="ob-node-channels"><span><Inbox size={11} /> Inbox</span><span><Send size={11} /> Telegram</span></small></div>
    </div>
  );
}

function ScreenStructure() {
  return (
    <div className="ob-screen" data-ob-screen="1">
      <FlowDiagram />
      <dl className="ob-defs">
        {DEFINITIONS.map(([term, def]) => (
          <div key={term} className="ob-def"><dt>{term}</dt><dd>{def}</dd></div>
        ))}
      </dl>
    </div>
  );
}

function ScreenStart({ onPick }) {
  const cards = [
    { id: "mission", icon: <Play size={18} />, title: "Mission", line: "Describe a goal", example: "“Add rate limiting to the public API and open a PR”", cta: "New mission" },
    { id: "playbook", icon: <Workflow size={18} />, title: "Playbook", line: "Fixed steps", example: "Plan → implement → review → PR, same every run", cta: "New playbook" },
    { id: "trigger", icon: <Zap size={18} />, title: "Trigger", line: "On schedule, webhook or event", example: "Every night at 02:00, or when a GitHub PR gets a label", cta: "New trigger" },
  ];
  return (
    <div className="ob-screen" data-ob-screen="2">
      <div className="ob-cards">
        {cards.map((c) => (
          <div key={c.id} className="ob-card" data-ob-card={c.id}>
            <div className="ob-card-icon">{c.icon}</div>
            <div className="ob-card-title">{c.title}</div>
            <div className="ob-card-line">{c.line}</div>
            <div className="ob-card-example">{c.example}</div>
            <Button variant="primary" size="sm" onClick={() => onPick(c.id)} data-ob-pick={c.id}>{c.cta} <ArrowRight size={13} /></Button>
          </div>
        ))}
      </div>
    </div>
  );
}

const BOTFATHER_STEPS = "Open @BotFather → Mini App → your bot → Bot Settings → enable Bot Management Mode";

function ScreenTelegram({ status, managed, busy, onCreate, onPaste, onRefresh }) {
  const connected = Boolean(status?.configured && status?.enabled !== false);
  const created = managed?.lastCreated && !managed.lastCreated.ignored && !managed.lastCreated.pending ? managed.lastCreated : null;
  const pending = !connected ? managed?.pendingAdoption || null : null;
  const [confirming, setConfirming] = useState(false);
  async function confirmAdopt() {
    if (!pending) return;
    setConfirming(true);
    try {
      await api("/api/telegram/managed-adopt", { method: "POST", body: JSON.stringify({ botId: pending.botId }) });
      await onRefresh();
    } finally {
      setConfirming(false);
    }
  }
  const fallback = managed && !managed.link;
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!waiting) return undefined;
    const t = setInterval(onRefresh, 3000);
    return () => clearInterval(t);
  }, [waiting, onRefresh]);
  useEffect(() => { if (created) setWaiting(false); }, [created]);

  return (
    <div className="ob-screen ob-tg" data-ob-screen="3">
      <div className="ob-tg-status" data-ob-tg-status={connected ? "connected" : "off"}>
        <span className={"ob-dot " + (connected ? "is-on" : "")} />
        <div>
          <div className="ob-tg-title">{connected ? "Telegram connected" : status?.tokenSet ? "Bot saved, chat not linked yet" : "Telegram not connected"}</div>
          <div className="ob-muted">{connected ? "Approvals, alerts and /mission commands work in your chat." : "Get approvals and alerts in chat, and start missions with /mission."}</div>
        </div>
      </div>

      <div className="ob-tg-steps" aria-hidden="true">
        <span><i>1</i> Tap the button</span><b>→</b><span><i>2</i> Confirm in Telegram</span><b>→</b><span><i>3</i> Swarm links the bot</span>
      </div>

      {pending && (
        <div className="ob-note" data-ob-managed-pending="1">
          <span>Bot @{pending.username || pending.botId} created by chat {pending.creatorId || "unknown"}. Confirm to link this hub.</span>
          <Button variant="primary" size="sm" onClick={confirmAdopt} disabled={confirming} data-ob-confirm-adopt="1">
            {confirming ? "Linking…" : "Confirm link"}
          </Button>
        </div>
      )}

      {created && (
        <div className="ob-note is-ok" data-ob-managed-created="1">
          <Check size={14} /> Bot @{created.username || created.botId} created{created.adopted ? " and linked to this hub." : ". This hub keeps its current bot."}
        </div>
      )}

      {managed?.link ? (
        <div className="ob-tg-actions">
          <a
            className="ob-btn-primary"
            href={managed.link}
            target="_blank"
            rel="noreferrer"
            data-ob-create-bot="1"
            onClick={() => setWaiting(true)}
          >
            <Send size={14} /> Create a Telegram bot <ExternalLink size={12} />
          </a>
          <span className="ob-muted">via @{managed.managerUsername}{waiting ? " · waiting for Telegram…" : ""}</span>
        </div>
      ) : (
        <div className="ob-tg-actions">
          <Button variant="secondary" size="sm" onClick={onCreate} disabled={busy} data-ob-check-manager="1">
            <Send size={14} /> {busy ? "Checking…" : "Create a Telegram bot"}
          </Button>
        </div>
      )}

      {fallback && managed.reason === "no_manager" && (
        <div className="ob-note" data-ob-fallback="no_manager">
          No manager bot yet. Paste an existing bot token below first; that bot can then create new bots with one tap.
        </div>
      )}
      {fallback && managed.reason === "management_mode_off" && (
        <div className="ob-note" data-ob-fallback="management_mode_off">
          <div><b>@{managed.managerUsername}</b> cannot manage bots yet.</div>
          <div>{BOTFATHER_STEPS}</div>
        </div>
      )}
      {fallback && managed.reason === "manager_unreachable" && (
        <div className="ob-note" data-ob-fallback="manager_unreachable">Could not reach Telegram with the saved bot token. Check the token or paste a new one below.</div>
      )}
      {managed?.lastError && !fallback && <div className="ob-note">{managed.lastError}</div>}

      <button type="button" className="ob-link" onClick={onPaste} data-ob-paste-token="1">Already have a bot? Paste token</button>
    </div>
  );
}

export function ChecklistItems({ checklist, onGo, compact = false }) {
  return (
    <ul className={"ob-checklist" + (compact ? " is-compact" : "")}>
      {(checklist || []).map((c) => {
        const Icon = c.done ? Check : Circle;
        return (
          <li key={c.id} className={c.done ? "is-done" : ""} data-ob-check={c.id} data-done={c.done ? "1" : "0"}>
            <span className="ob-check-icon"><Icon size={compact ? 12 : 14} /></span>
            <button type="button" className="ob-check-text" onClick={() => onGo && !c.done && onGo(c)} disabled={!onGo || c.done}>
              <span className="ob-check-label">{c.label}{c.optional ? <em> · optional</em> : null}</span>
              {!compact && <span className="ob-muted">{c.hint}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function ScreenChecklist({ data, onGo }) {
  return (
    <div className="ob-screen" data-ob-screen="4">
      <div className="ob-progress mono">{data ? data.doneCount + " / " + data.totalCount + " done" : "Loading…"}</div>
      <ChecklistItems checklist={data?.checklist} onGo={onGo} />
      <div className="ob-muted ob-foot-note">You can reopen this from the “?” button → Getting started.</div>
    </div>
  );
}

export default function OnboardingModal({ onClose, onPick, onChecklistGo, onPasteToken }) {
  const [step, setStep] = useState(0);
  const [data, setData] = useState(null);
  const [tg, setTg] = useState(null);
  const [managed, setManaged] = useState(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef(null);

  const refresh = useCallback(() => {
    api("/api/onboarding").then(setData).catch(() => {});
    api("/api/telegram/status").then(setTg).catch(() => {});
  }, []);
  const refreshManaged = useCallback(() => {
    api("/api/telegram/managed-link").then(setManaged).catch(() => setManaged({ reason: "manager_unreachable" }));
    refresh();
  }, [refresh]);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => { if (step === 2 && !managed) refreshManaged(); }, [step, managed, refreshManaged]);
  useEffect(() => { if (step === 3) refresh(); }, [step, refresh]);
  useEffect(() => { ref.current?.focus(); }, []);

  const finish = useCallback(async (completed) => {
    setOnboardingDismissed();
    if (completed) { try { await api("/api/onboarding/complete", { method: "POST", body: "{}" }); } catch { /* ignore */ } }
    onClose();
  }, [onClose]);

  const onKey = (e) => {
    const tag = e.target?.tagName?.toLowerCase();
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); return; }
    if (tag === "input" || tag === "textarea") return;
    if (e.key === "ArrowRight" && step < STEPS.length - 1) { e.preventDefault(); setStep(step + 1); }
    if (e.key === "ArrowLeft" && step > 0) { e.preventDefault(); setStep(step - 1); }
  };

  return (
    <div className="ob-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) finish(false); }}>
      <div className="ob-modal" role="dialog" aria-modal="true" aria-labelledby="ob-title" tabIndex={-1} ref={ref} onKeyDown={onKey} data-onboarding="1">
        <OverlayHeader
          title="Getting started"
          titleId="ob-title"
          subtitle={"Step " + (step + 1) + " of " + STEPS.length + " · " + STEPS[step]}
          close={<button type="button" className="drawer-close-btn" onClick={() => finish(false)} aria-label="Close onboarding"><X size={14} strokeWidth={1.75} /></button>}
        />
        <div className="ob-steps" role="tablist" aria-label="Onboarding steps">
          {STEPS.map((s, i) => (
            <button key={s} type="button" role="tab" aria-selected={i === step} className={"ob-step" + (i === step ? " is-active" : i < step ? " is-past" : "")} onClick={() => setStep(i)} data-ob-step={i + 1}>
              <span className="ob-step-num">{i < step ? <Check size={11} /> : i + 1}</span><span className="ob-step-label">{s}</span>
            </button>
          ))}
        </div>
        <div className="ob-body scroll-thin">
          {step === 0 && <ScreenStructure />}
          {step === 1 && <ScreenStart onPick={(kind) => { setOnboardingDismissed(); onPick(kind); }} />}
          {step === 2 && <ScreenTelegram status={tg} managed={managed} busy={busy} onRefresh={refreshManaged} onPaste={() => { setOnboardingDismissed(); onPasteToken(); }} onCreate={async () => { setBusy(true); try { setManaged(await api("/api/telegram/managed-link")); } catch { setManaged({ reason: "manager_unreachable" }); } finally { setBusy(false); } }} />}
          {step === 3 && <ScreenChecklist data={data} onGo={(c) => { setOnboardingDismissed(); onChecklistGo(c); }} />}
        </div>
        <footer className="ob-foot">
          <button type="button" className="ob-link" onClick={() => finish(false)} data-ob-skip="1">Skip</button>
          <div className="ob-foot-nav">
            <DetailBack onClick={() => setStep(step - 1)} disabled={step === 0} data-ob-back="1" aria-label="Previous step"><ArrowLeft size={14} strokeWidth={1.75} /> Back</DetailBack>
            {step < STEPS.length - 1
              ? <Button variant="primary" size="sm" onClick={() => setStep(step + 1)} data-ob-next="1">Next <ArrowRight size={13} /></Button>
              : <Button variant="primary" size="sm" onClick={() => finish(true)} data-ob-done="1"><Check size={13} /> Done</Button>}
          </div>
        </footer>
      </div>
    </div>
  );
}

export function GettingStartedCard({ onOpen, onGo }) {
  const [data, setData] = useState(null);
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(CARD_KEY) === "1"; } catch { return false; } });
  useEffect(() => {
    if (hidden) return undefined;
    let alive = true;
    const load = () => api("/api/onboarding").then((d) => { if (alive) setData(d); }).catch(() => {});
    load();
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    const t = setInterval(load, 60000);
    return () => { alive = false; window.removeEventListener("focus", onFocus); clearInterval(t); };
  }, [hidden]);
  if (hidden || !data || data.allDone) return null;
  return (
    <section className="ob-card-gs glass" data-getting-started="1" aria-label="Getting started">
      <div className="ob-card-gs-head">
        <div className="ob-card-gs-title"><Clock size={14} /> Getting started <span className="mono ob-muted">{data.doneCount}/{data.totalCount}</span></div>
        <div className="ob-card-gs-actions">
          <button type="button" className="ob-link" onClick={onOpen}>Open guide</button>
          <button type="button" className="ob-close" aria-label="Dismiss getting started" onClick={() => { try { localStorage.setItem(CARD_KEY, "1"); } catch { /* ignore */ } setHidden(true); }}><X size={14} /></button>
        </div>
      </div>
      <ChecklistItems checklist={data.checklist} onGo={onGo} compact />
    </section>
  );
}
