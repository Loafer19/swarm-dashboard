# Swarm Dashboard reference

[Back to README](../README.md)

## Alternative installation

### npx

The passwordless examples below are for local development and listen only on `127.0.0.1`. Otherwise, export `DASHBOARD_PASSWORD` and omit `DASHBOARD_ALLOW_EMPTY_PASSWORD=1`.

```bash
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 npx github:Loafer19/swarm-dashboard
```

```bash
DASHBOARD_ALLOW_EMPTY_PASSWORD=1 npx github:Loafer19/swarm-dashboard --demo --port 3000
npx github:Loafer19/swarm-dashboard --database-url postgres://user:pass@localhost:5432/paperclip --paperclip-url http://127.0.0.1:3100
```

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

`GET /api/health` is a public readiness check. It returns `200` with `{"ok":true,...}` when the SQLite database responds and the data directory is writable, or `503` with `ok: false` otherwise. Both responses include the `version` from `package.json`, which is also shown at the bottom of Settings.

## Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token.
2. Send the bot a message, then read `https://api.telegram.org/bot<token>/getUpdates` once to find your `chat.id`. You can also paste both into the gear menu → Settings. The token is stored on the server and only a mask is sent back to the browser.
3. **Webhook** (a host Telegram can reach): set `TELEGRAM_WEBHOOK_SECRET` to a long random value, then point the webhook at `<SWARM_PUBLIC_URL>/api/telegram/webhook` with that same secret. The dashboard rejects the update when the secret is unset or `X-Telegram-Bot-Api-Secret-Token` does not match, and it ignores every other chat. Polling does not use this secret.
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

## Sub-mission rollup

Sub-missions spawned by a parent mission's supervisor (`spawn_sub_mission`) inherit the parent's repo, base branch, projects and build command. Their worker and supervisor prompts forbid opening a PR: they commit and push their branches and finish with a summary and branch names. Follow-up missions are not sub-missions and keep their own PRs.

When every sub-mission (recursively) is done, the server collects their branches with summaries and diff stats and spawns an **integrator** worker in the parent mission. The integrator creates `swarm/<parent-id>-integration` from the base ref, merges each sub-mission branch, resolves conflicts, runs the build and light checks, pushes, and opens ONE draft PR. A nested sub-mission that has its own sub-missions integrates them into a branch without a PR.

After the integrator finishes, the server checks that the integration branch exists and contains every sub-mission branch, then runs the integration gate on it. If verification fails, the concrete error goes back to the same integrator (up to 3 attempts); after that the mission asks the owner. The parent cannot complete before the integration is verified, and the parent's PR is only the integrator's PR. The mission page lists sub-missions with their branches and shows the integration status, branch and PR.

## Pull requests and reviews

Swarm missions and playbooks open pull requests as drafts by default (`gh pr create --draft`). The PR review trigger ignores drafts and fires on `ready_for_review`, so mark a pull request **Ready for review** to start the Swarm review. To run the review again on the same commit, use `gh pr ready N --undo && gh pr ready N`.

## Triggers

A trigger can require approval before launch (`approval: { required: true, expiresHours: 24 }`, set in the trigger editor under Execution Policy). When such a trigger fires from cron, a webhook or an event, it does not start the mission or playbook. The run is saved as `waiting_approval` with the rendered target and appears in the Attention Inbox and as a Telegram card with **Approve** and **Reject**. Approve launches exactly what would have launched, once; reject marks the run `rejected`; a request that nobody decides expires after `expiresHours` (1 to 720, default 24) and never launches. "Fire now" launches directly. The cooldown counts from the fire time. With concurrency `skip` or `queue`, a pending request blocks later fires, and a repeated fire for the same pull request (the same day for cron, or the same body for other webhooks) is skipped as `approval_pending`. For GitHub PR review webhooks with comments enabled, the single review comment says the review is waiting for approval. API: `GET /api/triggers/pending-approvals`, `POST /api/triggers/:id/runs/:runId/approve`, `POST /api/triggers/:id/runs/:runId/reject`.

## Releases

1. Create a branch `release/x.y.z` from `main`.
2. Set `version` to `x.y.z` in the root `package.json`, `server/package.json`, `web/package.json` and the corresponding entries in `package-lock.json`.
3. In `CHANGELOG.md`, move the `## [Unreleased]` entries into a new `## [x.y.z] - YYYY-MM-DD` section and update the comparison links at the bottom.
4. Open a PR and merge it into `main`. The [Release workflow](../.github/workflows/release.yml) creates the tag `vX.Y.Z` and publishes a GitHub Release with the notes from that changelog section. The release title is `vX.Y.Z — <summary>`, where the summary is the first non-empty line under the version heading (just `vX.Y.Z` when the section starts with a subsection). If needed, run the workflow manually from `main` under Actions → Release.

## Data

Per-agent caps, projects, missions, triggers, playbooks, topologies, memory scopes, and Telegram settings live in the SQLite database `SWARM_DATA_DIR/swarm.sqlite`. On first startup, legacy JSON stores are imported once and the original files are left untouched as a backup; later edits to those files are ignored. See [SQLite persistence](../server/store/SQLITE.md). The default data directory, `./data`, is gitignored. Docker Compose mounts a named volume at `/data`. The image entrypoint creates the directory and starts the server as the unprivileged `node` user. If the configured directory is not writable, the process falls back to `/tmp/swarm-dashboard`.

Nothing here writes to Paperclip's database. Control actions go through Paperclip's HTTP API.
