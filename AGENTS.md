# AGENTS.md

## Project map

Before editing, open `project-map/index.map` and the area file it names for the code you will change. Read that file directly.

- If the request conflicts with a rule, or would change a scenario, its result or its effects, say so before the change or in your final answer, and name the rule or scenario.
- After the change, run `node scripts/map.mjs impact` and the checks it lists.
- If behaviour changed on purpose, update the area file. `node scripts/map.mjs check` fails when a rule, scenario, result, effect or action text is changed or removed; only the owner may approve that (PR label `map-approved`). Do not rewrite the map to fit your change, and do not add that label yourself.
- Do not read `scripts/map.mjs`. Format: `project-map/FORMAT.md`.
