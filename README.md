# Swarm Dashboard

**A standalone, real-time control room for [Paperclip](https://github.com/paperclipai/paperclip) agent swarms.**

[![License: MIT](https://img.shields.io/badge/License-MIT-ff5500.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-3ddc97.svg)](Dockerfile)
[![React](https://img.shields.io/badge/react-19-38bdf8.svg)](web/package.json)
[![Three.js](https://img.shields.io/badge/three.js-WebGL-8b90a0.svg)](web/package.json)

Live sandbox: **[https://swarm.popelyshyn.art](https://swarm.popelyshyn.art)**

Swarm Dashboard sits next to a Paperclip company, reads its Postgres database (read-only), streams live state over WebSocket, and proxies control actions to Paperclip's HTTP API. With no database it starts as a **sandbox**: a fictional eight-agent swarm you can stop, retry, budget, and watch hand work off in 2D and 3D.

## Screenshots

| Cards + Attention inbox | 3D Swarm |
| --- | --- |
| ![Cards view with attention badge](docs/screenshots/cards.png) | ![3D Swarm view with labels](docs/screenshots/swarm-3d.png) |

| Run Timeline | Cost & Token Analytics |
| --- | --- |
| ![Timeline / Gantt swimlanes](docs/screenshots/timeline.png) | ![Cost and token analytics](docs/screenshots/analytics.png) |

| Command palette (⌘K / Ctrl+K) | 2D lightweight Swarm |
| --- | --- |
| ![Command palette](docs/screenshots/command-palette.png) | ![2D SVG swarm graph](docs/screenshots/swarm-2d.png) |

## Features

- **Cards** — one card per agent: status, current issue, tokens, cost, and one-click Wake, Pause, Stop, Retry, Console, Inspect. Stuck runs wear a STUCK badge.
- **Live console** — open an agent and stream that run: tool calls, step markers, warnings. Pause, follow, filter, and copy.
- **Stop / Retry** — `POST /api/tasks/:id/stop` and `/retry` accept a run id, an issue id, or an identifier such as `ATL-12`. Stop cancels the heartbeat run. Retry wakes the agent. The same actions work from the inbox, the matrix, and Telegram.
- **Budgets** — daily and monthly caps per agent, stored on the server. Bars warn at 80% and turn hot at 100%. Warnings land in the Attention inbox.
- **Telegram bridge** — optional. Alerts for stuck tasks, failed runs, budget hits, and new inbox items, with inline Wake / Stop / Retry / Approve / Reject buttons. Commands: `/status`, `/agents`, `/approvals`, `/tasks`, `/task`, `/retry`, `/stop`, `/new`, `/help`.
- **Swarm graph** — 3D (Three.js) and 2D (SVG). Curved handoff arcs pulse from one agent to another. A heatmap paints load from active runs, queue depth, and recent burn. A 24-hour scrubber replays status and handoffs; LIVE jumps back to now.
- **Live Matrix** — pipeline by status, run list, multiplexed log, steer / approve / stop.
- **Timeline** — swimlanes over 1h / 6h / 24h. Stuck bars are striped.
- **Analytics** — burn rate, model mix, company daily budget, and the per-agent cap editor.
- **Sandbox** — demo mode badge with “Trigger live handoff”, “Simulate stuck task”, and a short note on connecting Paperclip.
- **Command palette** — `⌘K` / `Ctrl+K`.
- **Attention inbox** — approvals, failed runs, stuck runs, blocked issues, agent errors, budget warnings.
- **Optional password** — `DASHBOARD_PASSWORD` locks the UI, API, and WebSocket. The Telegram webhook stays open and checks its own secret header.

## Quickstart

### Docker Compose

```bash
git clone https://github.com/Loafer19/swarm-dashboard.git
cd swarm-dashboard
docker compose up
```

Open http://localhost:3000. With no Paperclip env vars the sandbox starts by itself. Copy `.env.example` to `.env` when you want a live company. Budgets and Telegram settings persist in the `swarm-data` volume.

### npx

```bash
npx github:Loafer19/swarm-dashboard
```

```bash
npx github:Loafer19/swarm-dashboard --demo --port 3000
npx github:Loafer19/swarm-dashboard --database-url postgres://user:pass@localhost:5432/paperclip --paperclip-url http://127.0.0.1:3100
```

### From a clone

```bash
git clone https://github.com/Loafer19/swarm-dashboard.git
cd swarm-dashboard
npm install
npm run build
node server/index.js          # sandbox
# or
node bin/swarm-dashboard.js --demo --port 3000
```

Frontend development: `npm --prefix web run dev` (Vite proxies the API).

## Environment

| Variable | Purpose | Default |
| --- | --- | --- |
| `DATABASE_URL` | Paperclip Postgres, read-only. Empty → sandbox | — |
| `PAPERCLIP_COMPANY_ID` | Company to show | first company |
| `PAPERCLIP_API_URL` | Paperclip HTTP API, e.g. `http://paperclip:3100` | — |
| `PAPERCLIP_API_KEY` | Board API key for control actions | — |
| `PAPERCLIP_API_KEY_FILE` | File containing that key | — |
| `PAPERCLIP_PUBLIC_URL` | Link target for “Paperclip ↗” | — |
| `DASHBOARD_PASSWORD` | Locks UI, `/api`, and `/ws` | — |
| `DAILY_BUDGET_USD` | Company daily budget in Analytics | — |
| `STUCK_AFTER_MIN` | Silence before an active run is stuck | `15` |
| `SWARM_DATA_DIR` | Budgets, Telegram config, alert dedupe | `./data`, else `/tmp/swarm-dashboard` |
| `SWARM_PUBLIC_URL` | Public origin used in the webhook hint | — |
| `TELEGRAM_BOT_TOKEN` | Bot token from BotFather | — |
| `TELEGRAM_CHAT_ID` | Chat that may command the bridge | — |
| `TELEGRAM_WEBHOOK_SECRET` | Expected `X-Telegram-Bot-Api-Secret-Token` | — |
| `TELEGRAM_POLLING` | Set to `1` to long-poll instead of a webhook | off |
| `SWARM_FORCE_DEMO` | `1` ignores `DATABASE_URL` (the `--demo` flag) | — |
| `POLL_MS` | State poll interval | `1500` |
| `PORT` | HTTP port | `3000` |

`GET /healthz` returns `{"ok":true,"mode":...}`. `mode` is `live`, `idle`, `demo`, or `error`.

## Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token.
2. Send the bot a message, then read `https://api.telegram.org/bot<token>/getUpdates` once to find your `chat.id`. You can also paste both into the gear menu → Settings. The token is stored on the server and only a mask is sent back to the browser.
3. **Webhook** (a host Telegram can reach): set the webhook to `https://<SWARM_PUBLIC_URL>/api/telegram/webhook` and the same secret you put in `TELEGRAM_WEBHOOK_SECRET`. The dashboard checks `X-Telegram-Bot-Api-Secret-Token` and ignores every other chat.
4. **Polling** (a laptop): `TELEGRAM_POLLING=1`. No public URL required. Do not run polling and a webhook against the same bot.

Alerts are deduped in `SWARM_DATA_DIR` so a stuck task is announced once, not on every poll. Buttons on those messages call the same Wake / Stop / Retry / Approve / Reject paths as the dashboard. Pressing one answers with a toast and edits the message, replacing the action buttons with navigation so it cannot be tapped twice. Button presses from any other chat are ignored.

Commands, in the configured chat only:

| Command | Effect |
| --- | --- |
| `/status`, `/start` | Control panel: company mode, stuck count, spend, with Agents / Approvals / Refresh buttons |
| `/agents` | Roster and status, with Wake / Stop / Retry buttons per agent |
| `/approvals` | Pending approvals, with Approve / Reject buttons |
| `/tasks` | Runs that need a look |
| `/task <title>` | Create an issue (description after a new line or ` / `); replies with the identifier, a Wake button, and a dashboard link |
| `/stop <id>` | Cancel the active run |
| `/retry <id>` | Wake the agent |
| `/new <title>` | Same as `/task` |
| `/help` | Command list |

`<id>` is a run id, an issue id, an identifier (`ATL-12`), or a unique prefix.

## Data

Per-agent caps and the Telegram config live in `SWARM_DATA_DIR` (`budgets.json`, `telegram.json`). That directory is gitignored. Docker Compose mounts a named volume at `/data`. The image entrypoint creates the directory and starts the server as the unprivileged `node` user. If the configured directory is not writable, the process falls back to `/tmp/swarm-dashboard`.

Nothing here writes to Paperclip's database. Control actions go through Paperclip's HTTP API.

## Architecture

- **Backend** (`server/`, Node 22, Express, `ws`, `pg`): `index.js` polls Paperclip inside read-only transactions and broadcasts `{type:"state"}` and `{type:"logs"}` on `/ws`. Clients can send `{type:"subscribe", agentId}` to follow one agent's runs. `analytics.js` rolls up cost and the attention list. `budgets.js`, `stuck.js`, `handoffs.js`, `tasks.js`, and `telegram.js` are the control-room additions. `demo.js` is the in-memory swarm used when no database is configured.
- **Frontend** (`web/`, React 19, Vite, Tailwind 4, vanilla Three.js): views in `web/src/views`, drawers and the scrubber in `web/src/components`.
- **CLI** (`bin/swarm-dashboard.js`): `--port`, `--demo`, `--paperclip-url`, `--database-url`. A `prepare` script builds `web/dist` when it is missing, and skips itself when `SWARM_SKIP_PREPARE=1` or when the web package is not in the tree (the Docker deps stage).
- The production image builds the frontend and serves it on port `3000`. `GET /healthz` is the healthcheck.

## License

[MIT](LICENSE) © 2026 Ruslan Popelyshyn
