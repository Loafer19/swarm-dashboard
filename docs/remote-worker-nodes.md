# Remote Worker Nodes v1

One Swarm Dashboard hub keeps its built-in `local` worker and accepts extra Linux nodes. Each node runs `worker/index.js`, which dials the hub over an outbound WebSocket. There is one hub. Nodes do not talk to each other, and auth sync (copying `git` / `gh` / CLI credentials) is deferred to v2. A node uses the accounts already installed on that machine.

## Hub

The hub always publishes a node:

| Field | Value |
| --- | --- |
| `id` | `local` |
| `name` | `Local (Hub)` |
| `tags` | `builtin`, `hub` |
| `status` | `online` |

`GET /api/workers` is behind the same dashboard auth gate as the other `/api` routes. The body is exactly:

```json
{ "nodes": [], "connectCommand": "SWARM_URL=wss://hub.example/ws/worker SWARM_WORKER_TOKEN=$SWARM_WORKER_TOKEN SWARM_REPOS_DIR=~/repos node worker/index.js" }
```

`connectCommand` is one line. The token position is the literal `$SWARM_WORKER_TOKEN`. The hub never returns or logs the real token. `SWARM_URL` is an absolute `ws://` or `wss://` URL built from the request host.

Set `SWARM_WORKER_TOKEN` on the hub. If it is unset, every remote socket is rejected. Workers send `Authorization: Bearer <token>` (query `?token=` is rejected by default). A missing or wrong token closes the socket.

Each node record has `id`, `name`, `hostname`, `os`, `cpus`, `memGb`, `status` (`online` or `offline`), `lastHeartbeatAt` (ISO-8601), `clis`, `repos`, `maxSlots`, `activeRuns`, and `tags`. Offline nodes stay in the registry. A remote is offline when its socket closes, or when no heartbeat arrives for 30 seconds. Heartbeats are every 10 seconds.

`SWARM_LOCAL_MAX_SLOTS` caps the hub for auto routing (default: CPU count). `SWARM_REPOS_DIR` is the repo discovery root (default: `~/repos`).

## Routing

Mission launch reads `targetNode`. A missing value is `auto`.

| `targetNode` | Runner |
| --- | --- |
| `auto` | `LocalRunner` while `local` has a free slot. Otherwise the online remote with the largest `maxSlots - activeRuns`. If none are free, the hub still starts the run locally. |
| `local` | `LocalRunner` on the hub. |
| any other id | `RemoteNodeRunner` for that node. An unknown or offline id settles the run with error `node_offline`. |

Supervisor turns (`source: mission_supervisor`) always stay on the hub. `LocalRunner` is the existing in-process CLI path. `RemoteNodeRunner` sends `run.start` and feeds `run.log` into `emit()`, `run.usage` into `noteUsage()`, and `run.done` into `settle()`. A disconnect mid-run settles with `worker disconnected`. Cancel sends `run.cancel`.

Watchdog, Shared Blackboard, File Locks, token budget, DAG playbooks, and Telegram keep their current call signatures. File locks use `diffSummary.changedFiles` from `run.done`. The integration gate still runs git on the hub, so a remote branch is visible to the gate only when that branch exists in the hub clone.

## Worker daemon

From a clone of this repo, on the remote machine:

```bash
SWARM_URL=wss://hub.example/ws/worker \
SWARM_WORKER_TOKEN=... \
SWARM_REPOS_DIR=~/repos \
node worker/index.js
```

Pure Node ESM. No extra npm dependency: the repo already depends on `ws`. The process reconnects with exponential backoff (1s, 2s, 4s, …, capped at 30s) and keeps a short log buffer (15 seconds, 200 frames) across a brief disconnect. Each run gets its own git worktree. `grok`, `claude`, and `codex` are detected on `PATH` and in the usual per-user install directories. Repos are the git checkouts directly under `SWARM_REPOS_DIR`. `SIGTERM` / `SIGINT` cancel local children and close the socket.

Optional environment:

| Variable | Purpose |
| --- | --- |
| `SWARM_WORKER_ID` | Preferred node id. The hub assigns a new one when the id is `local` or already online. |
| `SWARM_WORKER_NAME` | Display name. Default is the hostname. |
| `SWARM_WORKER_TAGS` | Comma-separated tags. |
| `SWARM_WORKER_MAX_SLOTS` | Parallel runs. Default is the CPU count. |

A hub agent `repoPath` is used when that path exists on the worker. Otherwise the worker matches the directory basename against its discovered repos.

The CLI child does not inherit `SWARM_WORKER_TOKEN` or `SWARM_URL`.

## systemd user unit

```bash
mkdir -p ~/.config/systemd/user ~/.config/swarm
install -m 644 worker/swarm-worker.service ~/.config/systemd/user/swarm-worker.service
umask 077
cat > ~/.config/swarm/worker.env <<'EOF'
SWARM_URL=wss://hub.example/ws/worker
SWARM_WORKER_TOKEN=replace-me
EOF
systemctl --user daemon-reload
systemctl --user enable --now swarm-worker.service
```

The unit reads the token from `~/.config/swarm/worker.env`. It does not contain a secret. `loginctl enable-linger "$USER"` keeps the user manager running after logout.

## Protocol

JSON text frames.

Worker to hub:

- `{ "type": "register", "node": { "id", "name", "hostname", "os", "cpus", "memGb", "clis", "repos", "maxSlots", "tags" } }`
- `{ "type": "heartbeat", "id", "activeRuns", "maxSlots", "clis", "repos" }` — authoritative for that remote's capacity and inventory
- `{ "type": "run.log", "runId", "stream": "stdout"|"stderr", "line" }`
- `{ "type": "run.usage", "runId", "usage" }` — `usage` is the object `noteUsage()` already accepts
- `{ "type": "run.done", "runId", "exitCode", "diffSummary", "branch", "error" }`

Hub to worker:

- `{ "type": "register.ok", "id" }` or `{ "type": "register.error", "error" }`
- `{ "type": "run.start", "runId", "targetNode", ... }` — includes the agent, prompt, model, issue, reuse path, and any other launch fields the local runner uses
- `{ "type": "run.cancel", "runId" }`
