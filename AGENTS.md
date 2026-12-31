# AGENTS.md

## Project map

The project map is a CI guard and documentation for this project. You do not need to read it at the start of every task.

- CI checks the map with `node scripts/map.mjs check`.
- If your change makes `check` fail (a new file, route or store is not covered, a rule is weakened, or a contract is broken), update the relevant `project-map/*.map` entries in the same PR. `project-map/index.map` shows which area file covers which code.
- `node scripts/map.mjs impact` is optional help for finding what a change affects.
- If a rule, scenario, result, effect or action text is changed or removed on purpose, only the owner may approve that (PR label `map-approved`). Otherwise fix the code rather than rewriting the map to fit your change, and do not add that label yourself.
- Format: [`project-map/FORMAT.md`](project-map/FORMAT.md).

## UI

Follow [`docs/UI.md`](docs/UI.md) when changing the UI layout.
