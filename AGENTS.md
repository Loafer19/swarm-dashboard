# AGENTS.md

## Project map

The project map is a CI guard and documentation for this project. You do not need to read it at the start of every task.

- CI checks the map with `node scripts/map.mjs check`.
- If your change makes `check` fail (a new file, route or store is not covered, a rule is weakened, or a contract is broken), update the relevant `project-map/*.map` entries in the same PR. `project-map/index.map` shows which area file covers which code.
- `node scripts/map.mjs impact` is optional help for finding what a change affects.
- If a rule, scenario, result, effect or action text is changed or removed on purpose, only the owner may approve that (PR label `map-approved`). Otherwise fix the code rather than rewriting the map to fit your change, and do not add that label yourself.
- Format: [`project-map/FORMAT.md`](project-map/FORMAT.md).

## Pull requests

- Open pull requests as drafts (`gh pr create --draft`) unless the task explicitly asks for a ready PR.
- The Swarm PR review trigger ignores drafts. Mark the PR "Ready for review" to start the review.
- To run the review again on the same commit: `gh pr ready N --undo && gh pr ready N`.
- A trigger with "Require approval before launch" holds each cron, webhook or event fire as `waiting_approval` until a human approves or rejects it in the Inbox or Telegram.

## Releases

- The first non-empty line under a version heading in `CHANGELOG.md` is the release summary. The Release workflow uses it as the GitHub Release title: `vX.Y.Z — <summary>`.

## UI

Follow [`docs/UI.md`](docs/UI.md) when changing the UI layout.
