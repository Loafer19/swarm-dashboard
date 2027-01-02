# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Project Overview loads faster: stale analytics and overview are returned immediately and refreshed in the background, analytics is kept across restarts, GitHub CI runs and pull requests are cached and updated incrementally, and analytics and overview requests start right after the session check. Duplicate project, worker and onboarding requests are removed, and GitHub pull request states, memory scopes and machines load only on the tabs that show them.
- Project Overview CI analytics counts only CI runs on branches and pull requests created by Swarm missions. The card is labelled Swarm CI, and the default-branch CI status stays in its footer.


### Added
- **Swarm review status on GitHub**: a PR review trigger with GitHub comments also publishes a `Swarm / review` commit status on the commit the review was requested for: pending while it waits for approval, runs, or waits for a decision; success when the reviewer approved; failure when the reviewer requested changes; error when the review was rejected, expired, skipped, stopped, deleted, failed, or ended without a clear verdict. The status follows the reviewer's own text and links to the mission. A new commit never inherits an earlier result. The "review started" comment is no longer posted; the final review comment stays. Swarm's CI indicators ignore this status.
- **Project overview analytics**: a Mission → PR → CI → Deploy pipeline, an activity heatmap, token usage and duration charts, controlled by one Hour / Day / Week switch in Kyiv time.
- **Project health**: a project's Overview shows environment status and latency, default-branch CI, the latest deploy, and mission success with spend for the last 7 and 30 days.
- **Project automations**: on a project, turn on PR review or a weekly audit for that project's default repository. A trigger that already covers the repository stays as it is, and only a template-created trigger can be turned off.
- **Project rules** on a project's Settings tab: a default mission budget, allowed machines and CLIs (Grok, Claude, Codex), branch base rules, commit author, draft pull requests, and conventions. Projects without rules keep the current behaviour.
- **Sub-mission rollup**: sub-missions work on branches and never open a PR; when they finish, the server spawns an integrator worker in the parent that merges their branches into `swarm/<parent-id>-integration` and opens ONE draft PR, with server verification and retries back to the integrator. The mission page shows sub-mission branches and integration status.
- Unified **LiveLog** viewer across Missions, Run/Agent Inspector, and Playbook step activity, backed by a pure stream-json parser for grok, claude, and codex tool calls, thinking, messages, and errors.
- Quick access to live logs via a **Live** button on running agent cards and a clickable active-runs popover on the top status strip.

### Fixed
- Project automations stay on screen when a project has no repository slug or base branch: both switches remain off, with a note, instead of a load error.
- Rollup parents no longer report no progress while sub-missions are running; approving such an escalation keeps the parent active until integration finishes.
- Prevented missions and local CLI runs from adopting unrelated, already-merged, or closed PRs mentioned in tool-call file reads (such as `CHANGELOG.md`) or owned by other missions.

### Added
- Trigger option **Require approval before launch**: cron, webhook and event fires wait as `waiting_approval` in the Attention Inbox and in Telegram with Approve / Reject, expire after a configurable time (default 24 hours), and launch once when approved.

### Changed
- Project Overview no longer repeats mission and artifact lists; environments and project setup are in Settings. All projects no longer shows the bottom recent missions and environments cards.
- Missions and playbooks open pull requests as drafts by default (`gh pr create --draft`); mark a PR ready for review to start the Swarm review.
- The Release workflow titles each GitHub Release "vX.Y.Z — <summary>" from the first line under the version heading in this changelog.

## [0.6.0] - 2027-01-02

Project map and UI standard.

### Added
- **Project map** for agents, checked in CI ([#67](https://github.com/Loafer19/swarm-dashboard/pull/67)).
- Versioned releases, this changelog, and the Swarm version in Settings.

### Changed
- Standardized page layout ([#68](https://github.com/Loafer19/swarm-dashboard/pull/68)), sub-view switching and detail headers ([#69](https://github.com/Loafer19/swarm-dashboard/pull/69)), and overlays and panels, with a UI lint in CI ([#71](https://github.com/Loafer19/swarm-dashboard/pull/71)).
- Database VACUUM runs in a separate process, and the mission list supports optional pagination ([#73](https://github.com/Loafer19/swarm-dashboard/pull/73)).
- Shorter, restructured README with refreshed screenshots and updated worker setup ([#74](https://github.com/Loafer19/swarm-dashboard/pull/74)).

### Fixed
- Missions fail when supervisor dispatch fails; trigger projects resolve by repository ([#70](https://github.com/Loafer19/swarm-dashboard/pull/70)).
- Readable accent labels in light themes and 44px touch targets ([#72](https://github.com/Loafer19/swarm-dashboard/pull/72)).

### Security
- Worker nodes are protected by per-node secrets, webhook secrets are hidden from API responses, and session cookies are Secure when the public URL uses HTTPS ([#73](https://github.com/Loafer19/swarm-dashboard/pull/73)). Upgrade remote workers together with the server.

## [0.5.0] - 2026-12-30

Quality metrics, roles and Topology Studio.

### Added
- **Agent quality metrics** and a CI gate before approval ([#48](https://github.com/Loafer19/swarm-dashboard/pull/48)).
- Playwright end-to-end tests in CI, Telegram stability alerts, retention and `/api/health` ([#49](https://github.com/Loafer19/swarm-dashboard/pull/49)).
- **Worker self-check** before review, with checklists stored in memory ([#51](https://github.com/Loafer19/swarm-dashboard/pull/51), [#53](https://github.com/Loafer19/swarm-dashboard/pull/53)).
- Optional GitHub comments for PR review triggers ([#52](https://github.com/Loafer19/swarm-dashboard/pull/52)).
- **Topology Studio**: chart and access matrix, head agent and role handbooks ([#54](https://github.com/Loafer19/swarm-dashboard/pull/54)).
- Unified **roles registry** and explicit worker-to-node assignment ([#60](https://github.com/Loafer19/swarm-dashboard/pull/60)).

### Changed
- Health checks use `/api/health`; `/healthz` was removed ([#50](https://github.com/Loafer19/swarm-dashboard/pull/50)).
- Memory keeps only durable project knowledge ([#64](https://github.com/Loafer19/swarm-dashboard/pull/64)).
- Reduced snapshot and 3D updates ([#63](https://github.com/Loafer19/swarm-dashboard/pull/63)).
- Moved the topology settings panel below the chart and matrix ([#66](https://github.com/Loafer19/swarm-dashboard/pull/66)).
- Checklist checks are suggested only from real review findings ([#59](https://github.com/Loafer19/swarm-dashboard/pull/59)).

### Fixed
- Memory checklist review findings ([#56](https://github.com/Loafer19/swarm-dashboard/pull/56)).
- Reviewer verdicts are preserved and parsed correctly; unblocked automatic PR reviews and retrying interrupted reviewers ([#55](https://github.com/Loafer19/swarm-dashboard/pull/55), [#58](https://github.com/Loafer19/swarm-dashboard/pull/58)).
- Only one PR review comment is kept when a deploy overlaps server processes ([#57](https://github.com/Loafer19/swarm-dashboard/pull/57)).
- Full reports from report-only audits are preserved ([#61](https://github.com/Loafer19/swarm-dashboard/pull/61)).
- Initial session screen ([#63](https://github.com/Loafer19/swarm-dashboard/pull/63)).
- Memory entries age only within their own project ([#65](https://github.com/Loafer19/swarm-dashboard/pull/65)).

### Security
- Hardened helper processes, auth sessions, proxy trust, worker authentication and Telegram setup ([#62](https://github.com/Loafer19/swarm-dashboard/pull/62)).

## [0.4.0] - 2026-12-30

Security, SQLite, live sync and triggers.

### Added
- Mission Result panel, clickable topology nodes, budgets in Settings and a merged token KPI ([#28](https://github.com/Loafer19/swarm-dashboard/pull/28)).
- Mission artifacts API and follow-up missions ([#29](https://github.com/Loafer19/swarm-dashboard/pull/29)).
- Mission archive, archived missions view, per-mission repository binding and settings backup download ([#30](https://github.com/Loafer19/swarm-dashboard/pull/30), [#35](https://github.com/Loafer19/swarm-dashboard/pull/35)).
- Mission and human-gate DAG steps, multi-source artifact inputs and an Analyze → Approve → Fix → Review template ([#31](https://github.com/Loafer19/swarm-dashboard/pull/31)).
- Full-page **playbook editor** with an interactive DAG ([#42](https://github.com/Loafer19/swarm-dashboard/pull/42)).
- **Triggers**: cron, webhook and event triggers ([#45](https://github.com/Loafer19/swarm-dashboard/pull/45)).
- **Onboarding**: getting-started modal, checklist and Telegram managed-bot setup ([#46](https://github.com/Loafer19/swarm-dashboard/pull/46)).

### Changed
- Structure pass: single-source tabs, global Memory, Machines rename and compact status strip ([#27](https://github.com/Loafer19/swarm-dashboard/pull/27)).
- Swarm state is stored in **SQLite**, with legacy data imported on startup, and CI added ([#36](https://github.com/Loafer19/swarm-dashboard/pull/36), [#37](https://github.com/Loafer19/swarm-dashboard/pull/37)).
- **WebSocket sync** with a sequenced event log replaces polling ([#39](https://github.com/Loafer19/swarm-dashboard/pull/39)).
- Lightweight mission list, no idle refetching, compressed responses and slimmer dashboard state ([#38](https://github.com/Loafer19/swarm-dashboard/pull/38), [#40](https://github.com/Loafer19/swarm-dashboard/pull/40)).
- Cleaned up the Playbooks page and added preset deletion; roomier playbook editor ([#43](https://github.com/Loafer19/swarm-dashboard/pull/43), [#44](https://github.com/Loafer19/swarm-dashboard/pull/44)).
- Standardized the Telegram control panel, rich cards and menu keyboards ([#47](https://github.com/Loafer19/swarm-dashboard/pull/47)).

### Fixed
- Atomic JSON writes and fail-closed data directory ([#32](https://github.com/Loafer19/swarm-dashboard/pull/32)).
- Tick re-entry, stuck watchdog and webhook handling ([#33](https://github.com/Loafer19/swarm-dashboard/pull/33)).
- Mission detail actions wrap on narrow screens; modal scrolling and playbook form layout fixes ([#27](https://github.com/Loafer19/swarm-dashboard/pull/27), [#41](https://github.com/Loafer19/swarm-dashboard/pull/41), [#42](https://github.com/Loafer19/swarm-dashboard/pull/42)).

### Security
- Scoped run tokens for memory and artifacts ([#29](https://github.com/Loafer19/swarm-dashboard/pull/29)).
- Agent environment allowlist ([#30](https://github.com/Loafer19/swarm-dashboard/pull/30)).
- Health checks protected against SSRF ([#33](https://github.com/Loafer19/swarm-dashboard/pull/33)).
- Closed the open control plane and fixed Secure cookies ([#34](https://github.com/Loafer19/swarm-dashboard/pull/34)).

## [0.3.0] - 2026-12-29

Remote workers, projects and Memory v1.

### Added
- Watchdog respawn, file locks, uncached token budget, one-click resume, repository picker and Telegram cards ([#15](https://github.com/Loafer19/swarm-dashboard/pull/15)).
- **Remote worker nodes** and fixed enforcement of the active worker limit ([#16](https://github.com/Loafer19/swarm-dashboard/pull/16)).
- **Projects** restructure with left sub-navigation, agents drawer under nodes, work grid and environment health ([#21](https://github.com/Loafer19/swarm-dashboard/pull/21)).
- **Telegram control panel** organized around projects ([#22](https://github.com/Loafer19/swarm-dashboard/pull/22)).
- Topology explanations, live mission mini-map and refreshed README screenshots ([#23](https://github.com/Loafer19/swarm-dashboard/pull/23)).
- **Memory v1**: layered scopes, handbooks, budgets, FTS5 search and retrospective queue ([#24](https://github.com/Loafer19/swarm-dashboard/pull/24)).

### Changed
- UI cleanup, standardization of the five themes, unified Lucide icons and desktop hover polish ([#17](https://github.com/Loafer19/swarm-dashboard/pull/17)).
- Safe deletions, desktop improvements, unified drawers and history, Analytics BurnChart and budget settings ([#18](https://github.com/Loafer19/swarm-dashboard/pull/18)).
- Improved navigation, KPIs, live logs and steering, and node controls ([#19](https://github.com/Loafer19/swarm-dashboard/pull/19)).
- New Mission form, project merging, missions list, cleaner Overview and mobile improvements ([#25](https://github.com/Loafer19/swarm-dashboard/pull/25)).

### Fixed
- Supervisor loop: compact context, PR-aware completion and deduplicated spawning ([#20](https://github.com/Loafer19/swarm-dashboard/pull/20)).
- Blackboard, logs and diffs, token-first analytics, error states, artifacts and projects overview ([#26](https://github.com/Loafer19/swarm-dashboard/pull/26)).

## [0.2.0] - 2026-12-27

Local CLI, Supervisor missions and Topology Studio.

### Added
- **Live Activity / Results stream** in the Agent Console ([#1](https://github.com/Loafer19/swarm-dashboard/pull/1)).
- **Local CLI adapter** running grok, Claude and Codex in git worktrees, plus a Dockerfile for the grok CLI ([#3](https://github.com/Loafer19/swarm-dashboard/pull/3), [#11](https://github.com/Loafer19/swarm-dashboard/pull/11)).
- **DAG playbooks** with dynamic fan-out and preview; redesigned fan-out ([#4](https://github.com/Loafer19/swarm-dashboard/pull/4), [#5](https://github.com/Loafer19/swarm-dashboard/pull/5), [#6](https://github.com/Loafer19/swarm-dashboard/pull/6)).
- **Supervisor missions** with an orchestrator loop, watchdog, blackboard, autonomy policy and optional API supervisor ([#5](https://github.com/Loafer19/swarm-dashboard/pull/5), [#6](https://github.com/Loafer19/swarm-dashboard/pull/6), [#10](https://github.com/Loafer19/swarm-dashboard/pull/10)).
- **Topology & Memory Studio** with layered memory scopes, four swarm presets and permission-checked prompts ([#7](https://github.com/Loafer19/swarm-dashboard/pull/7)).
- **Integration Gate**, cycle telemetry, peer/hierarchy runtime and model-tier routing ([#8](https://github.com/Loafer19/swarm-dashboard/pull/8)).

### Changed
- **Telegram**: rich cards, live progress, completions, `/run`, reply-to-steer and quiet mode ([#2](https://github.com/Loafer19/swarm-dashboard/pull/2)).
- Direct commits added activity and results to playbook runs, a plugin registry, operational KPIs, per-run Stop, improved command palette and mobile layout.

### Fixed
- UI polish: loading flash, topology pills, feed header, contrast and other text ([#9](https://github.com/Loafer19/swarm-dashboard/pull/9)).
- Mission token accounting, phantom wakeups and token budgets; support for Paperclip missions ([#6](https://github.com/Loafer19/swarm-dashboard/pull/6), [#10](https://github.com/Loafer19/swarm-dashboard/pull/10)).
- Event-driven supervisor wake, cycle extension on approval and a Cancelled board column ([#12](https://github.com/Loafer19/swarm-dashboard/pull/12)).
- Prevented truncation of large supervisor JSON decisions ([#13](https://github.com/Loafer19/swarm-dashboard/pull/13), [#14](https://github.com/Loafer19/swarm-dashboard/pull/14)).
- Direct audit fixes deduplicated logs and steering, brought playbook gates to the inbox and Telegram, distinguished failed and stuck runs, and enforced the daily budget.

## [0.1.0] - 2026-12-27

Initial dashboard over Paperclip.

### Added
- Dashboard over Paperclip with cards, 3D swarm and live matrix views, showing assigned backlog issues and project-scoped logs and runs.
- Quick dispatch, command palette, attention inbox with browser alerts, run timeline, cost and token analytics, and a mobile layout.
- Control panel, 2D swarm mode, zero-config sandbox, and a public README with screenshots under the MIT license.
- Five themes, Telegram control panel buttons and the `/task` command.
- Playbooks: agent chains with progress tracking, ETA, budget stops and approval gates.

### Changed
- Restructured the project into npm workspaces and standardized UI components with Lucide and Radix.

### Security
- The Paperclip API key can be read from the file named by `PAPERCLIP_API_KEY_FILE`.

## [0.0.1] - 2026-12-22

First commit.

### Added
- Swarm dashboard over Paperclip with agent cards, a 3D swarm view and a live matrix view.

[Unreleased]: https://github.com/Loafer19/swarm-dashboard/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/Loafer19/swarm-dashboard/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Loafer19/swarm-dashboard/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Loafer19/swarm-dashboard/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Loafer19/swarm-dashboard/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Loafer19/swarm-dashboard/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Loafer19/swarm-dashboard/compare/v0.0.1...v0.1.0
[0.0.1]: https://github.com/Loafer19/swarm-dashboard/releases/tag/v0.0.1
