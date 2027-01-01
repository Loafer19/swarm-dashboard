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
| Buttons, inputs, panels | `Button`, `Input`, `Textarea`, `Panel` | same |
| Label, hint, error | `Field` | same |
| Modal shell | `Modal`, `ModalFrame` | same |
| Drawer and side panel | `Drawer`, `DrawerShell` | same |
| Status chip | `Badge` | same |
| On/off switch | `Toggle` | same |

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

## Modals, drawers, and side panels

Overlays share one header component, `OverlayHeader` (`web/src/ui/DrawerShell.jsx`). `ModalFrame` and `DrawerShell` both render it, so a modal and a drawer use the same sizes: icon (16px), visible title (`h2`, 14px, weight 600), optional subtitle, optional count badge, and a close control on the right. The subtitle wraps to two lines (`.overlay-subtitle`); it does not truncate to one line. The close control is an X button with an accessible name (`Close …`). It does not say "Back". A wizard that moves between steps uses `DetailBack` for the previous step and keeps its `data-*` attribute.

`Modal` (Radix dialog) supplies the scrim, focus trap, and Escape-to-close. The accessible dialog name is on `Modal`. `ModalFrame` is the visible frame:

1. Header (`OverlayHeader` / `.overlay-head`): icon, title, subtitle, close.
2. Body (`.overlay-body`): the form or list. It scrolls. The header and footer stay put.
3. Footer (`.overlay-foot`): actions, right-aligned, same button size. Cancel is a `Button` (default `type="button"`). The primary action is on the right and uses `type="submit"` inside a form.

Do not put a raw `h1` in an overlay. Do not size a page or a modal with `max-w-*` or `mx-auto`. A narrower dialog adds `overlay-modal-narrow` on `Modal`.

`DrawerShell` is the side panel (settings, inbox, agent configure, inspector). It uses the same `OverlayHeader`, including the optional badge. No back button. The docked inspector keeps `data-action="close-inspector"`. Wide content stays full width; a drawer is only for a record that sits over the page.

Command palette uses the same header and close. Its search field is the header control (`data-cmdk-input`). Results are a listbox. An empty result uses `.ui-state`.

The onboarding wizard uses `OverlayHeader` (title, step subtitle, close on the right). Its stepper sits in its own row under the header, and every `data-ob-*` attribute stays. Previous step (`DetailBack`) and footer actions follow this section. The backdrop uses `--scrim`, a dark translucent layer, so it dims the page on light themes too.

## Forms

Use `Field` for every labelled control.

- The label is visible. A required field shows an asterisk that is `aria-hidden`, and the control sets `required` or `aria-required`.
- A hint is one short line under the control (`.ui-field-hint`). Put longer explanations in a tooltip.
- An error replaces the hint (`.ui-field-error`, `role="alert"`) and the field gets `is-error`.
- Fields in one row use `.overlay-fields` so the labels share one line and the controls share one height. Under 640px the row becomes one column.
- Do not show internal ids. A created task may show its public identifier, not a database id.

`Toggle` is the on/off control. A few fixed choices use `Segmented` (icon, short label, tooltip), not a set of unrelated buttons. A long list uses `Select`.

## States

| State | What to render |
|---|---|
| Loading | `.ui-state` with `role="status"`. One short line, such as "Loading 3D…". |
| Empty | `EmptyState` on a page (icon, title, one line, optional action). `.ui-state` inside an overlay or a log. |
| Error | `.ui-field-error` with `role="alert"` next to the control that failed. A failed action that should not stay on the form uses `pushToast({ ok: false, text })`. |
| Whole-page load error | `LoadError` (`web/src/ui/LoadError.jsx`) in place of the page content when the page data failed to load. It says "Could not load …", shows the error message, and offers Retry (`data-action="retry-load"`). It is not an empty state: do not show `EmptyState` after a failed load. Use `compact` inside a panel. |
| Success toast | `pushToast({ ok: true, text })`. The toast is the confirmation. Do not also leave a paragraph that repeats it, except a status line that replaces the form while it closes. |

Loading, empty, and error copy stays short. Do not add a second explanation under it.

## Status colours

Running, waiting, done, failed, and stopped use the same five colours on every screen. Map a status with `statusTone` / `Badge`, or colour text and dots with `.status-running`, `.status-waiting`, `.status-done`, `.status-failed`, `.status-stopped`. Do not pick a one-off hex for a status.

| Tone | Statuses | Token |
|---|---|---|
| running | `running`, `in_progress` | `--status-running` |
| waiting | `queued`, `pending_approval`, `timed_out`, `stuck`, `todo`, `backlog`, `in_review`, `blocked`, `review` | `--status-warn` |
| done | `idle`, `active`, `succeeded`, `done` | `--status-idle` |
| failed | `error`, `failed` | `--status-error` |
| stopped | `paused`, `cancelled`, `terminated`, `stopped`, and any unknown status | `--status-stopped` |

`Badge` (`.ui-badge-stopped`) and `.status-stopped` both use `--status-stopped`. Every theme block sets that token (OLED Pro, Cyberpunk, Anime, Paper Studio, Graphite). `--status-muted` is the same value in each theme, so a stopped badge and a stopped label do not diverge. Anime and Paper Studio (light) keep the token dark enough to read on a light surface. A selected or hover state changes colour and background only. Size, font weight, and position stay the same, including a reserved "Unsaved" chip (`.is-reserved` keeps the width while it is hidden) and a Save button that stays `secondary` when a draft is dirty.

Canvas and graph code reads the token through `statusToneColor` so the swatch follows the active theme. It does not paint from a hardcoded palette when the token is available.

## Accessibility

- Every `Toggle` has a visible `label` or an `ariaLabel` (`aria-label`). The accessible name does not change the width of the row: keep the visible label stable, and put the on/off detail in `ariaLabel` or a tooltip.
- `:focus-visible` uses a 2px `--accent` outline. Do not remove it. The dialog container may use `outline: none` on mouse focus only.
- On viewports at or under 720px, and on a coarse pointer, these are at least `--touch-min` (44px): back (`DetailBack`), close, overlay footer buttons, drawer buttons, segmented scene controls, topology inspector segments (`.topo-seg`), delete / open-memory / make-head, graph tools, project section tabs (`.proj-tab`), page subnav tabs (`.subnav-btn`), the mobile bottom nav (`.mobile-nav-btn`), live-run tabs and the raw-log toggle, command-palette rows, overlay selects, toggle rows, and onboarding steps. The mobile bottom nav selected item changes colour and background only; its weight stays 400 so the item does not grow.
- Icon-only buttons have an accessible name. Decorative icons are `aria-hidden`.
- Keep every e2e `data-*` attribute and every deep link. Do not rename routes.

## Side panels and studio chrome

- The docked Inspector uses `DrawerShell` with `OverlayHeader`. Its Overview / Live console switch is `PageSubnav`. Content is grouped into `.inspector-section` cards, each with a `.drawer-section-title`. Actions use the shared `Button` sizes. The header already shows the agent name, so the body does not repeat it.
- Topology Studio settings use `OverlayHeader` (title, topology name as subtitle, close on the right, `data-action="close-inspector"`). Labelled controls use `Field`. Group labels use `.drawer-section-title`.

## UI lint ratchet

`node scripts/ui-lint.mjs` runs in the CI `test` job. Besides matching the allowlist to the current tree, it compares `scripts/ui-lint.allowlist.json` with the base branch (`UI_LINT_BASE_REF`, else the merge-base with `origin/main` or `main`). A new entry, or a count above the base count, fails. When the base has no allowlist yet, the base tree is linted instead. `--write-allowlist` only rewrites the file locally; CI never runs it, so regenerating the allowlist cannot hide a new violation.
