# Swarm Dashboard

**A self-hosted, real-time control plane for AI agent swarms running on local coding CLIs, remote worker nodes, or [Paperclip](https://github.com/paperclipai/paperclip).**

[![License: MIT](https://img.shields.io/badge/License-MIT-ff5500.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-3ddc97.svg)](Dockerfile)
[![React](https://img.shields.io/badge/react-19-38bdf8.svg)](web/package.json)
[![Three.js](https://img.shields.io/badge/three.js-WebGL-8b90a0.svg)](web/package.json)

Live sandbox: **[https://swarm.popelyshyn.art](https://swarm.popelyshyn.art)**

Swarm Dashboard drives coding CLIs (`grok`, `claude`, `codex`) directly inside isolated git worktrees on the hub and on [remote worker nodes](docs/remote-worker-nodes.md), **or** sits next to a Paperclip company (read-only Postgres + HTTP control API). It streams live state over WebSocket, orchestrates DAG playbooks and Supervisor Missions with Architect, Backend, Frontend, and Reviewer agents, starts missions and automated PR reviews from triggers, and bridges control actions to Telegram. With no database or local adapter configured it starts as an interactive **sandbox**.

## Screenshots

Screenshots use fictional demo data.

| Projects | Project detail |
| --- | --- |
| ![Projects with repositories, missions, and environments](docs/screenshots/projects.png) | ![Project detail with missions, artifacts, and live environment health](docs/screenshots/project-detail.png) |

| Missions | Mission overview |
| --- | --- |
| ![Missions list with status and topology](docs/screenshots/missions.png) | ![Mission overview with a live topology map and handoffs](docs/screenshots/mission-overview.png) |

| Playbooks › Topologies | Machines |
| --- | --- |
| ![Topology cards explaining when to use each preset or custom topology](docs/screenshots/topologies.png) | ![Hub and remote worker machines with CPU, RAM, and repositories](docs/screenshots/nodes.png) |

| Agents | Analytics |
| --- | --- |
| ![Agent settings drawer in Agents](docs/screenshots/agents-drawer.png) | ![Cost and token analytics](docs/screenshots/analytics.png) |

### Themes

Five themes are available: **OLED Pro**, **Cyberpunk**, **Anime**, **Paper Studio**, and **Graphite**. Below is a mission in **Paper Studio**.

![Mission overview in the light Paper Studio theme](docs/screenshots/paper-studio.png)

## Features

### Orchestration & Swarm Runtime
- **Projects** — group repositories, memory scopes, default topologies, and environments with live health checks. A mission can belong to several projects; linked PRs and branches appear in its **Artifacts** tab.
- **Mission or DAG?** — a **Mission** is a goal-driven supervisor loop that spawns workers dynamically; a **DAG/playbook** runs fixed steps. A topology describes how agents coordinate and which memory they share.
- **Local CLI Adapter** — run local coding agents (`grok`, `claude`, `codex`) in isolated `git worktree` branches per run, with live console streaming, pause/steer/retry, and an inline Worktree diff viewer (`/api/local/runs/:id/diff`).
- **Swarm DAG & Dynamic Fan-Out Playbooks** — multi-step DAG pipelines with dynamic worker fan-out: recipe cards show compact pipeline chips (`1. Planner → up to ×6 → 2. Reviewer & QA`), while the run/builder view renders a clean stacked-deck pool node showing `up to ×N` before launch and live `×N` worker counts once running.

- **Supervisor Missions & Watchdog** — active `observe → decide → act` orchestrator loop across Paperclip, Local CLI, and Demo adapters:
  - Dynamic worker spawning, Coder ↔ Reviewer loops, human nudges, and **Autonomy Policies** (`Co-pilot`, `Guardrailed`, `Full Auto`).
  - **Token accounting & budget** — mission tokens sum every run of every supervisor cycle issue and every run/retry of each worker issue (including finished and cancelled runs), plus unattached duplicate-wakeup runs of mission agents. Cycle telemetry bars show per-cycle spend (`+`) with the cumulative total (`Σ`). Optional `maxTokens` caps a mission and stops it with a clear reason (useful when the CLI reports `$0.00`).
  - **No phantom wakeups** — assigned Paperclip issues and board comments already start their run, so the dashboard no longer sends an extra wakeup after creating or steering a mission task. Earlier supervisor cycle issues are closed when the next cycle starts, and stopping a mission cancels every active/queued run of its issues and closes them.
  - **Single-turn supervisor prompt** — the CLI/agent supervisor is told not to run shell/file/search/git tools or explore the repo; live mission state comes before a capped Blackboard so it is never cut by the prompt limit. Local CLI supervisor turns run in an empty scratch dir instead of a repo worktree.
  - **Optional API supervisor** — set `SUPERVISOR_API_KEY` (or `XAI_API_KEY`) to let missions (`supervisorMode`: `auto` | `api` | `agent`, default `auto`) run the supervisor as one structured JSON `/chat/completions` call per cycle, recording exact `usage` tokens. Without a key the supervisor stays on the CLI/agent path.
  - **Stuck-Worker Heartbeat Watchdog** — flags silent workers as `Stuck`, displays heartbeat age, and wakes the Supervisor to steer or retry.
  - **Shared Blackboard** — mission-scoped `decisions`, `contracts`, `lockedFiles`, and `findings` injected into prompts and editable live, with one-click **Promote → Project**.
  - **Integration & Merge-Conflict Gate** — non-destructive dry-run merge check (`git merge-tree --write-tree` / temp detached worktree) across worker branches before completion; blocks `complete` on conflicts and surfaces exact conflicting file paths.
  - **Cost & Cycle Telemetry + Timeline Scrubber** — per-cycle token/cost/duration bars, per-worker breakdown table, and an interactive `Cycle 1 .. N` slider to inspect decisions and cumulative spend at any point in a mission.

- **Topology & Memory Studio** — visual SVG graph builder where agents and memory layers are first-class nodes:
  - **4 built-in presets**: *Hub & Spoke*, *Hierarchy (Tree)*, *Mesh / Pair*, and *Pipeline + Memory Bus* (clone & customize).
  - **Scoped Memory Layers**: `Global`, `Project`, `Domain`, and `Mission` blackboard nodes connected via clickable `R / RW / Off` edges; prompts only inject connected scopes and `write_memory` enforces `RW` vs `R`-only access.
  - **Peer Mailbox**: direct peer-to-peer messages (`send_peer_message`) validated against topology `peer` edges and delivered into target worker prompts.
  - **Hierarchy Sub-Missions**: delegate domain branches via `spawn_sub_mission` with automatic rollup of summaries and Blackboard decisions back to the parent mission.
  - **Model-Tier Routing**: assign `reasoning` / `balanced` / `fast` tiers (plus optional model overrides) per agent node and propagate them to spawned workers.

- **Triggers & automated PR review** — start missions or playbooks from cron schedules, signed webhooks, or internal events, with concurrency limits and run history. A GitHub pull request trigger can launch a review mission and optionally post and update a single comment on the PR with its progress and verdict. The API does not return webhook signing secrets; use the trigger editor to rotate a secret.

### Control Room & Observability
- **Main menu** — Missions, Projects, Playbooks (Pipelines and Topologies), Triggers, Agents (Agents and Roles), Memory, Machines, and Analytics, plus the **Swarm** view. See the [UI standard](docs/UI.md).
- **Machines** — the hub and remote Linux worker nodes, with CPU, memory, installed CLIs, repositories, and active runs. See [Remote Worker Nodes](docs/remote-worker-nodes.md).
- **Agents** — one card per agent: status, current issue, tokens, cost, and one-click Wake, Pause, Stop, Retry, Console, Inspect. Stuck runs wear a STUCK badge.
- **Live console** — open an agent and stream that run: tool calls, step markers, warnings. Pause, follow, filter, and copy.
- **Stop / Retry** — `POST /api/tasks/:id/stop` and `/retry` accept a run id, an issue id, or an identifier such as `ATL-12`. Stop cancels the heartbeat run. Retry wakes the agent. The same actions work from the inbox, the Work grid, and Telegram.
- **Budgets** — daily and monthly caps per agent, stored on the server. Bars warn at 80% and turn hot at 100%. Warnings land in the Attention inbox.
- **Swarm graph** — 3D (Three.js) and 2D (SVG). Curved handoff arcs pulse from one agent to another. A heatmap paints load from active runs, queue depth, and recent burn. A 24-hour scrubber replays status and handoffs; LIVE jumps back to now.
- **Live Work grid, Timeline & Analytics** — pipeline by status, multiplexed log, 1h / 6h / 24h Gantt swimlanes, burn rate, model mix, and per-agent cap editor.
- **Telegram Control Panel** — rich HTML cards for status, agents, approvals, live playbook/mission updates, escalations, evening digest, `/run`, `/missions`, `/mute`, and reply-to-steer/nudge directly from Telegram.
- **Command palette & Attention inbox** — `⌘K` / `Ctrl+K` navigation plus a unified inbox for approvals, failed/stuck runs, mission escalations, and budget warnings.
- **Password** — `DASHBOARD_PASSWORD` is required and locks the UI, API, and WebSocket. For local development only, `DASHBOARD_ALLOW_EMPTY_PASSWORD=1` allows startup without a password on `127.0.0.1`. The Telegram webhook stays open and checks its own secret header.

## Quickstart

### Docker Compose

```bash
git clone https://github.com/Loafer19/swarm-dashboard.git
cd swarm-dashboard
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 docker compose up
```

This starts a loopback-only sandbox. Open http://localhost:3000. Alternatively, copy `.env.example` to `.env`, set `DASHBOARD_PASSWORD`, and run `docker compose up`. With neither Paperclip nor the local adapter enabled, the sandbox starts by itself. Budgets, missions, topologies, memory scopes, and Telegram settings persist in the `swarm-data` volume.

### npx

The passwordless examples below are for local development and listen only on `127.0.0.1`. Otherwise, export `DASHBOARD_PASSWORD` and omit `DASHBOARD_ALLOW_EMPTY_PASSWORD=1`.

```bash
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 npx github:Loafer19/swarm-dashboard
```

```bash
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 npx github:Loafer19/swarm-dashboard --demo --port 3000
npx github:Loafer19/swarm-dashboard --database-url postgres://user:pass@localhost:5432/paperclip --paperclip-url http://127.0.0.1:3100
```

### From a clone

```bash
git clone https://github.com/Loafer19/swarm-dashboard.git
cd swarm-dashboard
npm install
npm run build
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 node server/index.js          # loopback-only sandbox
# or
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 node bin/swarm-dashboard.js --demo --port 3000
```

To drive real coding agents, start the server with `SWARM_ADAPTER=local` and add agents under **Agents › Agents**.

Frontend development: `npm --prefix web run dev` (Vite proxies the API).

## Environment

| Variable | Purpose | Default |
| --- | --- | --- |
| `SWARM_ADAPTER` | Adapter: `auto`, `local`, `paperclip`, or `demo`. With `auto`, Paperclip is used when its database is configured, otherwise Local CLI when enabled, otherwise the sandbox. An adapter selected in the dashboard overrides this | `auto` |
| `SWARM_LOCAL_ENABLED` | Set to `1` to enable the Local CLI adapter in `auto` mode | off |
| `DATABASE_URL` | Paperclip Postgres, read-only. Empty → Local CLI or sandbox | — |
| `PAPERCLIP_COMPANY_ID` | Company to show | first company |
| `PAPERCLIP_API_URL` | Paperclip HTTP API, e.g. `http://paperclip:3100` | — |
| `PAPERCLIP_API_KEY` | Board API key for control actions | — |
| `PAPERCLIP_API_KEY_FILE` | File containing that key | — |
| `PAPERCLIP_PUBLIC_URL` | Link target for “Paperclip ↗” | — |
| `DASHBOARD_PASSWORD` | Required. Locks UI, `/api`, and `/ws`. Without it the server refuses to start unless the local-only option below is set | — |
| `DASHBOARD_ALLOW_EMPTY_PASSWORD` | Set to `1` for local development without a password; listens on `127.0.0.1` only | off |
| `DAILY_BUDGET_USD` | Company daily budget in Analytics | — |
| `STUCK_AFTER_MIN` | Silence before an active run is stuck | `15` |
| `SWARM_DATA_DIR` | Persisted budgets, missions, topologies, memory scopes, Telegram config | `./data`, else `/tmp/swarm-dashboard` |
| `SWARM_PUBLIC_URL` | Public origin used in the webhook hint & deep links | — |
| `TELEGRAM_BOT_TOKEN` | Bot token from BotFather | — |
| `TELEGRAM_CHAT_ID` | Chat that may command the bridge | — |
| `TELEGRAM_WEBHOOK_SECRET` | Required for the webhook. Requests fail closed when it is missing or `X-Telegram-Bot-Api-Secret-Token` does not match. Polling does not use it | — |
| `SWARM_HEALTHCHECK_ALLOW_PRIVATE` | Set to `1` to let environment health-checks call private, link-local, and metadata addresses. Default is to refuse them | off |
| `TELEGRAM_POLLING` | Set to `1` to long-poll instead of a webhook | off |
| `SWARM_FORCE_DEMO` | `1` ignores `DATABASE_URL` (the `--demo` flag) | — |
| `SWARM_WORKER_TOKEN` | Shared token that remote workers use to connect to the hub. If unset, remote connections are rejected | — |
| `SWARM_REPOS_DIR` | Root directory for discovering git repositories on the hub or a remote worker | `~/repos` |
| `SWARM_LOCAL_MAX_SLOTS` | Parallel runs on the hub before auto routing uses remote workers | CPU count |
| `POLL_MS` | State poll interval | `1500` |
| `PORT` | HTTP port | `3000` |

`GET /api/health` is a public readiness check. It returns `200` with `{"ok":true,...}` when the SQLite database responds and the data directory is writable, or `503` with `ok: false` otherwise.

## Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token.
2. Send the bot a message, then read `https://api.telegram.org/bot<token>/getUpdates` once to find your `chat.id`. You can also paste both into the gear menu → Settings. The token is stored on the server and only a mask is sent back to the browser.
3. **Webhook** (a host Telegram can reach): set `TELEGRAM_WEBHOOK_SECRET` to a long random value, then point the webhook at `https://<SWARM_PUBLIC_URL>/api/telegram/webhook` with that same secret. The dashboard rejects the update when the secret is unset or `X-Telegram-Bot-Api-Secret-Token` does not match, and it ignores every other chat. Polling does not use this secret.
4. **Polling** (a laptop): `TELEGRAM_POLLING=1`. No public URL required. Do not run polling and a webhook against the same bot.

Alerts are deduped in `SWARM_DATA_DIR` so a stuck task is announced once, not on every poll. Rich HTML cards include inline Wake / Stop / Retry / Approve / Reject / Refresh buttons, live playbook and mission progress updates, and an optional evening digest. Replying directly to a task or mission message steers the worker or nudges the Supervisor.

Commands, in the configured chat only:

| Command | Effect |
| --- | --- |
| `/status`, `/start` | Control panel: company mode, stuck count, spend, with Agents / Approvals / Refresh buttons |
| `/agents` | Roster and status, with Wake / Stop / Retry buttons per agent |
| `/approvals` | Pending approvals, with Approve / Reject buttons |
| `/tasks` | Runs that need a look |
| `/task <title>` | Create an issue (description after a new line or ` / `); replies with the identifier, a Wake button, and a dashboard link |
| `/run <playbook>` | Launch a DAG playbook directly from Telegram |
| `/missions` | List active & recent Supervisor Missions with inline Approve / Reject / Stop controls |
| `/stop <id>` | Cancel the active run |
| `/retry <id>` | Wake the agent |
| `/mute [minutes]` | Temporarily silence proactive alerts |
| `/new <title>` | Same as `/task` |
| `/help` | Command list |

`<id>` is a run id, an issue id, an identifier (`ATL-12`), or a unique prefix.

## Mission artifacts & follow-up missions

A finished mission's result is exposed as a **Report** artifact (`rep_<missionId>`). Workers and the supervisor can also save files (xlsx, csv, pdf, md, png, json, …) as mission artifacts through the API only. Reports and files show up in the mission **Artifacts** tab and the project **Artifacts** tab, with preview for Markdown, CSV and images and a download for everything.

Agent-facing API. Mission runs get a scoped run token in their prompt (`Authorization: Bearer swm1.…`). The token is tied to one mission and only allows: memory search/entry reads for scopes visible to that mission, reading that mission's artifacts and the input artifacts of a follow-up, and uploading artifacts to that mission. It cannot write memory or call any other API. `DASHBOARD_PASSWORD` is never given to agents. Set `SWARM_PUBLIC_URL` so remote worker machines can reach the hub.

| Call | Purpose |
|---|---|
| `GET /api/memory-scopes/search?q=…` | memory search (run token or session) |
| `GET /api/memory-scopes/entries/:entryId` | read one memory entry |
| `POST /api/missions/:id/artifacts` | upload a file: multipart (`file`, optional `name`, `title`, `summary`, `type=file\|report`), JSON `{ name, contentBase64 \| content, title, summary, type }`, or a raw body with `?name=` |
| `GET /api/missions/:id/artifacts` | list reports + files of a mission |
| `GET /api/artifacts/:id` | metadata + `text` for text artifacts (md/csv/txt/json) |
| `GET /api/artifacts/:id/download` | download (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`; images may use `?inline=1`) |

Limits: `SWARM_ARTIFACT_MAX_BYTES` (default 25 MB) per file, `SWARM_ARTIFACT_MISSION_MAX_BYTES` (default 200 MB) per mission. File names are sanitized; files are stored in `SWARM_DATA_DIR/artifacts/<missionId>/<artifactId>__<name>`. Metadata (name, mime, size, sha256, and creation details) is kept in the `artifacts` table of `SWARM_DATA_DIR/swarm.sqlite`.

**Follow-up mission**: on a finished mission use **Follow-up** (header, Result block, or the Telegram mission card link). New Mission opens with the same projects, repo and base branch, the Full-Stack PR Squad topology, an empty goal, and checkboxes for the parent's report, its files and items parsed from the report. `POST /api/missions` accepts `parentMissionId`, `followUp: true`, `inputArtifactIds` and `inputItems`. Parent artifacts are passed **by reference**: the supervisor and workers get a short list (id, type, title, size, summary), the selected items, and an excerpt of the report of at most 1k chars, plus curl instructions to fetch full content with the run token. The mission page shows "Follow-up of …" and the parent lists its follow-ups.

## Data

Per-agent caps, projects, missions, triggers, playbooks, topologies, memory scopes, and Telegram settings live in the SQLite database `SWARM_DATA_DIR/swarm.sqlite`. On first startup, legacy JSON stores are imported once and the original files are left untouched as a backup; later edits to those files are ignored. See [SQLite persistence](server/store/SQLITE.md). The default data directory, `./data`, is gitignored. Docker Compose mounts a named volume at `/data`. The image entrypoint creates the directory and starts the server as the unprivileged `node` user. If the configured directory is not writable, the process falls back to `/tmp/swarm-dashboard`.

Nothing here writes to Paperclip's database. Control actions go through Paperclip's HTTP API.

## Architecture

- **Backend** (`server/`, Node 22, Express, `ws`, `pg`): `index.js` polls the active adapter (Paperclip, Local CLI, or Demo) and broadcasts state, logs, playbook, and mission updates on `/ws`. Stores under `server/store/` power `missions.js`, `integration-gate.js`, `topologies.js`, `memory-scopes.js`, `playbooks.js`, `analytics.js`, `budgets.js`, and `stuck.js`.
- **Frontend** (`web/`, React 19, Vite, Tailwind 4, vanilla Three.js): views in `web/src/views`, feature panels (`MissionsPanel`, `TopologyStudio`, `LiveConsole`, `AttentionInbox`) in `web/src/features`, and UI primitives in `web/src/ui`.
- **CLI** (`bin/swarm-dashboard.js`): `--port`, `--demo`, `--paperclip-url`, `--database-url`. A `prepare` script builds `web/dist` when it is missing, and skips itself when `SWARM_SKIP_PREPARE=1` or when the web package is not in the tree (the Docker deps stage).
- **Remote workers** (`worker/`): additional Linux nodes that connect outbound to the hub over WebSocket and appear under **Machines**.
- **Project map** (`project-map/`): a map of the code, routes, stores, and rules for people and agents. `node scripts/map.mjs check` verifies it and its coverage in CI; see [`AGENTS.md`](AGENTS.md) and the [map format](project-map/FORMAT.md).
- The production image builds the frontend and serves it on port `3000`. `GET /api/health` is the healthcheck.

## License

[MIT](LICENSE) © 2026 Ruslan Popelyshyn
