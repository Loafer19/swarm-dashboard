import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronUp, Copy, Pause, Play, Plus, RefreshCw, Server } from "lucide-react";
import { deleteWorkerNode, listWorkers, refreshWorkerRepos, setWorkerDraining } from "../api.js";
import { pushToast } from "../toast.js";
import { isWsLive, onWsMessage } from "../wsBus.js";
import { Badge, Button, ConfirmDeleteButton, CopyButton, Hint, Panel } from "../ui/index.js";
import {
  WORKERS_POLL_MS,
  isNodeOnline,
  nodeDisplayName,
  nodeStatusLabel,
  safeConnectCommand,
  slotCounts,
  textList,
} from "./workerNodes.js";

function formatWhen(iso) {
  if (!iso) return "never";
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "unknown";
  const s = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

function ChipList({ items, empty }) {
  if (!items.length) return <span className="nodes-muted">{empty}</span>;
  return (
    <ul className="nodes-chips">
      {items.map((item, i) => (
        <li key={item + ":" + i} className="nodes-chip inline-flex items-center">
          <span className="truncate max-w-[200px]">{item}</span>
        </li>
      ))}
    </ul>
  );
}

// Repo chips show the repo name; the full path is kept for the tooltip and
// click-to-copy. No copy icon is rendered, so chips stay clean at rest.
function repoEntries(value) {
  const list = Array.isArray(value) ? value : value == null || value === "" ? [] : [value];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (item == null || item === "") continue;
    let label = "";
    let full = "";
    if (typeof item === "object") {
      full = String(item.path || "").trim();
      label = String(item.name || "").trim();
    } else {
      full = String(item).trim();
    }
    if (!label) label = full.split(/[\\/]/).filter(Boolean).pop() || full;
    if (!full) full = label;
    if (!label) continue;
    const key = label + "\u0000" + full;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label, path: full });
  }
  return out;
}

async function copyText(text) {
  try {
    await navigator.clipboard?.writeText(String(text));
    return true;
  } catch {
    return false;
  }
}

function RepoChips({ items, empty }) {
  const [copiedKey, setCopiedKey] = useState("");
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!items.length) return <span className="nodes-muted">{empty}</span>;
  const onCopy = async (entry, key) => {
    const ok = await copyText(entry.path);
    if (!ok) {
      pushToast({ ok: false, text: "Clipboard unavailable" });
      return;
    }
    window.clearTimeout(timer.current);
    setCopiedKey(key);
    pushToast({ ok: true, text: "Copied " + entry.path });
    timer.current = window.setTimeout(() => setCopiedKey(""), 1500);
  };
  return (
    <ul className="nodes-chips">
      {items.map((entry, i) => {
        const key = entry.label + ":" + i;
        const copied = copiedKey === key;
        const extra = entry.path && entry.path !== entry.label ? entry.path : "";
        const btn = (
          <button
            type="button"
            className={"nodes-chip nodes-chip-btn inline-flex items-center gap-1" + (copied ? " is-copied" : "")}
            onClick={() => onCopy(entry, key)}
            aria-label={"Copy repo path " + entry.path}
            data-action="copy-repo"
          >
            <span className="truncate max-w-[200px]">{entry.label}</span>
            {copied && <Check size={11} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />}
          </button>
        );
        return (
          <li key={key} className="inline-flex max-w-full">
            {extra ? <Hint content={extra} side="top">{btn}</Hint> : btn}
          </li>
        );
      })}
    </ul>
  );
}

function fmtPct(n) {
  const v = Math.round(Number(n) * 10) / 10;
  if (!Number.isFinite(v)) return "—";
  return (Number.isInteger(v) ? String(v) : v.toFixed(1)) + "%";
}

function fmtGb(n) {
  if (n == null || n === "") return null;
  const v = Math.round(Number(n) * 10) / 10;
  if (!Number.isFinite(v)) return null;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function cpuMetric(node) {
  const cpu = Number(node?.cpuPercent);
  if (node?.cpuPercent != null && Number.isFinite(cpu)) {
    const value = Math.max(0, Math.min(100, cpu));
    return { value, text: fmtPct(value), title: "CPU " + fmtPct(value) };
  }
  const load = Array.isArray(node?.loadAvg) ? node.loadAvg.map((n) => Number(n)) : [];
  const one = load[0];
  if (Number.isFinite(one) && one >= 0) {
    const cpus = Math.max(1, Number(node?.cpus) || 1);
    const value = Math.max(0, Math.min(100, (one / cpus) * 100));
    const title = load.every((n) => Number.isFinite(n)) ? "Load average " + load.map((n) => n.toFixed(2)).join(" ") : "Load average " + one.toFixed(2);
    return { value, text: "load " + one.toFixed(2), title };
  }
  return { value: null, text: "—", title: "CPU unavailable" };
}

function memMetric(node) {
  const used = fmtGb(node?.memUsedGb);
  const total = fmtGb(node?.memTotalGb);
  const usedN = Number(node?.memUsedGb);
  const totalN = Number(node?.memTotalGb);
  if (used && total && Number.isFinite(totalN) && totalN > 0) {
    const value = Math.max(0, Math.min(100, (usedN / totalN) * 100));
    return { value, text: used + " / " + total + " GB", title: "Memory " + used + " of " + total + " GB" };
  }
  if (used) return { value: null, text: used + " GB", title: "Memory used " + used + " GB" };
  return { value: null, text: "—", title: "Memory unavailable" };
}

function MiniBar({ label, metric }) {
  const known = metric.value != null && Number.isFinite(metric.value);
  const pct = known ? Math.max(0, Math.min(100, metric.value)) : 0;
  return (
    <div className="nodes-meter">
      <div className="nodes-meter-head">
        <span>{label}</span>
        <span>{metric.text}</span>
      </div>
      <div
        className="nodes-meter-track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={known ? Math.round(pct) : undefined}
        aria-valuetext={metric.title}
        title={metric.title}
      >
        <div className={"nodes-meter-fill" + (known && pct >= 85 ? " is-hot" : "")} style={{ width: pct + "%" }} />
      </div>
    </div>
  );
}

function NodeCard({ node, hubRepos = [], onRemove, onRefresh, onDrain, refreshing = false, drainBusy = false }) {
  const online = isNodeOnline(node);
  const status = nodeStatusLabel(node);
  const name = nodeDisplayName(node);
  const slots = slotCounts(node);
  const clis = textList(node.clis);
  const ownRepos = repoEntries(node.repos);
  const isLocalHub = String(node.id) === "local";
  const repos = ownRepos.length > 0 ? ownRepos : (isLocalHub ? repoEntries(hubRepos) : []);
  const hostname = String(node.hostname || "").trim() || "—";
  const os = String(node.os || "").trim() || "—";
  const repoEmpty = isLocalHub
    ? "Configured via SWARM_REPOS_DIR or agent repo paths"
    : "None detected";

  return (
    <Panel
      as="article"
      hover
      role="listitem"
      className={"nodes-card" + (online ? " is-online" : " is-offline") + (node.draining ? " is-draining" : "")}
      data-node-id={node.id}
      data-status={status}
      data-draining={node.draining ? "1" : "0"}
      aria-label={name + ", " + status + (node.draining ? ", draining" : "")}
    >
      <div className="nodes-card-head">
        <div className="nodes-copy-host flex items-center gap-1.5 min-w-0">
          <h3 className="nodes-name">{name}</h3>
          <CopyButton value={String(node.id)} label={"Copy node ID (" + node.id + ")"} />
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {node.draining && <span className="nodes-drain-badge" data-draining-badge="1">DRAINING</span>}
          <Badge variant={online ? "idle" : "error"} dot pulse={online}>{status}</Badge>
          {!isLocalHub && !online && slots.active === 0 && onRemove && (
            <ConfirmDeleteButton
              iconOnly
              tooltip="Remove offline node"
              ariaLabel={"Remove offline node " + name}
              dataAction="remove-node"
              onConfirm={() => onRemove(node)}
            />
          )}
        </div>
      </div>
      {!online && (
        <p className="nodes-offline-note">Offline · last heartbeat {formatWhen(node.lastHeartbeatAt)}</p>
      )}
      <div className="nodes-meters">
        <MiniBar label="CPU" metric={cpuMetric(node)} />
        <MiniBar label="RAM" metric={memMetric(node)} />
      </div>
      <dl className="nodes-meta">
        <div>
          <dt>Slots</dt>
          <Hint content={slots.active + " active runs of " + slots.max + " concurrent worker slots"} side="top">
            <dd aria-label={"Active runs " + slots.active + " of " + slots.max + " slots"}>{slots.active} / {slots.max} busy</dd>
          </Hint>
        </div>
        <div className="nodes-copy-host">
          <dt>Hostname</dt>
          <dd className="flex items-center gap-1 min-w-0">
            <span className="truncate">{hostname}</span>
            {hostname !== "—" && <CopyButton value={hostname} label="Copy hostname" />}
          </dd>
        </div>
        <div>
          <dt>OS</dt>
          <dd>{os}</dd>
        </div>
        <div>
          <dt>Heartbeat</dt>
          <dd>{formatWhen(node.lastHeartbeatAt)}</dd>
        </div>
      </dl>
      <div className="nodes-block">
        <div className="nodes-k">CLIs</div>
        <ChipList items={clis} empty="None detected" />
      </div>
      <div className="nodes-block">
        <div className="nodes-k">Repos</div>
        <RepoChips items={repos} empty={repoEmpty} />
      </div>
      <div className="nodes-actions">
        <Button
          variant="secondary"
          size="sm"
          disabled={refreshing}
          aria-busy={refreshing}
          aria-label={"Refresh repos on " + name}
          data-action="refresh-repos"
          onClick={() => onRefresh?.(node)}
        >
          <RefreshCw size={14} strokeWidth={1.75} className={refreshing ? "shrink-0 msn-loading-spin" : "shrink-0"} />
          Refresh repos
        </Button>
        <Button
          variant={node.draining ? "primary" : "secondary"}
          size="sm"
          disabled={drainBusy}
          aria-pressed={Boolean(node.draining)}
          aria-label={(node.draining ? "Resume " : "Drain ") + name}
          data-action={node.draining ? "resume-node" : "drain-node"}
          onClick={() => onDrain?.(node, !node.draining)}
        >
          {node.draining
            ? <Play size={14} strokeWidth={1.75} className="shrink-0" />
            : <Pause size={14} strokeWidth={1.75} className="shrink-0" />}
          {node.draining ? "Resume" : "Drain"}
        </Button>
      </div>
    </Panel>
  );
}

function ConnectCommand({ command }) {
  const cmdRef = useRef(null);
  const timerRef = useRef(0);
  const [copyState, setCopyState] = useState("");

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const selectCommand = () => {
    const el = cmdRef.current;
    if (!el || typeof document === "undefined") return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
  };

  const onCopy = async () => {
    if (!command) return;
    window.clearTimeout(timerRef.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(command);
      setCopyState("copied");
    } catch {
      setCopyState("manual");
      selectCommand();
    }
    timerRef.current = window.setTimeout(() => setCopyState(""), 1800);
  };

  return (
    <Panel as="section" className="nodes-connect" aria-label="Connect a remote node">
      <div className="nodes-connect-head">
        <div className="min-w-0">
          <div className="nodes-k">Add an Omarchy / Linux node</div>
          <p className="nodes-muted">
            One line from the hub. The token stays in <code>$SWARM_WORKER_TOKEN</code> and is never shown here.
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={onCopy}
          disabled={!command}
          aria-label={copyState === "copied" ? "Copied connect command" : "Copy connect command"}
          data-action="copy-connect"
          className="shrink-0"
        >
          {copyState === "copied" ? <Check size={14} strokeWidth={1.75} /> : <Copy size={14} strokeWidth={1.75} />}
          {copyState === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {command ? (
        <pre
          ref={cmdRef}
          className="nodes-connect-cmd"
          tabIndex={0}
          aria-label="Connect command"
          data-connect-command="1"
        >{command}</pre>
      ) : (
        <p className="nodes-connect-missing" role="status">
          The connect command appears when the hub returns a line that contains the <code>$SWARM_WORKER_TOKEN</code> placeholder.
        </p>
      )}
      <p className="sr-only" role="status" aria-live="polite">
        {copyState === "copied" ? "Copied" : copyState === "manual" ? "Clipboard unavailable. The command is selected." : ""}
      </p>
      {copyState === "manual" && (
        <p className="nodes-copy-note" role="status">Clipboard unavailable. The command is selected so you can copy it.</p>
      )}
    </Panel>
  );
}

export default function NodesPanel({ state }) {
  const [nodes, setNodes] = useState([]);
  const [command, setCommand] = useState("");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [busy, setBusy] = useState({});
  const [note, setNote] = useState("");
  const patches = useRef(new Map());

  useEffect(() => {
    let alive = true;
    let seq = 0;
    const load = async () => {
      const id = ++seq;
      try {
        const data = await listWorkers();
        if (!alive || id !== seq) return;
        const list = Array.isArray(data?.nodes) ? data.nodes : [];
        setNodes(list.map((node) => {
          const patch = patches.current.get(String(node.id));
          if (!patch) return node;
          if (Date.now() - patch.at > 10000) {
            patches.current.delete(String(node.id));
            return node;
          }
          const echoed = Object.entries(patch.fields).every(([key, value]) => {
            if (key === "repos") return JSON.stringify(node.repos ?? []) === JSON.stringify(value ?? []);
            return node[key] === value;
          });
          if (echoed) {
            patches.current.delete(String(node.id));
            return node;
          }
          return { ...node, ...patch.fields };
        }));
        setCommand(safeConnectCommand(data?.connectCommand));
        setError("");
      } catch (err) {
        if (!alive || id !== seq) return;
        setError(err?.message || "Could not load machines");
      } finally {
        if (alive && id === seq) setLoaded(true);
      }
    };
    load();
    const timer = window.setInterval(() => { if (!isWsLive()) load(); }, WORKERS_POLL_MS);
    let deb = null;
    const off = onWsMessage((m) => {
      const hit = m?.type === "workers" || m?.type === "sync_reset" || ((m?.type === "sync" || m?.type === "sync_replay") && m.entity === "workers");
      if (!hit || deb) return;
      deb = window.setTimeout(() => { deb = null; load(); }, 300);
    });
    return () => {
      alive = false;
      window.clearInterval(timer);
      off();
      if (deb) window.clearTimeout(deb);
    };
  }, []);

  const setNodeBusy = (id, key, on) => {
    setBusy((prev) => {
      const cur = prev[id] || {};
      const next = { ...cur, [key]: on };
      if (!next.refresh && !next.drain) {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      }
      return { ...prev, [id]: next };
    });
  };

  const remember = (id, fields) => {
    patches.current.set(String(id), { at: Date.now(), fields });
    setNodes((prev) => prev.map((n) => (String(n.id) === String(id) ? { ...n, ...fields } : n)));
  };

  const refreshRepos = async (node) => {
    const id = String(node.id);
    setNodeBusy(id, "refresh", true);
    try {
      const res = await refreshWorkerRepos(id);
      const repos = Array.isArray(res?.repos) ? res.repos : null;
      if (repos) remember(id, { repos });
      const count = repos ? repos.length : null;
      const text = count == null ? "Repos refreshed" : "Repos refreshed · " + count;
      setNote(text);
      pushToast({ ok: true, text });
    } catch (err) {
      const text = err?.message || "Could not refresh repos";
      setNote(text);
      pushToast({ ok: false, text });
    } finally {
      setNodeBusy(id, "refresh", false);
    }
  };

  const toggleDrain = async (node, draining) => {
    const id = String(node.id);
    setNodeBusy(id, "drain", true);
    try {
      const res = await setWorkerDraining(id, draining);
      const next = typeof res?.draining === "boolean" ? res.draining : Boolean(draining);
      remember(id, { draining: next });
      const text = next ? "Node draining" : "Node resumed";
      setNote(nodeDisplayName(node) + ": " + text);
      pushToast({ ok: true, text });
    } catch (err) {
      const text = err?.message || "Could not update drain";
      setNote(text);
      pushToast({ ok: false, text });
    } finally {
      setNodeBusy(id, "drain", false);
    }
  };

  const removeNode = async (node) => {
    try {
      await deleteWorkerNode(node.id);
      setNodes((prev) => prev.filter((n) => String(n.id) !== String(node.id)));
      pushToast({ ok: true, text: "Node removed" });
    } catch (err) {
      pushToast({ ok: false, text: err?.message || "Could not remove node" });
    }
  };

  const visible = (nodes || []).filter((node) => node && node.id != null && String(node.id).trim() !== "");
  const onlineCount = visible.filter(isNodeOnline).length;
  const offlineCount = visible.length - onlineCount;

  const hubRepos = useMemo(() => {
    const set = new Set();
    for (const a of state?.agents || []) {
      const p = String(a.repoPath || a.cwd || "").trim();
      if (p) set.add(p);
    }
    for (const proj of state?.projects || []) {
      for (const w of proj.workspaces || []) {
        const r = String(w.repoUrl || "").trim();
        if (r) set.add(r);
      }
    }
    return [...set];
  }, [state]);

  return (
    <div className="pb-view scroll-thin" data-view="nodes">
      <div className="pb-view-inner">
        <div className="pb-top">
          <div className="min-w-0">
            <h2 className="pb-h2"><Server size={16} strokeWidth={1.75} /> Machines</h2>
            <p className="nodes-lead">
              Hub and remote worker machines
              {loaded && visible.length > 0 ? " · " + onlineCount + " online · " + offlineCount + " offline" : ""}
            </p>
          </div>
          <Button
            variant={connectOpen ? "secondary" : "primary"}
            size="md"
            onClick={() => setConnectOpen((v) => !v)}
            aria-expanded={connectOpen}
            data-action="toggle-connect-node"
          >
            <Plus size={14} strokeWidth={1.75} />
            Connect machine
            {connectOpen ? <ChevronUp size={14} strokeWidth={1.75} /> : <ChevronDown size={14} strokeWidth={1.75} />}
          </Button>
        </div>

        {connectOpen && <ConnectCommand command={command} />}

        {error && visible.length > 0 && (
          <div className="nodes-error" role="alert">{error}</div>
        )}
        <p className="sr-only" role="status" aria-live="polite">{note}</p>

        {!loaded ? (
          <Panel className="pb-empty nodes-empty" role="status" aria-live="polite" data-nodes-loading="1">
            <RefreshCw size={16} strokeWidth={1.75} className="msn-loading-spin" />
            <div>
              <div className="font-semibold">Loading machines</div>
              <div className="nodes-muted">Checking the hub for connected machines.</div>
            </div>
          </Panel>
        ) : visible.length === 0 ? (
          <Panel className="pb-empty nodes-empty" data-nodes-empty="1">
            <Server size={16} strokeWidth={1.75} />
            <div>
              <div className="font-semibold">{error ? "Could not load nodes" : "No machines yet"}</div>
              <p className="nodes-muted">
                {error
                  ? error
                  : "Machines run your agents: the hub itself, plus remote machines you connect over Tailscale."}
              </p>
            </div>
            {!error && (
              <Button variant="primary" size="sm" onClick={() => setConnectOpen(true)} data-action="connect-machine-empty">
                <Plus size={13} strokeWidth={1.75} /> Connect machine
              </Button>
            )}
          </Panel>
        ) : (
          <div className="nodes-grid" role="list">
            {visible.map((node) => (
              <NodeCard
                key={String(node.id)}
                node={node}
                hubRepos={hubRepos}
                onRemove={removeNode}
                onRefresh={refreshRepos}
                onDrain={toggleDrain}
                refreshing={Boolean(busy[String(node.id)]?.refresh)}
                drainBusy={Boolean(busy[String(node.id)]?.drain)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
