import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, RefreshCw, Server } from "lucide-react";
import { listWorkers } from "../api.js";
import { Badge, Button, Panel } from "../ui/index.js";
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
        <li key={item + ":" + i} className="nodes-chip" title={item}>{item}</li>
      ))}
    </ul>
  );
}

function NodeCard({ node }) {
  const online = isNodeOnline(node);
  const status = nodeStatusLabel(node);
  const name = nodeDisplayName(node);
  const slots = slotCounts(node);
  const clis = textList(node.clis);
  const repos = textList(node.repos);
  const hostname = String(node.hostname || "").trim() || "—";
  const os = String(node.os || "").trim() || "—";
  return (
    <Panel
      as="article"
      hover
      role="listitem"
      className={"nodes-card" + (online ? " is-online" : " is-offline")}
      data-node-id={node.id}
      data-status={status}
      aria-label={name + ", " + status}
    >
      <div className="nodes-card-head">
        <h3 className="nodes-name" title={name}>{name}</h3>
        <Badge variant={online ? "idle" : "error"} dot pulse={online}>{status}</Badge>
      </div>
      {!online && (
        <p className="nodes-offline-note">Offline · last heartbeat {formatWhen(node.lastHeartbeatAt)}</p>
      )}
      <dl className="nodes-meta">
        <div>
          <dt>Slots</dt>
          <dd aria-label={"Active runs " + slots.active + " of " + slots.max + " slots"}>{slots.active} / {slots.max}</dd>
        </div>
        <div>
          <dt>Hostname</dt>
          <dd title={hostname}>{hostname}</dd>
        </div>
        <div>
          <dt>OS</dt>
          <dd title={os}>{os}</dd>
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
        <ChipList items={repos} empty="None detected" />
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

export default function NodesPanel() {
  const [nodes, setNodes] = useState([]);
  const [command, setCommand] = useState("");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    let seq = 0;
    const load = async () => {
      const id = ++seq;
      try {
        const data = await listWorkers();
        if (!alive || id !== seq) return;
        setNodes(Array.isArray(data?.nodes) ? data.nodes : []);
        setCommand(safeConnectCommand(data?.connectCommand));
        setError("");
      } catch (err) {
        if (!alive || id !== seq) return;
        setError(err?.message || "Could not load nodes");
      } finally {
        if (alive && id === seq) setLoaded(true);
      }
    };
    load();
    const timer = window.setInterval(load, WORKERS_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const visible = (nodes || []).filter((node) => node && node.id != null && String(node.id).trim() !== "");
  const onlineCount = visible.filter(isNodeOnline).length;
  const offlineCount = visible.length - onlineCount;

  return (
    <div className="pb-view scroll-thin" data-view="nodes">
      <div className="pb-view-inner">
        <div className="pb-top">
          <div className="min-w-0">
            <h2 className="pb-h2"><Server size={16} strokeWidth={1.75} /> Nodes</h2>
            <p className="nodes-lead">
              Hub and remote worker nodes
              {loaded && visible.length > 0 ? " · " + onlineCount + " online · " + offlineCount + " offline" : ""}
            </p>
          </div>
        </div>

        <ConnectCommand command={command} />

        {error && visible.length > 0 && (
          <div className="nodes-error" role="alert">{error}</div>
        )}

        {!loaded ? (
          <Panel className="pb-empty nodes-empty" role="status" aria-live="polite" data-nodes-loading="1">
            <RefreshCw size={18} strokeWidth={1.75} className="msn-loading-spin" />
            <div>
              <div className="font-semibold">Loading nodes</div>
              <div className="nodes-muted">Checking the hub for worker nodes.</div>
            </div>
          </Panel>
        ) : visible.length === 0 ? (
          <Panel className="pb-empty nodes-empty" data-nodes-empty="1">
            <Server size={18} strokeWidth={1.75} />
            <div>
              <div className="font-semibold">{error ? "Could not load nodes" : "No worker nodes yet"}</div>
              <p className="nodes-muted">
                {error
                  ? error
                  : "The hub's built-in Local node appears here when the control plane responds. Use the connect command to add an Omarchy or Linux node."}
              </p>
            </div>
          </Panel>
        ) : (
          <div className="nodes-grid" role="list">
            {visible.map((node) => <NodeCard key={String(node.id)} node={node} />)}
          </div>
        )}
      </div>
    </div>
  );
}
