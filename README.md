# Swarm Dashboard

**A standalone, real-time control room for [Paperclip](https://github.com/paperclipai/paperclip) agent swarms.**

[![License: MIT](https://img.shields.io/badge/License-MIT-ff5500.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-3ddc97.svg)](Dockerfile)
[![React](https://img.shields.io/badge/react-19-38bdf8.svg)](web/package.json)
[![Three.js](https://img.shields.io/badge/three.js-WebGL-8b90a0.svg)](web/package.json)

Swarm Dashboard sits next to a Paperclip instance, reads its Postgres database (read-only), streams live state over WebSocket, and proxies control actions (wake, pause, stop, approve, reject, retry, steer, create task) to Paperclip's HTTP API. Without a database it runs in a **rich demo mode** with a fictional swarm, so you can try every view locally.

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

- **Cards** — KPI strip and one card per agent: live status glow, role, adapter, model, current issue, run duration, tokens / cost, recent activity, and `Wake / Pause / Stop / Inspect`.
- **Swarm (3D / 2D)** — Three.js scene with project hubs, agent spheres with status rings, open-issue octahedrons, dependency / reporting edges, orbit / zoom, auto-rotate and camera presets. Selecting a node smoothly flies the camera to it; floating labels can be toggled. The **2D** mode renders the same graph as an interactive SVG with pan / zoom and no WebGL, for laptops on battery and phones. The global project filter scopes the graph.
- **Live Matrix** — task pipeline by status (with parent / `blocks` dependencies), run list and a multiplexed live log stream with `Steer / Approve / Stop / Wake`.
- **Timeline** — Gantt-style swimlanes per agent over 1h / 6h / 24h, color-coded run bars (running, succeeded, failed, cancelled), hover tooltips (issue, duration, tokens, cost) and click-to-inspect with that run's logs.
- **Analytics** — spend today / 24h, tokens 24h, average cost per run, hourly and daily burn-rate chart, per-agent and per-model breakdowns, and a daily budget guardrail (stored in the browser, optional `DAILY_BUDGET_USD` default) with warning at 80% and over-budget highlight.
- **Quick dispatch** — `+ New Task` modal: title, description, project, assignee, priority and a "Wake immediately" toggle.
- **Command palette** — `⌘K` / `Ctrl+K` to jump to any agent, issue, project or view, and to trigger actions (new task, toggle 2D/3D, labels, inbox, wake / pause agents).
- **Attention inbox** — live count of pending approvals, failed runs, blocked issues and agents in error, with one-click `Approve / Reject / Retry / Inspect`.
- **Browser alerts** — opt-in Web Notifications when a new approval or failed run appears.
- **Mobile layout** — responsive header, views, drawers and modals without horizontal page overflow.
- **Optional password** — when `DASHBOARD_PASSWORD` is set, the UI, API and WebSocket require it.

## Quickstart

### npm

```bash
git clone https://github.com/Loafer19/swarm-dashboard.git
cd swarm-dashboard
npm install && npm --prefix web install
npm run build

# Demo mode (no database needed): http://localhost:3000
node server/index.js

# Live mode against Paperclip
DATABASE_URL=postgres://user:password@db:5432/paperclip \
PAPERCLIP_API_URL=http://paperclip:3100 \
PAPERCLIP_API_KEY=your-board-api-key \
node server/index.js
```

For frontend development run `npm --prefix web run dev` (Vite dev server with API proxy).

### Docker

```bash
docker build -t swarm-dashboard .
docker run --rm -p 3000:3000 swarm-dashboard            # demo mode
docker run --rm -p 3000:3000 --env-file .env swarm-dashboard   # live mode
```

## Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `DATABASE_URL` | Paperclip Postgres connection string (used read-only). Unset → demo mode | — |
| `PAPERCLIP_COMPANY_ID` | Company to show | first company |
| `PAPERCLIP_API_URL` | Internal Paperclip base URL, e.g. `http://paperclip:3100` | — |
| `PAPERCLIP_API_KEY` | Paperclip board API key for control actions | — |
| `PAPERCLIP_API_KEY_FILE` | Path to a file containing the board API key (alternative to `PAPERCLIP_API_KEY`) | — |
| `PAPERCLIP_PUBLIC_URL` | Public Paperclip URL for the "Paperclip ↗" link | — |
| `DASHBOARD_PASSWORD` | If set, the whole dashboard (API + WebSocket) requires this password | — |
| `DAILY_BUDGET_USD` | Default daily budget for the analytics guardrail | — |
| `POLL_MS` | Database poll interval in milliseconds | `1500` |
| `PORT` | HTTP port | `3000` |

`GET /healthz` returns `{"ok":true,"mode":...}`. State `mode` is `live` (active runs), `idle` (connected, no active runs), `demo` (no DB configured) or `error`.

## Architecture

- **Backend** (`server/`, Node 22 + Express + `ws` + `pg`): `index.js` polls Paperclip's Postgres inside read-only transactions, diffs the state and broadcasts it over `/ws`. `analytics.js` builds cost / token rollups and the attention summary; `demo.js` is the in-memory fictional swarm used when no database is configured. Control actions are proxied to Paperclip's HTTP API with a board API key; the dashboard never writes to the database directly.
- **Frontend** (`web/`, React 19 + Vite + Tailwind 4 + vanilla Three.js): views in `web/src/views`, shared UI (inspector, palette, inbox, new-task modal) in `web/src/components`.
- The production image builds the frontend and serves it from the Node server on port `3000`.

## License

[MIT](LICENSE) © 2026 Ruslan Popelyshyn
