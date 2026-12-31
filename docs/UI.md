# Swarm UI layout

Every page uses the same layout. Shared pieces live in `web/src/ui/Page.jsx` and are exported from `web/src/ui/index.js`. Styles are the block `Page layout standard` in `web/src/styles.css`.

## Page pattern

Top to bottom, inside `PageShell`:

1. `PageHeader`: icon (16px, accent) + title on the left, one-line subtitle under it, primary action on the right.
2. `PageSubnav`: sub-views of this page, directly under the header. Never in the top app nav.
3. `PageToolbar`: `PageSearch` on the left (fixed width), filter chips next to it, secondary actions on the right (`page-toolbar-end`).
4. Content: cards, lists, or `EmptyState`.

```jsx
import { PageShell, PageHeader, PageSubnav, PageToolbar, PageSearch, EmptyState, Segmented, Button } from "../ui/index.js";

<PageShell data-example-view="1">
  <PageHeader
    icon={Zap}
    title="Triggers"
    subtitle="Schedule missions on cron, accept signed webhooks, or chain runs on internal events."
    actions={<Button variant="primary" size="md"><Plus size={14} /> New trigger</Button>}
  />
  {subnav}
  <PageToolbar>
    <PageSearch value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search triggers…" label="Search triggers" />
    <Segmented chips row ariaLabel="Filter triggers" options={filters} />
  </PageToolbar>
  <EmptyState icon={Zap} title="No triggers yet" action={<Button variant="primary" size="md">Create first trigger</Button>}>
    A trigger starts a mission or playbook on a schedule, from a webhook, or when another run finishes.
  </EmptyState>
</PageShell>
```

Detail pages use `DetailHeader` (see below).

Sub-navigation is built in `App.jsx` and passed down as the `subnav` prop. Render `{subnav}` right after the header.

## Components

| Use | Component | Import |
|---|---|---|
| Page container, padding, full width | `PageShell` | `web/src/ui/index.js` |
| Title row | `PageHeader` | same |
| Sub-views under the header | `PageSubnav` | same |
| Search + filters row | `PageToolbar`, `PageSearch` | same |
| Filter chips | `Segmented` with `chips row` | same |
| On/off toolbar toggle | `button.page-toggle` (+ `on` when active) | CSS |
| Empty list | `EmptyState` | `web/src/ui/index.js` |
| Buttons, inputs, panels | `Button`, `Input`, `Panel` | same |

## Tokens

Use these instead of one-off pixel values.

| Token | Value | Use |
|---|---|---|
| `--space-1` … `--space-8` | 4, 8, 12, 16, 20, 24, 32px | gaps and padding |
| `--page-pad` | `--space-4` (16px) | page padding, desktop |
| `--page-pad-sm` | `--space-3` (12px) | page padding, under 640px |
| `--page-gap` | `--space-4` (16px) | gap between header, subnav, toolbar, content |
| `--page-search-w` | 320px | search field width; full width under 640px |
| `--page-title-size` | 16px | page title |
| `--radius-sm`, `--radius-md` | 4px, 6px | controls, cards. Anime is rounder by design; do not override it |

Width: every page is full width. Do not add `max-w-*` or `mx-auto` to a page container. A narrow column is only for reading text inside a card, and then the same width on every such page.

Colours: only theme CSS variables (`--text`, `--text-muted`, `--accent`, `--border`, `--surface-*`). All five themes must keep working: OLED Pro, Cyberpunk, Anime, Paper Studio, Graphite.

## Do not

- Do not invent a page header, search field, filter row, or empty state with local markup.
- Do not put sub-view tabs in the top navigation row.
- Do not change size, font weight, or position of a selected chip or tab. Selection changes colour only.
- Do not hardcode colours, or spacing that a token already covers.
- Do not add explanatory paragraphs under titles beyond the one-line subtitle.
- Do not drop `data-*` attributes that e2e tests use (`data-subnav`, `data-action`, `data-field`).

## Checklist

- [ ] All 5 themes: OLED Pro, Cyberpunk, Anime, Paper Studio, Graphite.
- [ ] 1440px and 390px: header, toolbar, and actions do not overlap or overflow.
- [ ] Selected chip, tab, and subnav item: colour changes, size and weight do not.
- [ ] Title, icon, subtitle, and primary action line up with the other pages.
- [ ] No console errors.

## Wording

- Use plain words. Prefer "schedule" over "cron", "shared notes" over "Blackboard", "runs" over "fires".
- Buttons start with a verb, in sentence case: "New mission", "Add entry", "Save changes".
- Page subtitle is one line and says what the page is for, not how it is built.
- Do not show internal ids, environment variable names, or protocol header names as visible labels.
- Keep product names that are already navigation labels: Playbooks, Topologies, Missions.

## Main menu

Order: Missions, Projects, Playbooks, Triggers, Agents, Memory, Machines, Analytics. The optional Swarm view stays named Swarm.

- Playbooks sub-views: Pipelines, Topologies.
- Agents sub-views: Agents, Roles.
- Machines and Memory have no sub-view tabs.
- Old links still work: `view=nodes&sub=agents` and `view=agents` open Agents; `view=memory&sub=roles` opens Agents → Roles.


## Sub-view switching

Sub-views of one page share the same `PageShell`, `PageHeader`, and `PageSubnav`. Switching changes only the content under the tabs.

- `PageSubnav` is a compact box, left aligned, never a full-width bar.
- The header, its title, subtitle, actions, and the subnav keep the same position, size, and content on every sub-view of that page. Only the content under the tabs changes. The selected tab is the only difference in the subnav.
- Agents and Roles share one header (`AgentsPageHeader`): title Agents, the same subtitle, and the same actions (detected CLIs, adapter, Add agent). New role and Refresh roles sit in the Roles toolbar, not in the page header. Add agent from Roles opens the Agents sub-view with the create drawer. The header keeps its last adapter and CLI state while switching.
- Playbooks and Topologies share the Playbooks title, subtitle, and New playbook action.
- A project record (Overview) keeps the Projects header and the Projects subnav, then shows the record with `DetailHeader` below the tabs.

## Detail header

Record pages and editors use `DetailHeader` from `web/src/ui/Page.jsx`.

Top to bottom:

1. Back control on its own row, left, same ghost style (`DetailBack`: `ArrowLeft` + parent name). Use `DetailBack`, not a local button. On mobile and touch screens it is at least 44px tall. Keep the existing `data-action`.
2. Title, optional status chip (`Badge`) or state control beside it, actions on the right. `DetailHeader` renders `status` outside the heading, so the heading's accessible name is only the title. All action buttons in one detail header use the same size.
3. One-line meta under the title.

Used by mission detail, project record, trigger editor, and playbook editor. A detail header nested under another page header, or in an overlay above the page (project record, playbook editor), uses `as="h2"`. Views of one record in the detail header (trigger Config / Runs) use `PageSubnav`.

Drawers (agent configure, role editor, memory entry, inspector) keep `DrawerShell`: title, optional badge, one-line subtitle, close on the right. They do not use a back button.

Machines have no separate detail page.

State in the header:

- Never show both a status chip and a toggle for the same state.
- A new record uses a create-mode header: title "New …", no status chip, no state toggle (a new trigger is enabled when saved). Primary action is Create or Save. Back is the way out.
- An existing trigger shows its name, and one state control: the Enabled toggle next to the title. No separate Enabled chip.
- Every `Toggle` needs an accessible name: its `label`, or a stable `ariaLabel`.
- Do not leave a header row that holds only one small control.
- On narrow screens, keep the primary action on the title row when it fits. If the actions do not fit, they wrap onto the next row and stay right-aligned.

## Missions

- The Missions list shows each mission (or group of runs) as its own card, directly under the toolbar and a one-line count. No outer panel wraps the cards.
- Mission detail puts the mission's own actions in `DetailHeader`: Refresh, Check merge, Clone, Delete, and Follow-up as the primary action for a finished mission.
- Mission tabs use `PageSubnav` directly under `DetailHeader`. Tabs keep their `data-feed-tab` attributes and deep links.
- Detail content is a stack of cards without an outer wrapper. Section cards use 16px padding (12px under 640px), and an empty result uses `EmptyState`.
