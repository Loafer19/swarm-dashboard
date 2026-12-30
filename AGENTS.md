# AGENTS.md

## Project map

Before changing code, read the project map:

1. `node scripts/map.mjs show` for product objects and folders (level 0).
2. `node scripts/map.mjs impact` for the files you changed: affected parts, objects, rules, flows to re-check and their test commands.
3. `node scripts/map.mjs show <object|folder|file|flow>` to drill down.

If you change behaviour, update `project-map/notes.map` (objects, rules, flows) and run `node scripts/map.mjs build`. Do not weaken a flow, variant, result, effect or check to make `check` pass; ask the owner. Format: `project-map/FORMAT.md`.
