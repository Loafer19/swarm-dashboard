import React, { useCallback, useEffect, useRef, useState } from "react";
import { Clock, ExternalLink, GitPullRequest, Pencil, Workflow } from "lucide-react";
import { Badge, Hint, Toggle } from "../ui/index.js";
import { LoadError } from "../ui/LoadError.jsx";
import { pushToast } from "../toast.js";
import { onWsMessage } from "../wsBus.js";
import {
  automationsWhenListFails,
  friendlyAutomationError,
  listProjectAutomations,
  mergeAutomation,
  postProjectAutomation,
  presentAutomation,
  toggleRequest,
} from "./projectAutomations.js";

const ICONS = {
  "pr-review": GitPullRequest,
  "weekly-audit": Clock,
};

function triggerEvent(msg) {
  if (!msg) return false;
  if (msg.type === "trigger" || msg.type === "trigger_deleted" || msg.type === "trigger_run" || msg.type === "triggers_settings" || msg.type === "sync_reset") return true;
  return msg.type === "sync_replay" && msg.entity === "trigger";
}

export default function ProjectAutomations({ projectId }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyKey, setBusyKey] = useState("");
  const writeGen = useRef(0);
  const loadGen = useRef(0);
  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  const load = useCallback(async ({ reset = false } = {}) => {
    const project = projectRef.current;
    if (!project) return;
    const ticket = ++loadGen.current;
    const writeAtStart = writeGen.current;
    if (reset) {
      setLoading(true);
      setItems([]);
      setError("");
      setNotice("");
    }
    try {
      const res = await listProjectAutomations(project);
      if (ticket !== loadGen.current || writeAtStart !== writeGen.current || project !== projectRef.current) return;
      setItems(Array.isArray(res?.automations) ? res.automations : []);
      setError("");
      setNotice("");
    } catch (ex) {
      if (ticket !== loadGen.current || project !== projectRef.current) return;
      const message = ex?.message || "Request failed";
      const fallback = automationsWhenListFails(message);
      if (fallback) {
        setItems(fallback.automations);
        setNotice(fallback.notice);
        setError("");
      } else if (reset) {
        setError(message);
      } else pushToast({ ok: false, text: friendlyAutomationError(message) });
    } finally {
      if (ticket === loadGen.current && project === projectRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setBusyKey("");
    load({ reset: true });
  }, [projectId, load]);

  useEffect(() => {
    let timer = null;
    const off = onWsMessage((msg) => {
      if (!triggerEvent(msg) || timer) return;
      timer = setTimeout(() => {
        timer = null;
        load();
      }, 400);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  const onToggle = async (item, nextEnabled) => {
    const action = toggleRequest(item, nextEnabled);
    if (!action || !projectId || busyKey) return;
    setBusyKey(item.templateKey);
    try {
      const res = await postProjectAutomation(projectId, item.templateKey, action);
      if (projectRef.current !== projectId) return;
      writeGen.current += 1;
      const automation = res?.automation;
      if (automation?.templateKey) setItems((rows) => mergeAutomation(rows, automation));
      else await load();
      const enabled = automation?.enabled === true;
      if (!automation || enabled !== (action === "enable")) {
        pushToast({
          ok: false,
          text: automation?.managed === false
            ? "This uses an existing trigger. Open it to change it."
            : "Automation did not change.",
        });
      } else {
        pushToast({ ok: true, text: (automation.label || "Automation") + (enabled ? " on" : " off") });
      }
    } catch (ex) {
      if (projectRef.current === projectId) {
        writeGen.current += 1;
        pushToast({ ok: false, text: friendlyAutomationError(ex?.message) });
      }
    } finally {
      if (projectRef.current === projectId) setBusyKey("");
    }
  };

  return (
    <section className="glass p-4 space-y-3" data-project-automations="1" aria-labelledby="project-automations-title">
      <div id="project-automations-title" className="mono uppercase tracking-[0.22em]" style={{ fontSize: "var(--font-size-2xs)", color: "var(--text-muted)" }}>
        Automations
      </div>
      {loading && <div className="ui-state" role="status">Loading automations…</div>}
      {!loading && error && (
        <LoadError compact title="automations" message={friendlyAutomationError(error)} onRetry={() => load({ reset: true })} />
      )}
      {!loading && !error && notice && <p className="automation-note" role="status">{notice}</p>}
      {!loading && !error && items.length === 0 && (
        <div className="ui-state" role="status">No automations</div>
      )}
      {!loading && !error && items.length > 0 && (
        <ul className="m-0 list-none p-0">
          {items.map((item) => {
            const view = presentAutomation(item);
            const Icon = ICONS[view.templateKey] || Workflow;
            const switchLabel = view.label + (view.locked ? ", existing trigger" : "");
            const control = (
              <Toggle
                checked={view.enabled}
                disabled={view.locked || busyKey === view.templateKey}
                onCheckedChange={(on) => onToggle(item, on)}
                ariaLabel={switchLabel}
              />
            );
            return (
              <li
                key={view.templateKey || view.label}
                className="flex flex-col gap-1 border-t py-2 first:border-t-0 first:pt-0"
                style={{ borderColor: "var(--border)" }}
                data-automation={view.templateKey}
                data-automation-enabled={view.enabled ? "1" : "0"}
                data-automation-managed={view.locked ? "0" : "1"}
              >
                <div className="flex items-center justify-between gap-3" style={{ minHeight: "var(--touch-min)" }}>
                  <div className="flex min-w-0 items-center gap-2">
                    <Icon size={16} strokeWidth={1.75} aria-hidden="true" style={{ color: "var(--accent)" }} />
                    <span className="automation-label truncate" style={{ color: "var(--text)", fontSize: "var(--font-size-sm)", fontWeight: 600 }}>{view.label}</span>
                  </div>
                  {view.locked ? (
                    <Hint content="Already covered by an existing trigger">
                      <span className="inline-flex items-center" style={{ minHeight: "var(--touch-min)" }}>{control}</span>
                    </Hint>
                  ) : control}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1" style={{ color: "var(--text-muted)", fontSize: "var(--font-size-xs)" }}>
                  {view.hasRun ? (
                    view.timeText ? <time className="mono" dateTime={view.ranAt}>{view.timeText}</time> : null
                  ) : (
                    <span className="mono">No runs</span>
                  )}
                  {view.statusLabel ? <Badge variant={view.statusVariant}>{view.statusLabel}</Badge> : null}
                  {view.missionHref ? (
                    <a className="automation-link" href={view.missionHref} data-automation-mission={view.templateKey} aria-label={"Open mission for " + view.label}>
                      <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" /> Mission
                    </a>
                  ) : null}
                  {view.editHref ? (
                    <a className="automation-link" href={view.editHref} data-automation-edit={view.templateKey} aria-label={"Edit " + view.label}>
                      <Pencil size={14} strokeWidth={1.75} aria-hidden="true" /> Edit
                    </a>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
