# SQLite persistence

Swarm stores operational state in `SWARM_DATA_DIR/swarm.sqlite` using Node's built-in `node:sqlite` (WAL mode). Multi-row writes run inside a transaction. There is no new npm dependency.

## Import

On first startup the server reads the known Swarm store files under `SWARM_DATA_DIR` once (`missions.json`, `missions-archive.jsonl`, `memory-events.jsonl`, `projects.json`, `playbooks.json`, `playbook-runs.json`, `artifacts/index.json`, memory, local adapter, worker drains, topologies, budgets, plugins, adapter mode, and Telegram state). Payload and cache trees such as artifact bodies under `artifacts/`, `local-logs/`, `supervisor-scratch/`, and cloned repos are never imported, so they never reach `meta` or `GET /api/backup`, and a broken payload file never blocks startup.

The import marker is the `meta` row whose key is `import_complete`. The value is the UTC timestamp of the successful import.

- A missing file is skipped.
- A file that is present but corrupt or unreadable is not overwritten. `import_complete` is not set, and the process exits before it listens.
- After `import_complete` is set, later startups do not read the JSON files again. Editing those files does not change the database.

The original files stay in place, including `missions.json` and `missions-archive.jsonl`. They are the backup. The server does not delete them and does not write them after import.

`missions.archived` is a boolean, default false. Rows imported from `missions-archive.jsonl` are stored with `archived = true`. There is no 60-mission cap and no eviction. `GET /api/missions` returns archived and active rows. `GET /api/missions?archived=only` still returns only archived rows.

## Backup

`GET /api/backup` uses the same dashboard session auth as other `/api` store reads. A mission run token cannot call it.

The success body is `application/json`:

- `tables.projects`
- `tables.missions` (`archived` boolean)
- `tables.runs` (local adapter runs)
- `tables.workers` (mission workers, local agents, and drain flags)
- `tables.artifacts` (metadata and `relPath` only; file bytes stay on disk under `artifacts/`)
- `tables.playbooks`
- `tables.pipeline_runs`
- `tables.memory_scopes`
- `tables.memory_items`
- `tables.events`
- `tables.triggers` (empty until a caller stores trigger rows)
- `tables.meta` (import marker and documents that are not their own table, such as budgets and telegram config)

Failure is `{ "error": "..." }` with the error's HTTP status, or 500.

Mission documents keep nested workers and other objects in the `data` JSON column. The `workers` table is a projection of those workers plus local agents and drain ids, so the mission payload does not have to be normalized.

## Rollback

1. Deploy the previous release.
2. Leave the JSON and JSONL files in `SWARM_DATA_DIR` where they are. That release reads those files.
3. `swarm.sqlite`, `swarm.sqlite-wal`, and `swarm.sqlite-shm` can be kept or removed. The previous release does not open them and does not require them.

Rollback restores the snapshot from import time. Writes made after import exist only in SQLite. Call `GET /api/backup` first if those later writes need to be kept.
