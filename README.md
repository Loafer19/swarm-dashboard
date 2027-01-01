# Swarm Dashboard

**A self-hosted, real-time control plane for teams of AI coding agents.** Try the [live sandbox](https://swarm.popelyshyn.art).

![Mission overview with a live topology map](docs/screenshots/mission-overview.png)

<details>
<summary>More screenshots (fictional demo data)</summary>

| Projects | Project detail |
| --- | --- |
| ![Projects](docs/screenshots/projects.png) | ![Project detail](docs/screenshots/project-detail.png) |
| **Missions** | **Playbooks › Topologies** |
| ![Missions](docs/screenshots/missions.png) | ![Topologies](docs/screenshots/topologies.png) |
| **Machines** | **Agents** |
| ![Machines](docs/screenshots/nodes.png) | ![Agents](docs/screenshots/agents-drawer.png) |
| **Analytics** | **Paper Studio theme** |
| ![Analytics](docs/screenshots/analytics.png) | ![Paper Studio theme](docs/screenshots/paper-studio.png) |

</details>

## Features

- **Missions** — a supervisor coordinates Architect, Backend, Frontend, and Reviewer agents with shared memory, budgets, and human approvals.
- **Playbooks and topologies** — run fixed or fan-out pipelines and visually define how agents communicate and share memory.
- **Runtimes** — run `grok`, `claude`, and `codex` in isolated git worktrees on the hub or [remote workers](docs/remote-worker-nodes.md), or connect [Paperclip](https://github.com/paperclipai/paperclip) (read-only database access).
- **Projects and artifacts** — group repositories, environments, missions, reports, and follow-up work. See [artifacts and follow-up missions](docs/reference.md#mission-artifacts--follow-up-missions).
- **Automation** — start work from schedules, webhooks, or events, including automated GitHub PR reviews.
- **Dashboard** — live 3D/2D swarm view, consoles, inbox, analytics, and five themes: OLED Pro, Cyberpunk, Anime, Paper Studio, and Graphite.

## Quick start

```bash
git clone https://github.com/Loafer19/swarm-dashboard.git
cd swarm-dashboard
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 docker compose up
```

Open http://localhost:3000. This local sandbox listens only on `127.0.0.1`. For a persistent setup, copy [`.env.example`](.env.example) to `.env`, set `DASHBOARD_PASSWORD`, and run `docker compose up`.

**Dokploy:** deploy the repository with its `Dockerfile`, expose port `3000`, mount a persistent volume at `/data`, and set the variables below.

| Variable | Purpose |
| --- | --- |
| `DASHBOARD_PASSWORD` | Required for normal deployments; protects the UI, API, and WebSocket |
| `SWARM_ADAPTER` | `local` for coding CLIs, `paperclip` for Paperclip, `demo` for the sandbox, or `auto` (default) |
| `SWARM_PUBLIC_URL` | Public URL, for example `https://swarm.example.com`, for webhooks and remote workers |

`SWARM_DATA_DIR` holds the SQLite database (`./data` by default, `/data` in Docker); see [persistence](server/store/SQLITE.md). Add coding agents under **Agents**. The included Compose file does not pass `SWARM_ADAPTER` through, so with Compose select the adapter in **Agents**. See all options in the [configuration reference](docs/reference.md#environment) and [`.env.example`](.env.example), or use [npx](docs/reference.md#npx).

## Remote workers

Set `SWARM_WORKER_TOKEN` on the hub, then run the following from a clone on a Linux worker (after `npm ci`):

```bash
SWARM_URL=wss://hub.example/ws/worker \
SWARM_WORKER_TOKEN="$SWARM_WORKER_TOKEN" \
SWARM_REPOS_DIR=~/repos \
node worker/index.js
```

Connected nodes appear under **Machines**. See [Remote worker nodes](docs/remote-worker-nodes.md) for node secrets and systemd setup; Docker deployments also need to pass these variables to the hub.

## Telegram

Create a bot with [@BotFather](https://t.me/BotFather) and add its token and your chat ID in **Settings**. Use it to check status, approve or stop work, and reply to messages to steer agents. Setup for webhooks and polling, and the full command list, are in the [Telegram reference](docs/reference.md#telegram).

## Development

```bash
npm ci
npm run build
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 node server/index.js
# In another terminal, frontend development with the Vite proxy:
npm --prefix web run dev
```

The backend is Node.js 22 with Express and WebSockets (`server/`); the frontend is React 19 with Vite, Tailwind, and Three.js (`web/`).

CI runs `node scripts/ui-lint.mjs`, `npm test`, `node scripts/map-fixtures/run.mjs`, `node scripts/map.mjs check`, the frontend build, and `npm run test:e2e`. See the [CI workflow](.github/workflows/ci.yml), [`AGENTS.md`](AGENTS.md), and the [UI standard](docs/UI.md).

## License

[MIT](LICENSE) © 2026 Ruslan Popelyshyn
