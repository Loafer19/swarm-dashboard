# Swarm Dashboard

Standalone real-time control room for the Paperclip **Grok CLI** agent swarm (`grok_local`, model `grok-4.6`).
Live at **https://swarm.popelyshyn.art**.

## Views
1. **Cards** — KPI strip + one card per agent: live status glow, role, adapter, model, current issue, run duration, tokens / cost, recent activity, `Wake / Pause / Stop / Inspect`.
2. **3D Swarm** — Three.js WebGL scene: project hubs, orbiting agent spheres with status rings (pulsing while running), open-issue octahedrons, dependency / reporting edges, glowing particles on active edges, orbit / zoom, auto-rotate, camera presets, click a node to open the inspector.
3. **Live Matrix** — task pipeline by status (with parent / `blocks` dependencies), run list and a multiplexed live log stream of `grok_local` runs with `Steer / Approve / Stop / Wake`.

## Architecture
- **Backend** (`server/index.js`, Node 22 + Express + `ws` + `pg`): read-only queries against Paperclip's Postgres (every 1.5 s), diffs broadcast over `/ws`. Control actions are proxied to Paperclip's HTTP API with a board API key.
- **Frontend** (`web/`, React 19 + Vite + Tailwind 4 + vanilla `three`).
- Serves the built frontend on port `3000`.

## Environment
| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Paperclip Postgres (used read-only) |
| `PAPERCLIP_COMPANY_ID` | Company to show (defaults to the first company) |
| `PAPERCLIP_API_URL` | Internal Paperclip URL, e.g. `http://compose-back-up-cross-platform-application-aka5f4-paperclip-1:3100` |
| `PAPERCLIP_API_KEY` | Paperclip board API key for control actions |
| `DASHBOARD_PASSWORD` | If set, the whole dashboard (API + WebSocket) requires this password |
| `POLL_MS` | Poll interval, default 1500 |

State `mode`: `live` (active runs), `idle` (connected, no active runs), `demo` (no DB configured), `error`.

## Develop
```bash
npm install && npm --prefix web install
npm run build
node server/index.js          # http://localhost:3000
npm --prefix web run dev      # Vite dev server with proxy
```
