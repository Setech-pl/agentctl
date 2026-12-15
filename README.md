# agentctl

Local task dispatch for Claude Code, OpenAI Codex CLI, Kimi Code CLI, Z.ai GLM and Antigravity CLI (agy). A Markdown spec becomes a Git worktree, an interactive tmux agent and a reviewable report. Watch services the queue, delivery, notifications and consultations.

[Polski](README.pl.md) · **[English manual](docs/en/overview.md)** · [From zero](docs/en/tutorial.md) · [0.27.10 release notes](docs/release-notes/0.27.10.en.md) · [0.27.9](docs/release-notes/0.27.9.en.md) · [Changelog](CHANGELOG.md)

![Real board, synthetic tasks, no inference](docs/img/board-main.png)

## What it does (0.27.10)

- **Antigravity CLI / agy (0.27.10).** Optional provider `agy` running Gemini 4 Hydrogen (`--mode=accept-edits`, effort chosen by model ID, xhigh only with `effort_pin`); Gemini 4 Neon cells ship off (`providers_config.agy.models.neon`). Matrix UX: `class: architecture|migration|audit` = escalate, previews name the class whose cell you ordered. [0.27.10 release notes](docs/release-notes/0.27.10.en.md), [agy](docs/en/providers.md#google-antigravity-cli-agy).
- **Field fixes (0.27.9).** Queue holds clear by themselves when the cause is gone (`queue retry` clears a held task); perf reservations show their holder and state; a dead watch is the first line of status, events, board and doctor with the restart command; watch runs in a stable directory and GC never removes a running instance; Mac provider homes are never forwarded to remote hosts; `peek`/`send` reach remote windows; less WALL noise. [0.27.9 release notes](docs/release-notes/0.27.9.en.md).
- **Tasks and reports.** Dependencies and verdict gates, provider slots and plan holds, safe follow-ups, cohorts, WALL and CONSULT. [All features](docs/en/features.md), [every TUI view](docs/en/screenshots.md).
- **Remote hosts.** `host: pc` or `host: auto` runs the worktree, setup and agent on an SSH worker (PC/WSL); placement rules, branch fetch-back, owner availability windows, `agentctl hosts pause|resume`. [Hosts](docs/en/hosts.md).
- **State from session files and hooks.** Status and watch read Claude and Codex session files and hook events instead of capturing the screen on every poll; the screen is the fallback for questions and dialogs. `usage` answers from a watch snapshot.
- **Model matrix.** `class:` resolves through MODEL-MATRIX v1.9 and is enforced (`model_pin: true` opts out); `providers_config.<p>.banned_models` and `model_matrix` are configurable. [Providers](docs/en/providers.md), [configuration](docs/en/configuration.md).
- **Codex speed guard.** Standard only: every launch/resume pins `service_tier="default"` and disables fast/ultrafast; a Fast reading holds Codex starts on that host (`agentctl speed`, `--clear <host>`).
- **Agent gates.** `agentctl gate wait` is one blocking wait (at most 10 minutes) instead of polling.
- **Context budget.** `agentctl ctx audit [--repo R | --task T] [--json]` lists always-loaded files and must-read docs with KB and tokens; the `new`/`queue` preview shows the budget; per-task metrics appear in `status --detail` and `stats`.
- **Cohort preamble.** `cohorts.<name>.preamble` / `.report_template` and `wall.chats.<chat>.preamble` add standing prompt text.
- **Benign dialogs.** Watch answers known harmless CLI dialogs (Claude's auto-mode tip) and logs them.
- **MCP fast reads.** Reports are read from task files, status/limits serve a recent watch snapshot; `mcp.response_budget_s` (default 8, max 50). [MCP tools](docs/en/mcp-tools.md).
- **GC and disk.** `agentctl gc` previews first (`--apply` executes); automatic GC (`disk.auto_gc`) keeps unpushed, dirty and queued work; admission checks free space per volume. [Disk management](docs/en/configuration.md#disk-management).

| Start here | Reference |
|---|---|
| [Install and first task](docs/en/tutorial.md) | [Configuration/specs](docs/en/configuration.md) |
| [Providers/login](docs/en/providers.md) | [All MCP tools and Accepted](docs/en/mcp-tools.md) |
| [Token economics](docs/en/token-economics.md) | [Troubleshooting/doctor/watchdog](docs/en/troubleshooting.md) |
| [Project instruction insert](docs/en/agent-insert.md) | [Ordering agent guide](docs/en/agent-guide.md) |
| [AGENTS.md efficiency template](docs/en/agents-md-efficiency.md) | [CLI commands](docs/commands.md) · [Regression catalog](tests/regression/CATALOG.md) |

## Architecture

![C4 System Context](docs/diagrams/context.svg)

[Containers and sequence diagrams](docs/en/architecture.md) show Accepted, trust, reports/recovery, WALL and CONSULT.

## Install

Node ≥22.14.0, Git, tmux and separately installed, logged-in provider CLIs are required (Kimi's npm CLI needs Node ≥22.19.0). The [tutorial](docs/en/tutorial.md) covers installation and the first config.

~~~sh
git clone https://github.com/Setech-pl/agentctl.git
cd agentctl
npm ci
npm run build
./bin/agentctl-update --ref v0.27.10 --dry-run
agentctl doctor
~~~

`agentctl-update` accepts a tag, branch or SHA and fails early when the ref is missing on origin. `./bin/agentctl-dev-update v0.27.18` rebuilds a dev copy with its own home (`--status`, `--rollback`, `--no-restart`, `--skip-ci`). [Release safety, shadow canary and upgrade rollback](docs/en/release-safety.md) · [0.27.18 release notes](docs/release-notes/0.27.18.en.md) · [upgrading from 0.27.8 and older](docs/release-notes/0.27.8.md#upgrade-notes-configuration).

## Boundaries

Agentctl runs with your permissions; worktrees are not an OS sandbox. Folder trust is never accepted automatically. Local MCP uses desktop stdio; web and phone cannot connect directly. The owner reviews evidence and decides integration and publication; report actions are proposals. [Boundaries](docs/en/overview.md#boundaries).

[Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE). Use the repository gate and task-owned cache.
