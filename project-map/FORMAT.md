# Project map format

A compact text map of this repo for agents: product objects, rules and checkable behaviour, split by area.

- `project-map/index.map`: area -> file -> code paths.
- `project-map/<area>.map`: hand-written meaning, objects, rules and scenarios for one area.
- Code structure (folders, imports, routes, client -> route links, tables) is derived from the code in memory by `node scripts/map.mjs`. It is not stored in the repo.

## Grammar

A block starts at column 0: `<kind> <name>`. Its lines are indented by two spaces: `key: value`, or an edge `> a b` (uses) / `< a b` (used by) in generated output. `#` starts a comment. A key may repeat.

| kind | name | fields |
| --- | --- | --- |
| `area` | area id (index only) | `file:` area files, `code:` paths |
| `folder` | folder path, `(n)` files | `>` imported folders (generated) |
| `part` | source file | generated `>` imports, `<` used by, `routes:`, `calls:`; hand-written `does:` |
| `link` | `http <METHOD> <route>`, `ws <path>`, `table <name>`, `json <file>` | `server:`, `client:`, `schema:`, `store:` |
| `object` | product object id | `does:`, `in:`, `states:`, `via:`, `action: <name> \| <input> -> <result> \| [<state change> \|] <route or files>`, `rel: <verb> <object>` |
| `rule` | rule id | `rule:`, `where:` |
| `flow` | scenario id | `why:`, `given:`, `when:`, `then:`, `never:`, `steps:`, `via:`, `rules:`, `effects:`, `check:`, `variant:` |

Steps: object action `mission.create`, child flow `flow:<id>`, or state change `mission:running->done`.

`variant: <name> \| <condition> -> <result> \| [effects: ...] \| <check>`.

`check:` is a real test command, optionally `# "<test title>"`, or `unchecked <why>`.

## Client links

Client URLs are read from the JS/JSX syntax tree (parser: `rolldown/parseAst`, from rolldown, a dependency of vite in `web/`). String concatenation and template literals become path patterns, and the HTTP method is taken from the call options or the request helper. A static route wins over a `:param` route. A call whose path or method cannot be resolved, or that matches several routes, is listed by `check` as unresolved and is not linked.

## Commands

- `show [name]`, `show --json`: text views, or the whole model as JSON. In JSON, each object, rule and flow has `area` (the area whose file holds it), and each file has `areas` (areas in index.map whose code paths contain it; empty when none do).
- `impact [files...]`: affected parts, objects, rules, scenarios and test commands for the git diff or given files.
- `build`: print the generated structure.
- `check`: parse errors, missing references, missing tests, index coverage, unresolved imports, and weakening.

## Weakening

Compared with the base branch (`MAP_BASE` or merge-base with `origin/main`), `check` fails when a rule text is changed, added to or deleted, a rule scope is narrowed, a scenario or variant is deleted, or its `given`, `when`, `then`, `never`, effects, steps or check is changed or removed, a `then` line is added, or an object action line changes. Approval: the owner adds the PR label `map-approved`, which CI passes to the check, or sets `MAP_APPROVE_WEAKENING=1` locally. Limits: anyone who can label the PR, including an agent using the owner's account, can approve. Agents must not add the label themselves. A passing check means the map is consistent and named tests exist; it does not run tests or prove behaviour.

Flows about behaviour with no product object (login, logout, session, health, theme) stay in their area file and are not attached to an object.
