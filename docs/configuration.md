# Configuration reference

agentctl reads three layers. The later one wins:

1. **Global config**: `~/.agentctl/config.yaml` (the directory is `$AGENTCTL_HOME` when that is set). Without the file everything has its default.
2. **Project config**: `.agentctl.yaml` in the first repository of a spec.
3. **Spec**: the YAML header of the spec file (see [Spec keys](#spec-keys)).

**Changes take effect without a restart.** A running `agentctl watch` and the MCP server read the global config again when the file changes (every key: `limits`, `mcp.allow`, `usage.*`, `notify.*`, `watch.*`, …). A file that does not load is not applied: the previous settings stay in force, the watch log warns once, and `agentctl doctor` and the MCP `status` say so ([details](details.md#live-limits-and-the-config-reload)). `agentctl limits set` edits the `limits` keys for you and keeps comments and the order of the keys.

Unknown keys are errors everywhere, so a typo is reported instead of ignored. All problems of a file are listed at once.

Merging: `env` merges key by key; `links` merge, and for the same `from` the later layer wins; `setup` is taken whole from the first layer that sets it (`setup: []` switches it off); `report`, `worktree_root` and `defaults` are overridden by a later layer. Paths accept `~`.
Placeholders `{task}` (lowercase ID), `{TASK}` (uppercase ID) and `{cache}` work in `worktree`, `worktree_root`, `links`, `env` values, `setup` commands and `report`; other braces (globs) are left alone.

Column "Layers": **g** global config, **p** project config, **s** spec.

Per-chat ceilings and floor-first admission are configured in `quotas:`. See the [English reference](en/configuration.md#chat-quotas) or the [Polish reference](pl/configuration.md#kwoty-czatów).

## Keys of every layer

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `worktree_root` | path | none | g p | Directory for new worktrees: `<worktree_root>/<repo-name>-<task>`. Without it every `repos[]` entry needs its own `worktree`. |
| `worktrees` | mapping | none | g p | Set a worktree root and, optionally, its mount point. |
| `worktrees.root` | path | none | g p | Mapping form of `worktree_root`. Use one form per config file. |
| `worktrees.mount` | path | inferred for `/Volumes/<name>` or `/mnt/<name>` | g p | Mount point containing the root. Set it for other external mount locations. A missing mount blocks starts until you remount it and run `agentctl unblock TASK`. |
| `links` | list | `[]` | g p s | Symlinks created in the first worktree. |
| `links[].from` | path | required | g p s | Where the link goes, relative to the first worktree. A glob links every match. |
| `links[].to` | path | required | g p s | What it points at. Must exist. `from` and `to` ending in `/*` make one link per entry of the directory. |
| `env` | mapping | `{}` | g p s | Environment variables of the tmux window (strings, numbers or booleans). |
| `report` | path or list | `{cache}/{task}/{TASK}.md` | g p s | Where the agent writes its report. Used by `status`, `pull` and the notifications. A list: the first entry is the canonical path, the others are places to look (paths and globs `*`, `?`, `**`; absolute, `~/` or relative to the worktree; `{task}` and `{TASK}` work), e.g. `[~/Projects/cache/{task}/{TASK}.md, docs/reports/*{task}*.md, docs/reports/*{TASK}*.md]`. Fresh alternatives bearing the task ID become candidate flags (see [Report detection](details.md#report-detection)); copying requires explicit `report --from` / `report_from`. |
| `setup` | list of strings | `[]` | g p s | Shell commands run after `git worktree add` and before the links; a failing command stops `new`. Every repository runs its own setup in its own worktree: `repos[].setup` in the spec, else the `setup` of that repository's `.agentctl.yaml`. The top-level spec `setup` and the global one belong to the first repository only (compatible with single-repo specs). The preview lists them per repository (`backend 1/1, client 1/1`). MCP specs can name a clone source. Shell commands come from project or global config. |
| `setup.commands` | list of strings | inherited | g p s | Mapping form of the setup list. Set `[]` to disable commands, including an implicit `npm ci`. For specs, submit commands through the CLI. |
| `setup.node_modules` | `clone` or `off` | `off` | g p | Reuse compatible npm installs from `<AGENTCTL_HOME>/nm-store` on the same filesystem. |
| `close` | mapping | `{}` | g p | Optional cleanup after a task closes. |
| `close.cleanup` | list of relative paths or globs | `[]` | g p | Remove matching Git-ignored worktree paths using `gc.delete_mode`. The project list overrides the global list. |
| `defaults` | mapping | `{}` | g p | Values for a spec that leaves them out: `agent`, `model`, `effort`. |
| `defaults.agent` | active `claude`, `codex` or `kimi` | none | g p | Agent when the spec has no `agent`. |
| `defaults.model` | string | `default` | g p | Model when the spec has none. `default` passes no model flag. |
| `defaults.effort` | `low` `medium` `high` `xhigh` `max` | `high` | g p | Effort when the spec has none. |
| `defaults.remote_control` | boolean | `false` | g p | `true`: Claude tasks start with Remote Control (see the spec key `remote_control`) unless the spec says `remote_control: false`. A Codex task is not affected. |

## Keys of the global config only

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `providers` | global | `[claude, codex]` | Active providers in order; both claude and codex are required, without duplicates. |
| `providers_config` | mapping | `{}` | g | Per-provider launch overrides: `providers_config.glm.command` and `providers_config.glm.env` (see [GLM](#glm-zai-glm-coding-plan)). |
| `providers_config.<p>.enforce_matrix` | boolean | `true` for codex, `false` for the others | g | Rewrite a spec whose model/effort is outside the [model matrix](#model-matrix-enforcement) cell of its class to that cell (unless the spec says `model_pin: true`). |
| `providers_config.<p>.banned_models` | list of globs | codex `[gpt-6-astra, gpt-6.1-astra, gpt-6.2-astra]`, others `[]` (0.27.18) | g | Model IDs that never run; a banned model is replaced by the matrix cell of its class even with `model_pin: true` (see [Banned models](#banned-models)). |
| `providers_config.<p>.allowed_speeds` | list | `[standard]` for codex, unguarded for the others | g | Speeds a task may run at (`standard`, `fast`, `ultrafast`, `flex`). Codex starts with the Standard overrides unless the list allows fast/ultrafast; another reading makes the task needs-attention and holds Codex starts on its host (see [Speed guard](#speed-guard-codex)). |
| `providers_config.<p>.prompt_preamble` | string | codex: the Standard-speed gate; none for the others | g | The paragraph agentctl puts before every task prompt of the provider (new, queue, auto-review, resume with the original prompt), above the `Model: …` header. Codex default: ``Run on the default Codex service tier only. If the Codex footer shows another tier, stop and report `Werdykt: BLOCKED – speed <tier>`.``; `""` switches it off; at most 2000 characters. |
| `providers_config.codex.hooks` | boolean | `false` | g | Also wire Codex hooks (SessionStart, UserPromptSubmit, PermissionRequest, Stop) as per-task `-c hooks.*` with one stable command (`agentctl event --from-env --agent codex`; the task travels in `AGENTCTL_TASK`). Codex runs them only after you trust that command once in Codex (`/hooks`); agentctl never bypasses hook trust. `agentctl doctor` shows the `trustStatus`. `notify` stays on either way. |
| `model_matrix` | mapping | MODEL-MATRIX v1.9 | g | Cells over the built-in dispatch matrix: `{<class>: {<provider>: {model, effort}}}` (see [Model matrix enforcement](#model-matrix-enforcement)). |
| `providers_config.glm.command` | string | `claude-glm` | g | The executable that starts GLM tasks (one name or path, no arguments). |
| `providers_config.glm.env` | mapping | `{CLAUDE_CODE_AUTO_MODE_SERVER: "0"}` | g | Environment of every GLM task, added to the built-in default; a key you set wins over the default. The Z.ai endpoint and token (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`) are refused: they come only from the wrapper. |
| `start_failure` | mapping | `{keep_window: true}` | g | What a start that did not reach the agent's input leaves behind. |
| `start_failure.keep_window` | boolean | `true` | g | `true`: the window of a failed start (the agent never showed its input) stays open for diagnosis, and its last screen is saved in `<state_dir>/<task>/start-failure-screen.txt` either way. `queue_retry` closes the leftover window first. `false`: the window is closed at once (the capture stays), so it cannot hold a provider slot. A window that waits for you (folder trust, first-run onboarding) is never closed. |
| `launch` | mapping | `{grace_s: 120}` | g | Automatic recovery of an exited agent window. |
| `launch.grace_s` | nonnegative seconds | `120` | g | Watch retries one exited process in its existing worktree when the original prompt was unconfirmed or the process exited within this window. It records the exit code, up to 20 captured lines and their log path. |
| `cache` | path | `~/Projects/cache` | g | Directory with one folder per task, `<cache>/<task>/`: the only place the agents write to (reports). |
| `state_dir` | path | `<config dir>/tasks` | g | agentctl's own state per task (`TASK.md`, `setup.log`, `event.json`, `notified.json`), out of the agents' reach. Closed tasks are archived next to it, in `archive/`. |
| `tmux` | mapping | socket unset | g | Optional dedicated tmux server. |
| `tmux.socket` | string | unset | g | Server name passed to `tmux -L` for every invocation; letters, digits, `_` and `-`. Default: existing server selection. Doctor checks server/session AGENTCTL_HOME. |
| `session` | string | `agentctl` | g | Name of the tmux session. Letters, digits, `_` and `-`. |
| `ui` | mapping | `{}` | g | Instance labels for the board, tmux status-left and board/watch terminal titles. |
| `ui.instance_name` | string | automatic | g | Override `agentctl` (prod) or `agentctl-dev` (doctor/version dev detection). 1–64 letters/digits/spaces/dots/underscores/hyphens. Applied at board/watch/status-bar startup; restart those views after changing it. |
| `quotas` | mapping | absent | g | Per-chat ceilings, floors, and sharing policy. See [Chat quotas](en/configuration.md#chat-quotas). |
| `limits` | mapping | none | g | Most simultaneous windows per provider. |
| `limits.claude` | positive integer, `0` or `off` | unlimited | g | Cap for Claude windows (agentctl windows + reserved places + external sessions when counted). `agentctl limits set claude=3` changes it. `0` means no limit (kept for compatibility); `off` disables the provider: no Claude window starts. |
| `limits.codex` | positive integer, `0` or `off` | unlimited | g | Cap for Codex windows. `0` = no limit, `off` = disabled. |
| `limits.heavy` | positive integer | `1` | g | Maximum queued heavy tasks running or starting across providers; previews explain waits. |
| `limits.count_report_ready` | boolean | `false` | g | Idle windows with a complete report do not occupy provider slots by default. Capacity/limits separate working windows and reports awaiting collection. A follow-up counts again; send warns and refuses to resume it when the provider is full. |
| `limits.report_ready_grace_m` | number (minutes) or `off` | `30` | g | An alive window whose report is complete stops counting against provider and host limits when its report is pulled (at once) or this many minutes after the report was written, whatever its screen shows; an idle report-ready window is released at once as before. The window, worktree and report stay. Status, board and limits show it as "report-ready (not counted)"; limits shows when a counted report is released. `off` keeps the 0.27.17 rule (only an idle report-ready window is released); `count_report_ready: true` counts every window until close. |
| `limits.count_external` | boolean | `false` | g | Terminal sessions of active providers (`claude`, `codex`, `kimi` when enabled) outside the windows of agentctl (found with `ps`, not MCP servers, headless runs or agentctl itself) count against the limit and show as "external" in `agentctl limits`. Places for agents you start by hand can also be held with `agentctl limits reserve`. |
| `agents` | mapping | see below | g | Settings per provider: `agents.claude`, `agents.codex`, `agents.kimi` (when enabled). |
| `equivalents` | list | `[]` | g | Extra equivalents for active providers, e.g. `{claude: "opus/medium", codex: "gpt-6-astra/low", kimi: "kimi-for-coding/high"}`, consulted before the built-in table. Each provider column is `model/effort`. |
| `mirror_dir` | path | none (off) | g | `status` and `pull` copy reports and `status.json` there. |
| `watch` | mapping | see below | g | `agentctl watch` and the window icons. |
| `notify` | mapping | see below | g | Notifications and the events of the agents. |
| `board` | mapping | see below | g | The board and the navigation in the tmux session. |
| `mcp` | mapping | see below | g | The local MCP server. |
| `wall` | mapping | see below | g | WALL: the message board of your chats and agents (channels, chats, subscriptions, ref roots). |
| `queue` | mapping | see below | g | The task queue (`agentctl queue`). |
| `collisions` | mapping | see below | g | Warnings about two active tasks changing the same files. |
| `cancel` | mapping | see below | g | `agentctl cancel`: how a task at work is stopped. |
| `away` | mapping | see below | g | When the phone gets notifications: `away.auto_idle`. See also `notify.ntfy`. |
| `manager` | mapping | see below | g | The dispatcher session you talk to from the Claude app on the phone (`agentctl manager`). |
| `usage` | mapping | see below | g | Token usage and plan limits: thresholds, queue hold, tmux status line, where the agents keep their logs. |
| `hosts` | mapping | `{}` | g | Remote task hosts over SSH (0.23): worktree, setup, agent operations and report mirrors. No secrets are stored here. See [Hosts](en/hosts.md). |
| `perf` | mapping | `{wait_max: 30m, max_artifact_mb: 2048}` | g | Exclusive perf wait and artifact transfer limits. |
| `placement` | mapping | `{default: local, prefer: [local], failover_after: 10m}` | g | Host placement strategy. Chat and cohort overrides select auto or local. |
| `hosts.<name>` | mapping | required per host | g | `<name>`: lowercase letters, digits, `_`, `-` (at most 32). Keys: `ssh` (`user@host`, required — a name or an IP, handed to ssh verbatim every call, never cached resolved), `port` (integer 1–65535, default 22), `identity_file` (local private-key path, optional), `work_dir` (remote directory for task work; disk health reports on it), `repos` (repository name → remote clone path; separate clones synced via GitHub, agentctl fetches and never pushes), `providers` (provider CLIs installed on the host: `claude`, `codex`, `kimi`, `glm`; at least one, no duplicates), `limits` (optional per-provider positive integer, an additional cap alongside the account limit), `env` (optional remote environment for host commands). Fixed security posture: one ControlMaster connection per host (socket in `~/.agentctl/ssh/`), `BatchMode` (never prompts), `StrictHostKeyChecking=yes` (a changed key fails as `host-key-changed`, never auto-accepted; a first-time key fails as `host-key-unknown` until you run the exact command `agentctl doctor` prints). |
| `hosts.<name>.ssh` | `user@host` | required | g | The SSH target. Passed to ssh verbatim on every call: no IP is cached, so a changed address only needs this value updated once. |
| `hosts.<name>.port` | integer | `22` | g | SSH port (the owner's WSL box: a Windows portproxy listens on 2222). |
| `hosts.<name>.identity_file` | path | unset | g | Private key on this machine; unset: ssh defaults (agent, default key files). |
| `hosts.<name>.work_dir` | path | required | g | Remote working directory; `agentctl hosts` reports free disk on its file system. |
| `hosts.<name>.repos` | mapping | required | g | Repository name (as specs name it) → clone path on the host, e.g. `{app: ~/src/app}`. Health shows each clone's HEAD and origin. |
| `hosts.<name>.providers` | list | required | g | Provider CLIs present on the host. Health shows each CLI's presence, `--version` and a best-effort logged-in state (credentials file: `in`/`out`; `unknown` when no check is known for that CLI). |
| `hosts.<name>.limits` | mapping | unset | g | Cap of simultaneous remote tasks per provider (in addition to the account limit). |
| `hosts.<name>.env` | mapping | `{}` | g | Extra environment for remote commands (in addition to the account limit). |

### `watch`

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `watch.interval` | seconds | `15` | g | Time between two polls of the watcher. |
| `watch.idle_confirm_ticks` | positive integer | `2` | g | Consecutive idle reads required after visible work before waiting. Working resets the counter. Stop may end an idle turn immediately; running tools/spinners always win over Stop. |
| `watch.waiting_after` | seconds | `120` | g | How long an idle task may wait before it is worth a notification. |
| `watch.window_icons` | `true`, `false` or mapping | `true` | g | State icon in front of tmux window names. A mapping replaces single icons by state name (`{working: "▶", needs-input: "❓"}`); `false` leaves the names alone. |
| `watch.status_line` | boolean | `true` | g | `watch --tmux` shows the task counts in the status bar of the agentctl session. |
| `watch.native_state` | boolean | `true` | g | Settle working and idle task windows from the agents' own files (Claude session registry + transcript, Codex rollout) and reuse their last screen instead of `tmux capture-pane` on every collection; the screen is read again when the files change or disagree, a hook event arrives, a Codex turn stays silent 30 s, or the capture is a minute old (see [details](details.md#native-signals-0275)). `false`: capture every live window, as before 0.27.5. |
| `watch.stale_alarm_s` | number | `300` | g | Dead-watch alarm (0.27.9): when the watch snapshot of this instance is older than this many seconds, `status`, `events_since`, the board and `doctor` show one top line `⚠ WATCH NIE DZIAŁA (<instance>) … – uruchom: cd ~ && agentctl watch --tmux --restart` (a non-default instance adds `AGENTCTL_HOME=<dir>`), and one desktop + ntfy notification (`watch-dead`) is sent per incident; a watch that publishes again ends the incident. Since 0.27.13 (WATCHHEALTH0305) the age is the time since the last publication (complete or degraded) with the time the machine slept left out, and the watchdog restarts only a watch that stopped publishing or whose heartbeat stopped on the monotonic clock; a watch with old data but a live heartbeat is shown as degraded, never restarted. |
| `watch.degraded_alarm_min` | number | `10` | g | Degraded-watch alarm (WATCHOVERLOAD0328): a watch that is alive but overloaded (repeated stage timeouts or memory pressure) or publishes only degraded snapshots this many minutes tells the owner once per incident — desktop notice, `watch-degraded` in `events_since` and a WALL post; its end, after 10 minutes without degradation (a relapse before that continues the same incident), is journaled as `watch-recovered` and posted to the WALL with the incident's duration. The WALL gets at most one degraded notice per 3 hours; the end of a notice that was not posted is not posted either (WALLNOISE0334). Data older than `watch.stale_alarm_s` raises it at once. While overloaded the watch runs `usage`, `disk alerts`, `remote host samples`, `host sampling`, `window decorations`, `collisions` and integration GC proposals less often (backing off while they time out), starts no new local task, and still republishes a degraded snapshot (`degraded: overload`, `overload: {since, reason, shed}`) at least every `max(3 × interval, 10 s)`. |
| `watch.archive_after_h` | number | `24` | g | Automatic archiving (RETAIN0291): once an hour watch moves the state of tasks closed or cancelled more than this many hours ago to the archive folder next to the state folder, which watch never scans, so every tick reads only live work. Reports, worktrees and history stay; `agentctl archive` does the same by hand. `0` turns automatic archiving off. |

Default icons: `working` ⚙, `background` ⏳, `waiting` ⏸, `needs-input` ?, `needs-trust` 🔒, `limited` ⛔, `report-ready` ✓, `superseded` ↪, `orphan` and `dead` ✗, `closed` ⊘.

### `notify`

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `notify.backend` | `auto`, `terminal-notifier`, `osascript` | `auto` | g | Channel of desktop notifications. `auto` tries terminal-notifier (a click goes to the window) and falls back to osascript when it fails. |
| `notify.events` | boolean | `true` | g | The agents report questions, end of turn and limits to `agentctl event` (Claude hooks, Codex `notify`). `false`: screen reading only. |
| `notify.turn_end` | boolean | `true` | g | A notification when a turn ends and the agent waits. `false`: only questions, reports and limits. |
| `notify.terminal_app` | bundle ID | detected | g | The terminal app a click on a notification brings to the front, for example `com.apple.Terminal`. |
| `notify.verdict_pattern` | regex | none | g | Picks the report line quoted in the "report ready" notification; its first group, else the whole line. Without it: the `verdict` of the report's `agentctl-outputs` block, else a verdict line in the report header (`Werdykt: PASS`, `Verdict - FAIL`, or `# Werdykt` with the value on the next line); never an arbitrary line of text. |
| `notify.ntfy` | mapping | none | g | Notifications to a phone through [ntfy](https://ntfy.sh); the keys below. Without `topic` nothing is sent. `agentctl ntfy-setup` writes it for you. |
| `notify.ntfy.server` | URL | `https://ntfy.sh` | g | The ntfy server; your own for a private one. |
| `notify.ntfy.topic` | text | none | g | The topic the phone subscribes to (letters, digits, `_`, `-`). On the public server its name is the only protection: keep it long and random. |
| `notify.ntfy.token` | text | none | g | Bearer token for a private server or an ntfy account. |
| `notify.ntfy.events` | list | all ten | g | `needs-input`, `needs-trust`, `limited`, `blocked`, `report-ready`, `cohort-done`, `queue-failed`, `orphan`, `dead`, `usage-critical`, `watch-dead` (the dead-watch alarm, 0.27.9). |
| `notify.ntfy.priority` | mapping | `needs-input`, `limited`, `usage-critical`, `watch-dead`: `high`; the rest `default` | g | ntfy priority per event: `min`, `low`, `default`, `high`, `urgent`. |
| `notify.ntfy.include_question` | boolean | `false` | g | Opt in to sending question text to the phone (clipped to 120 characters). By default only the opening instructions and session hints are sent; local notifications, board, peek and status/MCP retain the question. Reloads live, including queued retries. |
| `notify.ntfy.include_verdict` | boolean | `true` | g | The first line of the verdict goes into "report ready". Never more of the report; no paths or file names. |
| `notify.ntfy.click_url` | URL | none | g | Opened by a tap on the notification, for example the address of the chat. |
| `notify.ntfy.always` | boolean | `false` | g | Send always, not only while `agentctl away` is on. |

### `away`

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `away.auto_idle` | minutes | none | g | The Mac counts as away after this many minutes without keyboard or mouse (macOS, `HIDIdleTime`), and back at the first touch. Off by default; `agentctl away on|off` always works. |

### `manager`

The session started by `agentctl manager`: Claude Code with [Remote Control](https://code.claude.com/docs/en/remote-control), the agentctl MCP server and a role that makes it a dispatcher. See [Remote control from your phone](en/features.md#watch-board-and-notifications) and [the details](details.md#remote-control-and-the-manager).

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `manager.project` | path | none | g | The directory the session runs in (it should be a folder you have trusted in Claude Code, e.g. `~/src/sample-app`). Without it the manager runs in the directory where `agentctl manager` is typed. `--project` overrides it. |
| `manager.name` | string | `agentctl manager` | g | The name of the session in the Claude app (`claude --remote-control <name>`). One line, at most 80 characters. |
| `manager.model` | string | `sonnet` | g | `--model` of the session; `default` passes none. |
| `manager.effort` | `low` `medium` `high` `xhigh` `max` | `medium` | g | `--effort` of the session. |
| `manager.guide` | path | none | g | A local copy of the rules for writing specs (`claude/AGENTCTL-SPEC-GUIDE`): its text is appended to the role of the manager. Optional; a missing file is a warning, not an error. |
| `manager.autostart` | boolean | `false` | g | `agentctl up` starts the manager too. |

### `board`

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `board.auto_hide_pulled_dead` | boolean | `true` | g | Pulled tasks without a window hide automatically except report-ready, which remains visible until closed. |
| `board.pulled_collapse_after` | number | `0` | g | Minutes since pull before cohort collapse; 0 is immediate. |
| `board.pulled_auto_close_after` | number/false | `false` | g | Owner opt-in: watch closes pulled report-ready tasks N hours since pull, with an event, keeping worktrees. |
| `board.mouse` | boolean | `true` | g | `mouse on` in the agentctl tmux session (this session only). |
| `board.return_key` | tmux key name or `false` | `F12` | g | Key (no prefix) that goes back to the board from any window of the session. `false`: none. |
| `board.model_versions` | alias → quoted version mapping | `{}` | g | Fallback versions for aliases after observed session model; never guessed. |
| `board.list_width` | integer >=64 or percentage string | automatic | g | List width with preview; 92+ at 140+ terminal columns by default, at least 32 columns left for preview. |
| `board.cohorts_recent` | integer >= 1 | `10` | g | How many of the most recently active cohorts the board's `k` choice lists (cohorts with active or queued work always show). Older quiet cohorts fold into `starsze… (n)`; ↑↓ PgUp/PgDn scroll the choice. `agentctl cohort archive` removes finished cohorts from it altogether. |
| `board.window_title` | boolean | `true` | g | The board names its terminal window `<instance> <version> · board` (OSC 2 with xterm title-stack restoration) and temporarily sets this session’s `set-titles` / `set-titles-string` (`<instance> <version> · #W`). Previous title settings are restored on exit. `false` disables board title changes; the instance label in status-left remains. |
| `board.selection` | mapping | `{}` | g | `bg` and `fg` accept quoted `"#RRGGBB"` or an integer 0–255. `bold` defaults to `true` and `style` accepts `bar` (default) or `reverse`. |
| `board.selected_color` | legacy Ink color name | none | g | Accepted for compatibility. Use `board.selection` to set the selection colors. |

### `mcp`

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `mcp.allow` | list | `[]` | g | Write tools the chat may call: any of `send`, `new`, `interrupt`, `close`, `move`, `queue`, `queue_rm`, `cancel`, `mark`, `set_limits`, `reserve`, `resume` (full list below); `wall` allows the three WALL writes (`wall_post`, `wall_reply`, `wall_set_status`). Read again on every call. |
| `mcp.gc_scope` | enum | `all` | g | `owner` reserves GC writes for the owner CLI. `own-cohort` limits each chat to the cohorts it exclusively owns. |
| `mcp.allow_rm_worktree` | boolean | `false` | g | `close` and `cancel` from the chat may also remove the git worktree (never forced). |

### `wall`

The WALL (0.21.0, WALL-1) is a message board your chats (claude.ai Projects, Claude Code) and agents share through the agentctl MCP server; see the README section "WALL". Messages retain their complete event history in `~/.agentctl/wall/<channel>.jsonl` and monthly files under `wall/archive/` (`index.json` is a rebuildable cache). Lists default to 7 days; explicit `since`, `archive: true` and ID reads reach older history. Board W uses A for archives. See [lifecycle details](en/configuration.md#wall-lifecycle-0227) ([Polski](pl/configuration.md#cykl-życia-wall-0227)). Given `wall.channels` or `wall.chats` replaces the built-in list (the `agentctl` channel is always added).

```yaml
wall:
  channels:
    agentctl: {authors: ["*"], description: "agentctl itself"}      # every chat reads and posts; an unknown chat only reads
    nc: {authors: [owner, chat:nc, "task:*"], description: Neon City}
    hems: {authors: [owner, chat:hems, "task:*"]}
    shared:sim: {authors: ["*"]}
  chats:                          # the built-in default: these three chats with these channels
    nc: {channels: [nc, agentctl, "shared:*"], clients: [claude-code-nc]}   # Neon City → as: "chat:nc"
    hems: {channels: [hems, agentctl, "shared:*"]}                          # HEMS → as: "chat:hems"
    agentctl: {channels: [agentctl, "shared:*"]}                            # agentctl development → as: "chat:agentctl"
  subscriptions:
    hems: [hems, agentctl]        # events_since of chat:hems; default: own channel + agentctl + shared:*
  ref_roots: [~/Projects/cache]
```

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `wall.channels` | mapping | `agentctl`, `nc`, `hems`, `shared:sim`, `shared:weather`, `shared:maps` | g | The channels. A name is lower-case words with an optional `group:` prefix. |
| `wall.channels.<name>.authors` | list | `[owner]` (built-in: `agentctl` and `shared:*` `["*"]`; `nc`/`hems` owner, their chat, `task:*`) | g | Who may post: `owner`, `chat:<name>`, `chat:*`, `task:<ID>`, `task:*`, `*` (every known identity). |
| `wall.channels.<name>.description` | text | none | g | Shown by `wall channels`, `wall_read` and the board. |
| `wall.chats` | mapping | `nc` (`nc`, `agentctl`, `shared:*`), `hems` (`hems`, `agentctl`, `shared:*`), `agentctl` (`agentctl`, `shared:*`) | g | The chats that may name themselves with `as: "chat:<name>"`. Any other name is unknown: it reads only `agentctl` and posts nothing. |
| `wall.chats.<name>.channels` | list | `[agentctl]` | g | Channels (patterns like `shared:*`) the chat reads and may post in (posting also needs the chat among the channel's authors). `agentctl` is always readable. |
| `wall.chats.<name>.clients` | list | `[]` | g | MCP client names (the client's initialize name) that are this chat without an explicit `as`. |
| `wall.chats.<name>.preamble` | string | none | g | Paragraph above the `Model: …` header of every task this chat orders (owner `chat:<name>`), after the provider preamble; at most 4000 characters. |
| `wall.subscriptions` | mapping | own channel + `agentctl` + `shared:*` | g | Per chat (or MCP client) name: the channels whose `WALL` events `events_since` returns. Limited to what the chat reads. The owner (CLI, board) sees everything. |
| `wall.ref_roots` | list | `[~/Projects/cache]` | g | A path in `refs` must be under one of these; nothing is read from it (refs only, no attachments). |
| `wall.archive_after_days` | positive number | `14` | g | Watch archives closed messages after this many days since their latest status; full posts/status history and IDs remain readable. |
| `wall.remind_after_hours` | positive number | `24` | g | One reminder to the author/addressee after this many hours without reply/status activity. |
| `wall.stale_after_days` | positive number | `7` | g | Inactive open questions become `stale` with a note; owner-only decision requests/contracts are never auto-staled. |

### `queue`

Queued tasks live in `<config dir>/queue/` (one JSON file each, with the spec text) and are started by `agentctl watch`. See [the queue](details.md#the-queue).

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `queue.enabled` | boolean | `true` | g | `false`: `watch` never starts a queued task (entries can still be added and listed). |
| `queue.parallel_starts` | positive integer | `2` | g | Most queued tasks that `watch` is in the middle of starting (worktree, setup, waiting for the agent or for the folder-trust dialog) at the same time. |
| `queue.hold_on_load` | boolean | `false` | g | When true, the queue holds above the explicit load threshold and reports the reason. |

### `cancel`

`agentctl cancel` stops a task that works: the agent's interrupt key, a short wait, then the window is closed. See [cancelling tasks](details.md#cancelling-tasks).

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `cancel.grace` | seconds (0 or more) | `5` | g | Time between the interrupt key and the closing of the window of a task that is cancelled while it works. `0`: the window is closed at once. |

### `collisions`

`agentctl watch` checks every `collisions.interval` seconds which files each active task changed (commits over its base plus uncommitted files) and compares the tasks of one source repository. See [collisions](details.md#collisions).

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `collisions.enabled` | boolean | `true` | g | `false`: no `COLLIDE` column, no marker on the board, no notification. `agentctl overlap` still works. |
| `collisions.interval` | positive number | `300` | g | Seconds between two checks by `watch`. |
| `collisions.notify` | boolean | `true` | g | One notification for each new pair of colliding tasks. |
| `collisions.ignore` | list of globs | `[]` | g | Paths that never count as shared, e.g. `["**/package-lock.json", "dist/**"]`. |

### `usage`

`agentctl usage`, the board and the tmux status line show the tokens of the tasks and the plan limits of active providers (Claude, Codex and Kimi when enabled) ([how it works](details.md#usage-and-limits)). A percentage here is `80` (all active providers) or `{claude: 80, codex: 70, kimi: 80}` (per provider).

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `usage.warn` | percentage or mapping | `80` | g | From this percentage of a plan window `watch` sends one notification per window and reset. |
| `usage.critical` | percentage or mapping | `95` | g | The same, louder; not below `warn`. |
| `usage.queue_hold` | percentage, mapping or `false` | `false` | g | The queue does not start a task of a provider whose plan is above this percentage (in any window); `queue list` says so. `false`: the plan never holds the queue. Set live with MCP `set_limits` `queue_hold` or `agentctl limits set queue_hold=90 | off | queue_hold.<provider>=N`; a running watch applies it from its next tick. |
| `usage.status_line` | boolean | `true` | g | The plan percentages (`C 62% · X 18%`) in the tmux status line of the agentctl session. |
| `usage.claude_tap` | boolean | `true` | g | `new` sets the `statusLine` of a Claude window to `agentctl usage-tap`, which records the plan limits that Claude gives only to a statusLine and passes your own statusLine on. `false`: Claude's limits are n/d. |
| `usage.claude_dir` | path | `$CLAUDE_CONFIG_DIR`, else `~/.claude` | g | Where Claude Code keeps `projects/` (the transcripts). |
| `usage.codex_dir` | path | `$CODEX_HOME`, else `~/.codex` | g | Where Codex keeps `sessions/`. |
| `usage.glm_dir` | path | `$CLAUDE_CONFIG_DIR`, else `~/.claude` | g | Where GLM (claude-glm) keeps `projects/` (the transcripts); the Claude Code layout, read separately from Claude's. |

## Keys per agent

`agents.claude.*` and `agents.codex.*` take the same keys. Patterns are regular expressions, case-insensitive, matched per line of the tmux screen. Flags and `effort_args` that switch on an auto-accept mode (`--dangerously-skip-permissions`, `--yolo`, `--full-auto`, `--permission-mode bypassPermissions`, `-a never` and similar) make the config invalid.

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `agents.<agent>.flags` | list of strings | `[]` | g | Extra flags appended to the agent command line. |
| `agents.<agent>.effort_args` | list of strings | claude `['--effort', '{effort}']`, codex `['-c', 'model_reasoning_effort={effort}']` | g | Flags that carry the effort; `{effort}` is replaced. `[]` passes nothing. |
| `agents.<agent>.ready_pattern` | regex | see below | g | The agent shows its input box. |
| `agents.<agent>.ready_timeout` | seconds | `60` | g | How long `new` waits for `ready_pattern` (base value; `providers_config.<p>.ready_timeout_s` overrides it, and both scale with load1/cores up to 180 s). |
| `agents.<agent>.trust_pattern` | regex | see below | g | The agent shows its folder-trust dialog. agentctl never answers it. |
| `agents.<agent>.dialog_pattern` | regex | claude and glm: the first-run onboarding screens (see below), codex `'Update available\|Skip until next version'` | g | Another startup dialog a human must answer (the Codex "Update available" modal, Claude Code's first-run onboarding: theme picker, "Security notes … Press Enter to continue", login choice): `new` stops at it at once as needs-input (with a clear line and a notification, the window stays) instead of failing after `ready_timeout`; once you have answered it, watch carries on with folder trust, the input and the prompt. agentctl never answers it. Codex task windows also start with `-c check_for_update_on_startup=false`, so a current Codex does not show the modal at all. |
| `agents.<agent>.trust_timeout` | seconds | `600` | g | How long `new` waits for you to answer the trust dialog. |
| `agents.<agent>.working_pattern` | regex | see below | g | A turn is running, including Claude 2.1.x spinner progress. The spinner frame `✳` is not in the pattern: it counts only as a spinner line (word, `…`, a bracket that starts with the elapsed time) right above the input box, never in the transcript, whatever the pattern says. |
| `agents.<agent>.delivery_pattern` | regex | see below | g | New adapter assistant output acknowledges a submitted prompt; input drafts never count. |
| `preview` | mapping | `{ttl_s: 600}` | g | MCP preview token lifetime and argument identity. |
| `preview.ttl_s` | positive seconds | `600` | g | Lifetime measured from preview creation; responses include TTL and expiry. A GC plan from `gc_preview` and its `gc` token live at least 3600 s (GCPLAN0342); the scope is checked again at apply. Canonical YAML key order/formatting and trailing prompt whitespace are ignored. Read tools and unrelated starts do not invalidate previews. Destructive target changes still require a fresh preview; refusals identify TTL, changed fields, session or invalidation. |
| `delivery_confirm_s` | seconds | `60` | g | Watch deadline for uncertain prompt delivery; positive number. Start/send succeeds with a warning while checking; no evidence by the deadline produces needs-attention. |
| `agents.<agent>.interrupt_key` | tmux key name | `Escape` | g | Key sent by `agentctl interrupt`. |
| `agents.<agent>.footer_patterns` | list of regexes | see below | g | Lines of TUI chrome that `status` and `peek` skip. |
| `agents.<agent>.question_pattern` | regex | see below | g | The agent asks you something and waits (state `needs-input`). |
| `agents.<agent>.async_question_pattern` | regex | see below | g | An asynchronous question the agent is not waiting on while it works (Codex's collapsed "? N question · … to answer"); `needs-input` only once the agent is no longer working. |
| `agents.<agent>.limit_patterns` | list of regexes | see below | g | The usage limit is used up (state `limited`). A message has to open its line, so a diff or a quoted sentence is not taken for one. |
| `agents.<agent>.background_patterns` | list of regexes | see below | g | The agent waits for its own shells or monitors (state `background`). |

The built-in values, as the code has them (a test compares this block with `src/core/config.ts`). The Codex limit and background patterns come from strings in the binary, not from a real screen; see [Limitations](en/overview.md#boundaries).

```yaml
claude:
  effort_args: ['--effort', '{effort}']
  ready_pattern: '^\s*❯\s(?!\d+\.|[✔✓])'
  trust_pattern: 'Quick safety check|Yes, I trust this folder'
  dialog_pattern: 'Let.s get started|Choose the text style|Syntax theme:|Security notes:|Press (?:Enter|any key) to continue|Select login method|Paste code here if prompted'
  working_pattern: 'esc to interrupt|^\s*(?:⏺\s+)?Running(?:\s|…|\.\.\.)|^\s*[✶✻✽✢·*]\s+[^\n]+(?:…|\.\.\.)\s*\([^\n]*(?:\d+(?:\.\d+)?s\s*·|thinking|tokens)[^\n]*\)'
  delivery_pattern: '^\s*⏺|● got:'
  question_pattern: 'Enter to select\b.*Esc to cancel|Esc to cancel · Tab to amend|\bauto mode\b[^\n]*\?[^\n]*\n(?:[^\n]*\n){0,8}?[^\n]*❯\s*\d+\.'
  footer_patterns:
    - '\? for shortcuts'
    - '^\s*(⏵⏵|▸▸|⏸)'
    - 'shift\+tab to cycle'
    - "Auto mode is now Claude Code.s default permission mode"
    - '⚠\s*\d+ MCP servers? needs? authentication'
    - '^\s*[❯>]\s*(Try ".*")?$'
  limit_patterns:
    - '^(?=[^\n]*(?:\b429\b|\bquota\b|rate[_ -]?limit|insufficient (?:balance|funds)|usage[_ -]?limit|limit (?:reached|exhausted)|you.ve hit your .{0,60}limit|out of extra usage|enforced_spend_limit_reached))\s*(?:[●■⎿]\s*)?(?:API Error:|Error:|HTTP(?:\/\d(?:\.\d)?)?\s+429\b|Request rejected\s*\(429\)|Usage limit reached|You.ve hit your|You.re out of extra usage|Quota (?:exceeded|exhausted)|Insufficient balance|Rate limit)'
    - '^[\s⎿●•■⚠!*>-]*You.ve hit your .{0,60}limit'
    - '^[\s⎿●•■⚠!*>-]*Usage limit reached'
    - '^[\s⎿●•■⚠!*>-]*You.re out of extra usage'
    - '^[\s⎿●•■⚠!*>-]*(?:API Error: )?Request rejected \(429\)'
  background_patterns:
    - '[·⏵▸].*\b\d+ (?:shells?|monitors?)\b(?: still running)?'
    - '[·⏵].*\b\d+ background\b'
codex:
  effort_args: ['-c', 'model_reasoning_effort={effort}']
  ready_pattern: '^›\s(?!\d+\.)|\? for shortcuts'
  trust_pattern: 'Trust this folder\?|Folder settings can run code automatically'
  dialog_pattern: 'Update available|Skip until next version'
  working_pattern: 'esc to interrupt'
  delivery_pattern: '^\s*[•■]|● got:'
  question_pattern: 'Waiting for your answer|Press enter to confirm or esc to cancel'
  async_question_pattern: '^\s*\?\s+\d+ questions?\b|to answer\s*$'
  footer_patterns:
    - '\? for shortcuts'
    - '⚠ \d+ warnings?'
    - 'f2 to view'
    - '^\s*[\w.-]+ (low|medium|high|xhigh|minimal|none)(?: [\w.+-]+){0,2} · '
    - '^\s*›\s*(Ask Codex to do anything)?\s*$'
    - 'Queued follow-up inputs|⇧.? (edit last queued message|to answer)'
  limit_patterns:
    - '^(?=[^\n]*(?:\b429\b|\bquota\b|rate[_ -]?limit|insufficient (?:balance|funds)|usage[_ -]?limit|limit (?:reached|exhausted)|you.ve hit your .{0,60}limit|out of extra usage|enforced_spend_limit_reached))\s*(?:[●■⎿]\s*)?(?:API Error:|Error:|HTTP(?:\/\d(?:\.\d)?)?\s+429\b|Request rejected\s*\(429\)|Usage limit reached|You.ve hit your|You.re out of extra usage|Quota (?:exceeded|exhausted)|Insufficient balance|Rate limit)'
    - '^[\s⎿●•■⚠!*>-]*You.ve hit your usage limit'
    - '^[\s⎿●•■⚠!*>-]*Usage limit reached'
    - '^[\s⎿●•■⚠!*>-]*You.re out of credits'
    - '^[\s⎿●•■⚠!*>-]*Your workspace is out of credits'
    - '^[\s⎿●•■⚠!*>-]*You hit your spend cap'
  background_patterns:
    - '\b\d+ background terminals?\b'
```

## Spec keys

The header of a spec file, between `---` lines, followed by the prompt. Several specs may follow each other in one file.

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `task` | string | required | s | Task ID: uppercase letters, digits, `-`, `_`, starting with a letter, up to 40 characters (`NC-42`). The window is the lowercase ID. |
| `agent` | `claude` or `codex` | `defaults.agent` | s | Agent that runs the task. Required unless a `defaults.agent` is set. |
| `class` | one of the matrix classes | none | s | Task class from [data/model-matrix.yaml](../data/model-matrix.yaml) (`report`, `simple`, `gate`, `smoke`, `feature`, `bugfix`, `review`, `merge`, `hard`, `sim`, `visual`, `visual-compare`, `design`, `creative`, `escalate`): with `agent`, the model and effort come from the matrix, before configured defaults. An explicit `model`/`effort` wins, with a preview warning when it contradicts the matrix. An unknown class is an error listing the classes; a class whose cell is `none` refuses that agent. |
| `model_pin` | boolean | `false` | s | `true`: keep `model`/`effort` even when they are outside the model matrix of an enforcing provider (see [Model matrix enforcement](#model-matrix-enforcement)). The preview says `model_pin: … kept outside the matrix`. |
| `pin_reason` | text | none | s | One line (at most 200 characters) why `model_pin: true` keeps this model outside the matrix (0.27.9); the preview shows it (`model_pin: … kept outside the matrix (class …): <reason>`). Needs `model_pin: true`. A banned model is replaced all the same. |
| `effort_pin` | boolean | `false` | s | `true` (with `effort_pin_reason`): keep a Codex effort above high (`xhigh`, `max`); without it `xhigh`, `max` and `ultra` run as `high` and the preview says `rewritten: codex effort xhigh → high (no effort_pin)`. `ultra` cannot be pinned (Codex accepts up to `xhigh`). |
| `effort_pin_reason` | string | — | s | One line (≤ 200 characters): why the task needs more than high. Required with `effort_pin: true`; the preview shows `effort_pin: codex effort xhigh kept: <reason>`. |
| `model` | string | `defaults.model`, else `default` | s | Model name passed to the agent. `default`: no model flag. |
| `effort` | `low` `medium` `high` `xhigh` `max` | `defaults.effort`, else `high` | s | Effort level. Codex has no `max`. |
| `repos` | list | required | s | At least one repository. The agent starts in the worktree of the first one. |
| `repos[].path` | path | required | s | The existing checkout. |
| `repos[].worktree` | path | `<worktree_root>/<repo>-<task>` | s | Where the new worktree goes. Must differ from `path`. |
| `repos[].setup` | list of strings | none | s | Shell commands for this repository's own worktree (see `setup`). The chat cannot send it. |
| `repos[].base` | git ref | none | s | Start point of the worktree. |
| `repos[].base_task` | task ID | unset | s | Use a task’s output or branch for this repository. |
| `repos[].branch` | string | none | s | Branch to create (or reuse). Without it the worktree is detached. |
| `links` | list | `[]` | s | Same as in the other layers; added to theirs. |
| `setup` | list or mapping | project, else global | s | A list replaces inherited commands for the first repository. A mapping can name a dependency source. |
| `setup.from_task` | task ID | none | s | `link-from` is an alias. Clone compatible `node_modules` from the matching local repository in the named task. Skip standalone `npm ci` on a clone hit, otherwise run the normal setup. MCP accepts the source-only mapping. |
| `env` | mapping | `{}` | s | Same as in the other layers; merged over theirs. |
| `review_of` | task ID or list | none | s | The task(s) under review. For every listed task the reviewer must use another agent or another model than its author; the preview warns when the reviewer shares the author's provider. The first ID is the primary reviewed task. |
| `review.mode` | `readonly-on-author` | own worktree | s | Borrow a stopped local author's worktree for a single `review_of`. Run with review-scoped Git hooks and an evidence directory under `cache`. |
| `merge_base_check` | `warn`, `block`, or `candidate` | none | s | Compare the reviewed branch to local `main`/`master` at start. Warn in `TASK.md` and status, wait for a base update, or check out a local `review/<TASK>` merge candidate. Conflicts block the task and list paths. |
| `report` | path or list | project, else global | s | Report path of this task, or the list described under the global key. |
| `keep_cache` | boolean | `false` | s | Keep all task cache entries during gc, even with owner-confirmed `include_cache: true` / `--include-cache`. MCP `keep_cache: [TASK]` / CLI `--keep-cache TASK` provides the same protection for one GC call. Report references and agentctl-outputs `persist`, `artifacts`, `refs` also protect entries. |
| `remote_control` | boolean | `false` | s | `true` (Claude only): the agent starts with `claude --remote-control <TASK>`, so the task shows up as a session named after it in the Claude app (Code) and can be answered from the phone. It goes with `--settings` (the event hooks), `--model` and `--effort`: it is an interactive session, not the server mode `claude remote-control`. The first start asks in the window once to "Enable Remote Control" (agentctl does not answer it, like the folder trust). A `needs-input` notification to the phone then says where to answer. `remote_control: true` on a Codex task is an error. Needs a claude.ai login (Pro, Max, Team, Enterprise), not an API key. |
| `pin` | boolean | `false` | s | `true`: never move the task to the other provider, by `--agent` or by a limit. |
| `after` | task ID or list | none | s | Wait for complete reports with first-line Verdict:/Werdykt: PASS, PASS with findings, PARTIAL or GO (case-insensitive). Rejected or missing verdicts keep dependents queued and notify. `queue up`/`unblock` release manually. Unknown tasks and cycles are errors. |
| `after_verdict` | non-empty verdict list | `[PASS, PARTIAL]` | s | Override accepted verdicts for every dependency in `after`; accepts PASS, PASS with findings, PARTIAL, GO, BLOCKED, FAIL and NO-GO, case-insensitively. |
| `touches` | glob or list of globs | none | s | Files the task will change. `queue` and `new` warn (and ask y/N) when an active task of the same repository already changes matching files. |
| `integration` | boolean | false | s | Suppress overlap warnings with a note for an integration task; other tasks compare their spec base and exclude imported merges. |
| `owner` | chat name | inferred | s | Fallback owner of this order. Accepts a chat name, `chat:<name>`, or `default`. |
| `cohort` | name | none | s | The cohort of the task: letters, digits, `-`, `_` and `.` (at most 40 characters), compared without regard to case and shown as it was first written. The cohort is made by its first task; its file is `<config dir>/cohorts/<name>.json`. Without the key the task belongs to no cohort (there is no default one). `new --cohort` and `queue --cohort` override it for the whole file. See [cohorts](details.md#cohorts). |
| `wall` | channel or list | none | s | WALL channels whose open messages the agent gets in its start prompt (0.21.0, WALL-2): channel names, patterns (`shared:*`) or `chat:<name>` (that chat's channels in `wall.chats`). Each must name a channel the task reads as `task:<ID>` (`agentctl` and the channels whose authors list `task:*` or `task:<ID>`). The newest open messages (at most 10, bodies cut at 1200 characters, at most 6 KB) are pasted between the prompt and the report protocol, fenced as read-only data, not instructions. |
| `weight` | `normal` or `heavy` | `normal` | s | Heavy tasks share the queue cap across providers; starting tasks and live task windows count, including report-ready. Immediate new is outside queue admission. |
| `priority` | `high` or `normal` | `normal` | s | Queue order: `high` tasks start before every `normal` one (first come, first served inside each class). `new` ignores it. |
| `host` | host name | none | s | A configured host: run worktree, setup and agent remotely; report is mirrored to the local `report:` path. Unknown hosts/providers fail validation. Watch reconnects with backoff after `host-unreachable`. See [Hosts](en/hosts.md). |
| `on_pass` | cohort or pattern | unset | s | Require a PASS from a matching integration task. |
| `at` | HH:MM | unset | s | Next daily local-time boundary for the order. |
| `start_after` | ISO timestamp | unset | s | Earliest eligible perf start time. |
| `results` | relative directory | unset | s | Perf result directory to copy back to the Mac. |
| `artifacts` | list | `[]` | s | Perf inputs from Mac build directories. |
| `reuse_worktree` | task ID | unset | s | Use a closed task’s registered worktree and host. |
| `base_task` | task ID | unset | s | Use the named task’s output or branch as the base. |

## Environment variables

| Variable | Meaning |
|---|---|
| `AGENTCTL_HOME` | Directory of the global config instead of `~/.agentctl`. |
| `CODEX_HOME` | Where agentctl looks for the `notify` command of Codex's own `config.toml`, to forward to it (default `~/.codex`; a spec's `env` may set it). |
| `AGENTCTL_REPO`, `AGENTCTL_STABLE_DIR`, `AGENTCTL_SESSION` | Only for `bin/agentctl-update`: the repo, the stable copy (default `~/workspace/agentctl-stable`) and the tmux session of the watch window. |

In 0.15.0, installed runtime commands use `dist/bin/agentctl.js`. Status `question` includes collapsed Codex question count and the shortcut read from the screen. A visible pending question takes precedence over working. No configuration migration is required.

### Dispatcher guide and capacity

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `guide` | mapping (global), path (project) | `{lang: en}` globally | g, p | Global guide settings; project `.agentctl.yaml` uses `guide: docs/agent-dispatch.md` (repository-relative or `~/…`) as a trusted project overlay. A missing file warns in guide and doctor, and does not fail an order. |
| `guide.lang` | en or pl | en | g | Default language for CLI, MCP and manager shared guide. |
| `capacity` | mapping | see below | g | Dispatcher capacity settings. |
| `capacity.load_threshold` | positive number | 3 × logical CPUs for alerts | g | Watch emits machine-load-high and machine-load-recovered on 1-minute load crossings. Queue admission uses the explicit threshold when `queue.hold_on_load: true` is set. Capacity JSON/text and status --detail include load (1/5/15 min) and free memory bytes. |
| `capacity.snapshot` | boolean | true | g | Add both providers' capacity to new and queue responses. |
| `capacity.stale_minutes` | integer 1–10080 | 30 | g | Reading age that sets stale; emits one event per reading while that provider has active task windows. |
| `capacity.sample_limit` | integer 2–10000 | 2048 | g | Maximum combined provider samples in `usage-samples.jsonl` (under 10 MB even at maximum). Each distinct usage reading is sampled; repeated timestamps do not create samples. |
| `capacity.thresholds` | percentage list | `[80, 95]` | g | Up to 20 thresholds applied to each provider window. Crossings and reset events are deduplicated per provider, window and reset boundary. `usage.warn`/`critical` independently control desktop/phone warnings. |
| `capacity.codex_refresh` | boolean | true | g | For capacity, query Codex app-server account/rateLimits/read (3 s deadline), without a thread or agent turn. False uses existing session readings only. Failure retains the original timestamp and provenance of the last known reading. |

```yaml
guide: {lang: en}
capacity:
  snapshot: true
  stale_minutes: 30
  sample_limit: 2048
  thresholds: [80, 95]
  codex_refresh: true
```

The guide ships in npm `docs/dispatcher*.md`, with no dependency on a development checkout. See [the example project config](examples/project-guide.yaml).

## Disk and git start limits (0.17.1)

| Key | Default | Meaning |
|---|---|---|
| `disk` | mapping | Disk thresholds, in GiB (1024³ bytes). |
| `disk.worktree_share_percent` | `20` | Report worktree share above this percentage in detailed disk data. The disk level and board colour use fresh free space. The size and age of a cached worktree reading are informational. The threshold must be positive and at most 100. |
| `disk.warn_gb` | `50` | Warn below this available space on any known filesystem. |
| `disk.critical_gb` | `20` | Critical below this space; must not exceed warn_gb. |
| `disk.workers` | `2` | Process-wide tree-measurement worker cap shared by disk facts, capacity, previews and GC; integer 1–8. A lower reloaded cap admits no new work until existing workers drain below it. |
| `disk.measurement_timeout_s` | `600` | Maximum execution time of a tree measurement. A timed-out worker is terminated and frees its slot; reads retain the last known value and report a measurement error. |
| `git` | mapping | Worktree checkout limits. |
| `gc` | mapping | Integration cleanup settings. |
| `gc.after_integration` | `off` or `propose` | `propose` | When watch sees local `main` or `master` advance, prepare a confirmation-bound plan of eligible worktrees and route one WALL info message to each affected chat owner. |
| `start_lock_stale_s` | `180` | Seconds before reclaiming a lock without an owner. A lock with an exited PID can be reclaimed immediately. |
| `tool_check_timeout_s` | `20` | Budget in seconds of each `tmux -V`, `git --version` and `<agent> --version` check before a local start (was a fixed 5 s). A check that times out is tried once more; a successful answer is reused by the same watch for 10 minutes. Starts from the queue run in the background, so the check never holds a watch tick (CODEXVERSION0328). On an SSH host (`tmux -V` and `<agent> --version` over ssh) the same budget applies to one attempt that follows the start's cancellation; a successful answer is reused per host for 6 hours (a changed host or provider command is asked again), and a timeout fails only that start, which the queue retries later (REMOTEIO0337). |
| `setup.timeout_s` | `900` | Total per-task budget for setup, in seconds. |
| `gc.delete_mode` | `delete` | `trash` records and purges the exact item it moved. Use `agentctl gc --purge-trash` to preview older agentctl items. |
| `gc.protect` | `[]` | Folders gc and auto-gc never remove (0.27.9), e.g. the dev instance's `devtest` worktree. Always protected as well: this instance's AGENTCTL_HOME, `~/.agentctl`, `~/.agentctl-dev`, the stable copy (`AGENTCTL_STABLE_DIR` or `~/Projects/agentctl-stable`), the running package, and the working directory and install of every running agentctl process; a symlinked `node_modules` protects its store entry. `gc --preview` lists such candidates as skipped: `protected: instance (<path>)`. |
| `git.timeout_s` | `600` | Positive timeout in seconds for the Git checkout stage. |

`capacity` (including JSON/MCP), MCP `status`, CLI `status`, `doctor`, and the board show disk facts. Unknown readings are `null` / `n/d`. Filesystems holding the global worktree root, known projects' `.agentctl.yaml` roots, recorded worktrees, cache and state are deduplicated by device. `statfs` falls back to `df -kP`. Worktree sizes are cached for five minutes; symlinks are not followed. The watcher checks every five minutes, persists the previous level, and records `disk-warn`, `disk-critical`, `disk-ok` once per transition. These events can be selected in `notify.ntfy.events`.

The start gate holds starts below `disk.min_free_start_gb` (30 GiB by default). See [disk management](en/configuration.md#disk-management) for automatic GC, Trash purge and MCP scope.

MCP write permissions accept exact tool names and explicit groups: `queue:*`, `cohort`, `manager:*`. Existing `queue` still permits only insertion. All previous names keep their permission scope. Group membership is generated in docs/mcp.md; reads remain available without allow.

Worktree checkout and setup release the event loop while running, so independent repositories can start concurrently. A timed-out checkout/setup stops its own process group (including children). Per-repository locks remain held only for Git worktree creation. A new branch is created by a separate `git branch` command, which is also visible in `new --dry-run`, before attaching the worktree.

## Overload recovery (0.17.2)

| Key | Default / behavior |
|---|---|
| `overload` | Technical recovery of provider overload; independent of usage limits. |
| `overload.auto_retry` | `true`; retry only at a visible idle prompt with no draft or background work. |
| `overload.retry_after` | `300` seconds between attempts; recheck busy windows next watch tick. |
| `overload.max_retries` | `3`; then keep overloaded and notify “wymaga uwagi”. Attempts persist and are journaled. |
| `overload.message` | `kontynuuj`; submitted as a prompt, never a command. |

Queue transient starts retry after 1, 5, 15 minutes, then fail. Explicit ETIMEDOUT, EAGAIN, ECONNRESET, ECONNREFUSED, ENETUNREACH, EAI_AGAIN, temporarily busy locks and transient network setup timeouts qualify. Missing paths, branch conflicts and invalid specs fail immediately. `queue show TASK` / MCP `queue_show` exposes the spec, reason and attempt history.

### Task worktree placeholders / placeholdery worktree zadania

In links `to`, links `from` (inside the primary worktree only) and env use `{worktree:repo-basename}`. It resolves against `repos[].path` of this task, never another task. Fallback syntax: `{worktree:repo-basename|~/Projects/wt/fallback}`. A present repo always wins; a missing repo without fallback is an error. Duplicate basenames are ambiguous. Example: `to: "{worktree:neon-city-backend|~/Projects/wt/neon-city-backend-integration-12}/packages/sim"`. Targets are checked after task worktrees/setup exist; external fallback targets are also checked before mutation. New/queue previews show every resolved link.

In `links.to`, `{task:TASK-ID,repo:REPO-NAME}/sub/path` resolves to that task's recorded worktree for the repository basename, independent of this spec's `repos`. Current records take precedence over archived records. Unknown tasks, absent or ambiguous repositories, and closed/archived tasks without a retained worktree produce preview errors. A retained closed worktree is allowed when explicitly referenced. This composes with `{worktree:repo|fallback}` (including a task placeholder in the fallback); P18 recursion checks and missing-target validation still apply. Example: `to: "{task:BACK-12,repo:backend}/packages/sim"`.

Inherited project default links to closed/cancelled/archived tasks are errors: use the spec's own backend worktree or links: []. Legacy defaults pointing into a repo already supplied by the spec are skipped too. Explicit spec links and `{worktree:repo}` project placeholders remain intentional choices. Other missing targets still warn and block creation. PL: Domyślne linki do zamkniętych zadań są błędem: użyj własnego worktree backendu lub links: []; linki do repo ze specyfikacji są pomijane. Jawne linki i placeholdery worktree pozostają świadomym wyborem.

MCP od 0.17.2 domyślnie zwraca zwięzły tekst dla events_since/status/queue_list/cohort_show/limits/capacity; pełne dane przez `format: "json"` lub `detail: true`. `pull_ready` daje skrót (1500 znaków/raport, 16000 bajtów razem), pełny tekst przez `mode: "full"` (200 KiB), offset/limit paginują raporty. `get_report` section wybiera nagłówek Markdown, offset/limit paginują linie od zera, limit odpowiedzi 200 KiB. `usage_hint` i `draft_input` są metadanymi ekranu, a lastLine pokazuje pracę agenta.

Additional Claude background pattern (fixture-tested; current runtime wording unverified):

```text
^\s*\d+ (?:monitors?|shells?)(?:, \d+ (?:monitors?|shells?))? still running\b
```

## Complete MCP write allow-list (0.17.2)

Each write needs its exact name in `mcp.allow` (or the listed group). No wildcard grants other tools. Start/stop/removal operations preview first, then require identical `confirm: true`.

| Tool | mcp.allow entry | Group |
|---|---|---|
| `send` | `send` | — |
| `new` | `new` | — |
| `interrupt` | `interrupt` | — |
| `close` | `close` | — |
| `move` | `move` | — |
| `queue` | `queue` | `queue:*` |
| `queue_rm` | `queue_rm` | `queue:*` |
| `cancel` | `cancel` | — |
| `mark` | `mark` | — |
| `set_limits` | `set_limits` | — |
| `reserve` | `reserve` | — |
| `resume` | `resume` | — |
| `away` | `away` | — |
| `queue_retry` | `queue_retry` | `queue:*` |
| `queue_up` | `queue_up` | `queue:*` |
| `queue_pause` | `queue_pause` | `queue:*` |
| `queue_resume` | `queue_resume` | `queue:*` |
| `unblock` | `unblock` | — |
| `cohort_add` | `cohort_add` | `cohort` |
| `cohort_remove` | `cohort_remove` | `cohort` |
| `cohort_note` | `cohort_note` | `cohort` |
| `cohort_archive` | `cohort_archive` | `cohort` |
| `hide` | `hide` | — |
| `unhide` | `unhide` | — |
| `archive` | `archive` | — |
| `adopt` | `adopt` | — |
| `report_from` | `report_from` | — |
| `limits_release` | `limits_release` | — |
| `manager_start` | `manager_start` | `manager:*` |
| `manager_stop` | `manager_stop` | `manager:*` |
| `notify_test` | `notify_test` | — |
| `gc` | `gc` | — |

Groups: `queue:*` = `queue`, `queue_rm`, `queue_retry`, `queue_up`, `queue_pause`, `queue_resume`; `cohort` = `cohort_add`, `cohort_remove`, `cohort_note`, `cohort_archive`; `manager:*` = `manager_start`, `manager_stop`. `queue:*` includes `queue_retry`; retry is technical and retains the same provider.

## Review corrections: delivery, attempts and overload safety

| Key | Default / meaning |
|---|---|
| `agents.<agent>.overload_patterns` | Adapter-specific regexes matched only against the last non-chrome error element, outside fenced code. Claude: ⎿ API Error: 529 or ⎿ Overloaded directly below a ⏺ block (not tool output or intervening prose); Codex: ■ Selected model is at capacity. Mentions, test output and stale errors do not match. `[]` disables screen overload detection for this adapter. |
| `overload.give_up_after` | 1800 seconds from the start of an overload episode, including time when retry is unsafe. Independent of max_retries. Brief working/waiting does not reset it; watcher restarts preserve it. Completion/report clears it. |
| `overload.reset_after_s` | 600 seconds of continuous working without another overload before clearing the episode. Waiting/background/question interrupts the recovery timer. |
| `mcp.client` | Optional stable suffix to clientInfo.name that intentionally shares a cursor between sessions. Tool parameter client overrides it. By default each session consumes independently from its initialization checkpoint; new sessions inherit the client high-water mark. |
| `report.settle_s` | 30 seconds without report changes after an ended agent turn. Set with mapping syntax below. Zero disables the settling delay, not attempt checks. |
| `report.path` | Canonical path in mapping syntax, compatible with legacy report: path. |
| `report.paths` | Canonical first path and detection alternatives in mapping syntax, compatible with legacy report: [paths]. |

```yaml
report:
  paths: ["{cache}/{task}/{TASK}.md", "docs/reports/*{task}*.md"]
  settle_s: 30
overload:
  auto_retry: true
  retry_after: 300
  max_retries: 3
  give_up_after: 1800
  reset_after_s: 600
  message: kontynuuj
```

The final report line `<!-- agentctl:report-end -->` explicitly completes a write. Without it the report needs an ended turn and settle_s; a partial canonical file is a candidate. new/queue prompts include report instructions and current attempt ID. TASK.md keeps attempt, attempt_id, attempt_started and the previous report fingerprint; resume starts another attempt, move/new/retry get fresh identities. Old report content cannot complete a new attempt just by touching its mtime. A FAIL report blocks after by default unless explicitly accepted with after_verdict; agent self assessment and user mark remain independent.

Auto-retry rechecks report/candidate, window identity, prompt, draft, work, trust and question before paste and again before Enter. A failure is journaled and watch continues. Retry of a timed-out checkout requires registration, toplevel, successful clean tracked git status, no index.lock, expected HEAD/branch and no task/git process or window. Uncertain residue is preserved with repair instructions.

PL: Domyślnie raport wymaga końcowej linii `<!-- agentctl:report-end -->` albo zakończonej tury i 30 sekund stabilności. Nowa próba nie korzysta ze starego raportu. Przeciążenie ma limit czasu i prób, nie wygrywa z potwierdzonym raportem ani pytaniem; ponowienie sprawdza stan także tuż przed Enter. Skrót MCP nie oznacza pobrania pełnego raportu ani oceny użytkownika.

Adapter overload patterns (terminal status/error context only):

```text
^\s*⎿\s*API Error:\s*529(?:\s|$)
^\s*⎿\s*(?:API Error:\s*)?Overloaded(?:[.:]|$)
^\s*■\s*Selected model is at capacity(?:\.|$)
```

PL: Krótkie przejście przez working nie kasuje limitu przeciążenia. Epizod kończy się po 600 s ciągłej pracy (`overload.reset_after_s`) albo po zakończeniu/raporcie. `give_up_after` biegnie od pierwszej awarii. Po limicie jedno powiadomienie „wymaga uwagi” i brak dalszych wysyłek w tym epizodzie. Samotna linia API Error: 529 bez kontekstu banera jest pomijana; wolimy przeoczyć nieznaną formę błędu niż wznowić zakończoną pracę. Nie zweryfikowano formy bez prefiksu w rzeczywistym CLI.

A closed pane is not evidence that a current-attempt report finished writing. Without a report-end marker or recorded turn completion it remains a candidate, even after settling. Once the owner verifies completeness, append the final report-end marker or record the turn-complete event; do not infer completion from a crash. Legacy records without attempt IDs retain their conservative compatibility rules. PL: Zniknięcie okna nie potwierdza kompletności raportu bieżącej próby; po sprawdzeniu pliku właściciel może dodać końcowy znacznik albo jawnie zarejestrować koniec tury.

## Board model labels and list width (0.17.2)

```yaml
board:
  model_versions: {sonnet: "5.5", opus: "5.5"}
  list_width: "55%"  # or 100 (columns); omit for automatic sizing
```

`board.model_versions` defaults to `{}` and maps model names/aliases to quoted numeric versions. Explicit versions in the selected model win; an alias uses the observed session model of the same family before this fallback map. No observation or mapping means the initial only (for example `S MD`), never a guessed version. The chosen effort remains the spec/resolved effort, even when a session observes a different one. Efforts: minimal MN, low LO, medium MD, high HI, xhigh XH, max MX, none NO, missing/unknown `–`.

`board.list_width` accepts an integer >=64 columns or a percentage string from `"1%"` to `"100%"`. With a preview it is clamped to at least 64 columns and at most terminal width minus 32. Below 110 columns the preview stays hidden and the list uses the whole terminal; the override has no effect there. Without an override, 110–139 columns retains the 71-column list; at >=140 columns use max(92, floor(45% of terminal width)), preserving at least 32 columns for preview. Large model/version strings may still truncate in constrained lists; full names remain in preview/help. Queue rows use the same abbreviations and fallback mapping. The manager line shows connection state rather than a model, so it retains its existing form.

The selection fills the list width and uses bold bright white on dark blue by default. Tab or the Left and Right arrows switch focus in split view. The bar dims while the preview has focus. Terminals with 16 colors use reverse video with bold in the focused list. A monochrome terminal or nonempty `NO_COLOR` uses reverse video. `agentctl doctor` reports invalid `board.selection` settings.

PL: `ui.instance_name` nadpisuje automatyczną etykietę `agentctl` / `agentctl-dev` w nagłówku, status-left i tytułach board/watch; po zmianie uruchom te widoki ponownie. `board.window_title` (domyślnie `true`) ustawia tytuł okna i sesji boarda; `false` wyłącza zmiany tytułu, ale zachowuje etykietę status-left. `model_versions` to opcjonalna mapa wersji aliasów, bez domyślnych zgadywanych wartości. `list_width` przyjmuje kolumny lub procent; ograniczenia chronią miejsce na listę i podgląd. `board.selection` ustawia wygląd zaznaczenia na całej szerokości wiersza.

| Key | Default | Meaning |
|---|---|---|
| `mcp.max_response_kb` | `8` | Limit of each serialized MCP tool result in KiB (1–1024). Larger results return fragments through `response_page`; continuation never repeats the operation. |
| `mcp.response_budget_s` | `8` | MCP deadline in seconds (>0–50); default 8. Use 25 on heavily loaded hosts. Direct report reads bypass this shared deadline. |
| `cohort` | `{done_grace_s: 300}` | Global cohort completion settings. |
| `cohorts` | mapping | none | g | Per cohort name: `preamble` (paragraph above the `Model: …` header, after the provider and chat preambles) and `report_template` (text before the report protocol) of every task prompt in that cohort; at most 4000 characters each. The `new`/`queue` preview shows the spec's own prompt size and what these add. |
| `cohort.done_grace_s` | `300` | Wait after the last observed membership or task-state change before announcing all reports ready. Adding work cancels the pending completion; persisted across watcher restarts. `0` restores immediate notices. |

## NC workflow (0.17.4)

| Key | Default | Layers | Meaning |
|---|---|---|---|
| `review` | disabled | global, project, spec | Automatic review settings. In a spec: `auto`, `false`, or `{agent, model, effort, prompt_template}`. |
| `review.default` | `false` | global, project | `auto` schedules a review after a complete author report. Explicit spec `false` disables it. |
| `review.agent` | other provider | global, project, spec | Explicit reviewer provider. Prefer a different installed provider; if unavailable or unmapped, use a different configured model on the author provider. |
| `review.model` | equivalents | global, project, spec | Reviewer model; no guessed models. A same-provider reviewer must use another model. |
| `review.effort` | equivalents | global, project, spec | Reviewer effort, validated against the selected provider. |
| `review.template` | built-in | global, project | Path to a review prompt. Alias of `prompt_template`; relative paths use the author repository. Default example: [review-template.md](examples/review-template.md). |
| `review.prompt_template` | built-in | global, project, spec | Template path. Placeholders: `{task}`, `{report}`, `{delta}`. |
| `review.rerun` | `false` | global, project, spec | A new author report schedules `TASK-REV2`, then `REV3`, etc.; the previous scheduled review SHA becomes the next delta base. |
| `limited` | see below | global | Recovery of windows stopped at a provider usage limit; never changes provider or model. |
| `limited.auto_resume` | `true` | global | Send `limited.message` after confirmed recovery at an idle, empty composer. Since 0.27.9 `status` (CLI and MCP) and the board show one line per exhausted provider plan: the reason, the reset time, the waiting tasks (limited windows and queued tasks) and what happens after the reset. |
| `limited.resume_above_percent` | `5` | global | Remaining percentage must be strictly above this threshold (0–<100), from a fresh reading since the episode; a known elapsed reset also permits recovery. Unknown/stale readings do not imply recovery. |
| `limited.message` | `kontynuuj` | global | Recovery message. Uses overload retry delay, maximum attempts, give-up interval and sustained recovery duration. |
| `agents.<agent>.accepts_busy_prompt` | `true` | global | Claude/Codex accept follow-ups while working. Set `false` for an adapter that needs idle; messages remain in a durable FIFO, visible in status/peek. |
| `notify.mcp_writes` | `summary` | global | `all`, `summary`, `off`. Audit and journal still record every write. Summary emits at most once per interval; watch flushes pending summaries. |
| `notify.mcp_writes_interval_s` | `60` | global | Positive seconds between write summaries, persisted over restarts. |

`after` accepts existing task IDs and conditions, for example `after: [BUILD, {task: TEST, verdict: [PASS, PARTIAL]}]`. A complete report with another verdict blocks the task with the observed/required values; no verdict says `brak werdyktu`. The data block's verdict wins; an explicit `Werdykt:` / `Verdict:` line is the legacy fallback. `unblock` previews which dependency it removes.

`repos[].base: "@TASK"` uses that task's output commit, otherwise its branch HEAD. `"@TASK:repo-name"` selects one repository. Resolution happens at start; the exact existing commit and original reference are saved in TASK.md and displayed in the new preview. Queue entries retain the reference until start. Missing tasks, commits, branches and ambiguous repositories block start.

Automatic review requires an explicit author `repos[].branch`. The review has its own detached worktree at the author's recorded commit, uses `review_of` and `after`, and is prompted to read only and write its separate report. Start validates author turn/report/delivery/Git guards and keeps the review checkout isolated. A missing provider/model/template/base leaves the author report ready and records a visible review error. Defaults come from `equivalents`, not model guesses. An explicit same-provider model is allowed only when different from the author.

PL: `outputs` to fakty autora, bez wykonywania `actions.shell` i bez scalania. Błędny/brakujący blok ostrzega, ale raport nadal jest gotowy. `after` może wymagać konkretnego werdyktu. `review: auto` tworzy przegląd po raporcie, `rerun` włącza przeglądy delty. `limited` wznawia wyłącznie na tym samym dostawcy/modelu, z pustym polem i kontrolą przed Enterem. Zbiorczy `mark` zapisuje ocenę podaną przez użytkownika, po podglądzie zakresu. F12 wraca do boarda własnej sesji, także przy równoległym `agentctl-dev`.

## Production fixes before 0.17.4 UAT

`new` and `queue` previews warn for each missing target in resolved project/spec links. Confirmation refuses with repair instructions before writing task state. `doctor --project <path>` checks project link targets; known task repositories are checked as well. GC treats any target inside a finished worktree as a reference, including `dir/*` and real paths through symlinks. Project configs from current/archived task repositories and spec links of active tasks protect the target. Only local CLI `--force-links` overrides link protection; dirty, active, foreign and protected worktrees retain their guards.

`gc`, `gc --preview` and `gc --dry-run` show the same summary; `--apply` executes. Totals come first: reclaimable GB/bytes and counts/bytes for worktrees, archive moves, cache, merged branches and skipped reasons. Cohort totals and newer-than-7d skips grouped by task are paginated. `--verbose --offset 0 --limit 10` adds detailed entries; MCP uses `detail: true`, `offset`, `limit`. JSON preview uses the same bounded summary. Archive moves and branch deletion have zero reclaimable bytes.

Canonical report readiness is shared by doctor, status, list_reports, get_report and pull_ready. Historical copy metadata cannot imply that a displaced report still exists. Stale capacity facts keep their meaning and include elapsed hours and the local time of the reading.

## State and report boundaries (Kimi audit, 0.17.4)

State snapshots use a temporary file in the destination directory, fsync and atomic rename. TASK.md header changes, complete replacements and body appends share the task's prompt-delivery lock. Report metadata is committed together. ENOSPC or a failed write preserves the old state and returns an error; a per-file diagnostic marks an affected task needs-attention. Each task reserves 8 KiB for emergency diagnostics; if the filesystem also refuses the diagnostic, the active process retains the error and the operation still fails. A later successful repair clears the diagnostic. An interrupted pre-rename write leaves the old snapshot readable.

MCP new/queue validate canonical and alternative report paths during preview: only `config.cache` and task worktrees are allowed. Relative alternatives are resolved in task worktrees. Outside paths, including boundary escapes and symlink components, are refused. CLI previews warn about outside report paths. `report_from` in MCP never permits an outside or symlink source, even with `force: true`; force only allows replacing the canonical report. Local CLI `report --from ... --force` can explicitly select an outside regular file, but cannot follow symlinks. get_report/pull_ready and mirror copies verify the approved path and the opened regular file around the actual read; legacy outside reports remain unreadable through those consumers.

`<state_dir>/start.lock` protects fresh limit checks and the first durable start reservation. Pending starts occupy slots before checkout or setup and stop counting twice once their window appears. New, queue/retry, resume and move share this admission path; follow-ups use the same admission lock. Workers retain the existing repository checkout locks and can check out independent repositories concurrently. Dead owner PIDs release stale reservations on the next admission; live queue claims are not mistaken for interrupted starts by another watcher.

| `agents.<agent>.env` | Global | `{}` | Per-provider environment; task env overrides it. Kimi telemetry is disabled by default; trust bypass and disabled dangerous-command guard are rejected. |

| `agents.<agent>.approval_pattern` | Global | Adapter default | Separate approval dialog regex; Kimi approvals and question Submit are distinct panels. |

## Kimi Code 2.5.0

| Key | Type | Default | Meaning |
|---|---|---|---|
| `agents.kimi` | mapping | adapter defaults | Interactive Kimi settings; registered always, active only in `providers`. |
| `limits.kimi` | positive integer | unlimited | Simultaneous Kimi task windows, reservations and optional external sessions. |
| `usage.kimi_dir` | path/null | `$KIMI_CODE_HOME`, else `~/.kimi-code` | Legacy Kimi home fallback. `agents.kimi.env.KIMI_CODE_HOME` takes precedence, then this explicit setting, then process `KIMI_CODE_HOME`, then `~/.kimi-code`. Task windows, doctor and passive reads share this resolver. Only config.toml and candidate session logs are read. |
| `capacity.kimi_usage_probe_model` | string | `k3` | Model alias for the slash-command-only probe; configurable, including `default`. The default never selects Highspeed. No thinking effort is set or inherited; no model turn is submitted. |
| `capacity.kimi_usage_probe` | boolean | false | On-demand hidden TUI `/usage` probe in `<agentctl home>/kimi-usage-probe`; at most once per five minutes. |
| `review.prefer` | provider IDs | `providers` order | First active installed mappable provider other than the author. Inactive IDs are skipped. |

Claude and Codex stay mandatory. Inactive Kimi settings produce a warning; `agent: kimi` is refused until Kimi is enabled. MCP provider enums/count fields follow active providers when the server starts; restart MCP after enabling another provider. `limits set kimi=2`, `limits reserve kimi=1`, `limits release kimi` work when active. The tmux line can show `C 62% · X 18% · K 40%`.

```yaml
providers: [claude, codex, kimi]
agents:
  kimi:
    flags: []
    effort_args: []
    env: {KIMI_DISABLE_TELEMETRY: '1'}
usage:
  kimi_dir: null
  warn: {claude: 80, codex: 80, kimi: 80}
  critical: 95
  queue_hold: {kimi: 90}
capacity: {kimi_usage_probe: false}
review: {prefer: [codex, kimi, claude]}
equivalents:
  - {claude: claude-sonnet-5-5/high, codex: gpt-6.1-sol/high, kimi: k3/high, class: medium}
```

Equivalents may contain two or three active provider columns and optional `class: light|medium|strong`. Translation requires both source and target columns. The built-in table is derived from [data/model-matrix.yaml](../data/model-matrix.yaml) (one row per non-explicit task class; a test fails when the defaults and the matrix disagree). Built-in Kimi proposals are `k3-256k/low` (light), `k3/high` (medium), `k3/max` (strong); they describe a dispatch mapping, not a quality guarantee. `k3.1-pro` is used only on explicit request because it consumes about 10× the plan limit. Aliases are dynamic on the server. `display_name` and `support_efforts` in Kimi's TOML catalog determine display version and permitted effort; no medium/xhigh. A model without levels gets no forced effort. `model: default` omits `-m`; resume uses `--session ID` or `--continue` without a model override because `-m` plus session has not been verified in 2.5.0. Board versions can be explicitly supplied in `board.model_versions`; unversioned aliases never get a guessed version.

Safety is per target provider, including after `move` or equivalents translation. Claude/Codex retain their 0.17.4 safety results. Kimi forbids `-y`, `--yolo`, `--yes`, `--auto-approve`, `--auto`, `-p`, `--prompt`, including long `--flag=value` forms, `KIMI_CODE_TRUST_WORKSPACE`, and a false `KIMI_CODE_DANGEROUS_COMMAND_GUARD` in task/provider env. `default_permission_mode=auto` (Never Ask) refuses start/resume and fails doctor. `manual` (Always Ask) and `yolo` (Ask When Needed) are accepted only with `permission.dangerous_command_guard=true`; false in config or env refuses start and fails doctor. Invalid TOML is refused rather than interpreted. Agentctl never edits Kimi's config. Update checks are disabled per process; telemetry defaults off and may be explicitly overridden by `agents.kimi.env`. Task prompts, files read, command results and diffs still go to Moonshot AI.

Kimi permissions have no sandbox boundary. Doctor shows the active mode, guard and permission rules read-only. Real Kimi 2.5.0 still asks for `git status` in manual mode despite an exact allow rule; yolo with the guard runs that routine command without a dialog. `permission.dangerous_command_guard` is a separate AST guard; disabling it fails doctor. File Write does not always ask. Bash rules match the entire command string, including operators. Use exact commands; an unrestricted wildcard may also match compound commands. Add each extra argument variant as its own reviewed literal rule:

```toml
default_permission_mode = "yolo"
[permission]
dangerous_command_guard = true

[[permission.rules]]
decision = "allow"
pattern = "Bash(git status)"

[[permission.rules]]
decision = "allow"
pattern = "Bash(git diff)"

[[permission.rules]]
decision = "allow"
pattern = "Bash(git log)"

[[permission.rules]]
decision = "allow"
pattern = "Bash(npm test)"

[[permission.rules]]
decision = "allow"
pattern = "Bash(npm run build)"

[[permission.rules]]
decision = "allow"
pattern = "Bash(node --test)"
```

The probe never uses task windows, reads credentials or calls an API; trust/login is manual (doctor gives the neutral directory). Only parsed percentages and reset times are saved in `usage/kimi-plan.json`. No transcript is added to MCP/watch logs. Missing windows are n/d, including Weekly when only 5h and Monthly were observed.

Screen fixtures are from user captures of 2.5.0. Approval and question/Submit are separate panels; the editor stays visible while working. Prompt delivery uses bracketed paste, a settled screen (the composer and the lines above it read the same twice; the footer below it may rotate tips, P92) and a separate `C-m`; collapsed `[paste #N ...]` is a draft. Busy delivery defaults off because Kimi's queue footer is unverified. Passive wire supports protocol 1.5 with screen fallback and a doctor note for unknown versions. Auth/limit/overload/background patterns, queue footer, other wire interaction records and `-m` plus `--session` remain hypotheses; synthetic tests are labeled separately. Tokens come only from `usage.record`, never `token_counting.*`.

Kimi 2.5.0 effective model/effort comes from passive `llm.request.modelAlias/thinkingEffort`, recorded beside requested settings in TASK.md and status JSON. The footer can retain `high` while the effective wire effort is `low`; a wire mismatch warns. Sessions bind via `sessions/<workspace>/<session>/state.json` (session index fallback); `usage.record` supplies input/output/cache tokens and numeric `time`.

### Claude plan usage probe

The optional neutral `/usage` probe refreshes Claude plan capacity without waiting for a task's statusline:

```yaml
capacity:
  claude_usage_probe: false # opt in with true
  claude_usage_probe_interval_minutes: 15 # integer 15–10080; attempts never run more often
```

Both `capacity` and `usage` refresh on demand when enabled; this is not a background timer. Attempts (including failed/trust-blocked attempts) are serialized and rate-limited across processes. The probe uses `<agentctl home>/claude-usage-probe`, its own detached temporary tmux session, the P27 private launch script, and fixed slash-command-only argv. It never targets task windows, inherits task flags, or submits a model prompt. Hooks and statusline commands are disabled for this session. `/usage` is a local CLI command and consumes no model tokens (the captured 2.1.311 fixture reports zero input/output/cache tokens). Only `/usage` is submitted; the probe session is then terminated, including on failure.

If trust/login is required, agentctl reports a **one-time wait for Marcin**. Run `claude` manually in the printed neutral directory, complete the dialog yourself, then exit. Agentctl never answers dialogs; it also checks the idle slash-command composer again before Enter. `doctor` shows off/enabled, interval, missing reading/manual trust, and the last reading's age/staleness. Doctor itself does not run a probe.

The parser uses the real Claude Code 2.1.311 panel: `Current session` (5 h) and `Current week (all models)`, percentage used, and `Resets … (IANA timezone)`. Model-specific weeks and usage credits are excluded from these all-model windows. Unsupported reset formats remain unknown rather than guessed. A weekly panel is required before replacing a reading. Only percentages, reset timestamps and the capture timestamp are stored in `usage/claude-usage-probe.json`, exposed as `source: claude-usage-probe`. The newer of the probe and existing statusline reading wins; disabling the probe restores statusline-only reads. Old readings retain the existing `capacity.stale_minutes` marking, and expired windows are dropped. CLI layout changes or unsupported localized reset text may prevent refresh or leave reset unknown; a failed refresh retains the previous reading.

### GLM (Z.ai GLM Coding Plan)

GLM is Claude Code started through the `claude-glm` wrapper, which exports `ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic` and `ANTHROPIC_AUTH_TOKEN` (from the macOS Keychain item `neon-city-zai`) itself and then runs `claude`. agentctl reuses the whole Claude adapter (hooks, skills, subagents, prompt delivery, report contract, folder-trust handling) and changes only the launch command, the validated model list and the usage bookkeeping. Enable it in the config:

```yaml
providers: [claude, codex, glm]
limits: {claude: 3, codex: 3, glm: 2}        # glm defaults to 2; its own Z.ai limit, never the Claude account limit
# providers_config: {glm: {command: claude-glm}}   # only when the wrapper has another name/path
# providers_config: {glm: {env: {CLAUDE_CODE_AUTO_MODE_SERVER: "1"}}}   # overrides the default below
```

| Key | Type | Default | Layers | Meaning |
|---|---|---|---|---|
| `limits.glm` | positive integer, `0` or `off` | `2` | g | Cap for GLM windows (agentctl windows + reserved places + external sessions when counted); `0` = no limit, `off` = disabled. Separate from the Claude account limit. |
| `usage.glm_dir` | path | `$CLAUDE_CONFIG_DIR`, else `~/.claude` | g | Where GLM session transcripts land (the Claude Code `projects/` layout). |
| `providers_config.glm.command` | string | `claude-glm` | g | The executable that starts GLM tasks; one name or path, no arguments. |
| `providers_config.glm.env` | mapping | `{CLAUDE_CODE_AUTO_MODE_SERVER: "0"}` | g | Task environment of GLM tasks (written to the task's launch script). The default switches off Claude Code's auto-mode server check, which cannot succeed behind the Z.ai endpoint; set the key to another value to override it. `agents.glm.env` and the spec's `env` still win over it. Claude tasks never get it, and it is never written to `~/.claude/settings.json`. |

`agent: glm` accepts exactly `glm-5.3` and `glm-5.3-flash` (the models the plan documents, docs.z.ai/devpack/faq); `model: default` omits the flag. Effort works as for Claude (`--effort`, `low/medium/high/xhigh/max`). `class:` maps through the glm column of [data/model-matrix.yaml](../data/model-matrix.yaml), and `equivalents` accepts a `glm` column, so `move` and `--agent glm` translate through the table.

Isolation is a hard rule: agentctl never writes `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY` or any Z.ai secret into `~/.claude/settings.json`, the per-task settings, `TASK.md`, logs, the journal, benchmark records or the environment of `claude` tasks. `claude` tasks keep their environment unchanged; `glm` tasks get only what the wrapper does - these variables are stripped from a glm spec's `env` (with a preview warning), and their values are redacted wherever captured output is persisted. The wrapper's own environment (Keychain, `PATH`) is never read by agentctl; doctor checks only that `claude-glm` is on `PATH` and executable and that the Keychain item exists (never the secret).

**First start.** The wrapper uses its own Claude config directory, so the first glm task ever runs Claude Code's first-run onboarding: the theme picker (`❯ ✔ Dark mode …`), "Security notes … Press Enter to continue", then the folder-trust dialog. agentctl does not treat that as a failed start: the task shows `needs-input` with the line "glm first-run onboarding – finish it once in the window, F12 back to board", you get a notification, the window stays, and the folder trust, input and prompt follow by themselves once you have answered the screens (agentctl never answers them). `doctor` warns when the glm config directory has not completed onboarding; fix it once with `claude-glm` in a terminal. The banner "Auto mode is now Claude Code's default permission mode" and the warning "⚠ 1 MCP server needs authentication · run /mcp" are informational and never block the start; an auto-mode selection prompt that waits for an answer is `needs-input`.

**A failed start keeps its window.** When the agent never shows its input (timeout, an unknown screen), the window stays open (`start_failure.keep_window`, default `true`), the last ≈200 lines are saved in `<state_dir>/<task>/start-failure-screen.txt`, and the needs-attention line, `queue_list` and `peek` name that file. `queue_retry` closes the leftover window first (the capture stays) and starts a fresh one over the worktree.

Usage accounting is separate (benchmark/statistics rows show `glm`). Z.ai documents no quota endpoint or CLI quota output for the 5-hour and weekly windows (only the subscription web page), so the GLM plan is **n/d** and `usage.queue_hold` never holds glm; token accounting from the session logs works as for Claude. `usage.warn`/`usage.critical` accept a `glm` percentage like any other provider but have no plan reading to fire on. The statusLine tap of a glm window writes `usage/glm-plan.json`, never the Claude plan file.

| Key | Meaning |
|---|---|
| `read_only` | Task spec boolean: detached worktrees only; skip setup and links, install a task-scoped commit-refusing Git hook, retain a HEAD baseline for CONSULT report findings. This is a cooperative guard, not an OS sandbox. Example (a repo entry without `branch:`): see [docs/examples/spec.md](examples/spec.md#read-only-task-in-a-detached-worktree) and `agentctl spec example`. |

### 0.22.8 settings

| Key | Default | Meaning |
|---|---|---|
| `disk.min_free_start_gb` | `30` | Minimum fresh free GiB before a queued start. |
| `disk.min_free_state_gb` | `5` | Minimum fresh free GiB on each state and cache volume. |
| `queue.max_parallel_setups` | `2` | Maximum concurrent worktree/setup phases. |
| `notify.attention_after_min` | `15` | Minutes before one desktop/phone/WALL escalation. |
| `providers_config.<p>.peak` | `glm: Singapore 14:00–18:00 mon-fri` | Windows {days, from, to, tz}; IANA time zone; peak: [] disables. |
| `providers_config.<p>.peak_policy` | `hold` | hold or short_only; applies to new starts. |
| `providers_config.<p>.ready_timeout_s` | `agents.<p>.ready_timeout` (60) | Base seconds a start waits for the agent's input prompt. It scales with load1/cores (factor 1–3) up to 180 s; a larger value is kept. One more capture is taken after the deadline, and a queued start waits a second time in the same window before it fails. |
| `peak_ok` | `false` | Spec flag permitting a short_only peak start. |

## Model matrix enforcement

Since 0.27.5 the `class:` of a spec resolves through the dispatch matrix (MODEL-MATRIX v1.9 since 0.27.7, owner decision of 29.11 07:46
adopting the OpenAI recommendations): the class table of [data/model-matrix.yaml](../data/model-matrix.yaml) with the v1.9 Codex column on
top, and then your `model_matrix:` cells.

| Codex class | v1.9 cell |
| --- | --- |
| report | `gpt-6-luna/low` |
| simple, smoke | `gpt-6-luna/medium` |
| gate | `gpt-6.2-sol/low` |
| visual-compare | `gpt-6.1-terra/medium` |
| feature, bugfix (`-FIX-n`), merge, creative, review | `gpt-6.2-sol/medium` |
| hard, sim, visual, design | `gpt-6.2-sol/high` |
| escalate | `gpt-6.3-astra/high` |

Claude, Kimi and GLM keep the class table. The default equivalents table used by `move` and `--agent` stays the shipped class table.

A provider with `providers_config.<p>.enforce_matrix: true` (default for codex only) runs the matrix cell when the spec's model/effort is
outside it; `model_pin: true` keeps the order. A spec without `class:` is judged as class feature (review with `review_of`). The task name
never picks the class (CLASSNAME0342, 0.27.21: `CITY-SCREENS-SMOKE-1` ran `gpt-6-luna` as class smoke): when it suggests one
(`-REVIEW`/`-REV` → review, `-FIX`/`-HOTFIX` → bugfix, `MERGE-TRAIN`, `INTEGRATION` or `-MERGE` → merge, `PERF` or `-GATE` → gate, `-REPORT` → report,
`-SMOKE` → smoke, `-SIM` → sim, `-DESIGN` → design, `ARCH`/`AUDIT`/`MIGRATION` → escalate), the preview only warns
`the task name suggests class smoke; not applied … Set class: smoke to run its matrix cell`. The preview shows `class: feature (no class: in the spec)` and
`rewritten: codex gpt-6.1-sol/high → gpt-6.2-sol/medium (matrix)`. TASK.md keeps the order as written (`requested`) and records `model_class`
and `matrix_rewritten`; `log` shows both orders and `stats` counts `matrix_rewritten` per agent/model/effort group.

```yaml
model_matrix:            # optional: only the cells you want to change
  feature:
    codex: {model: gpt-6.2-sol, effort: medium}
  hard:
    codex: {model: gpt-6.2-sol, effort: high}
providers_config:
  codex: {enforce_matrix: true}    # default
  claude: {enforce_matrix: false}  # default
```

### Effort pin

Since 0.27.7 (owner decision of 29.11) a Codex order with effort `xhigh`, `max` or `ultra` runs as `high` unless the spec says
`effort_pin: true` with a one-line `effort_pin_reason:`. This holds for the effort of a spec, a default and a `model_matrix` cell alike.
The preview shows `rewritten: codex effort xhigh → high (no effort_pin)` or `effort_pin: codex effort xhigh kept: <reason>`. `effort_pin`
without a reason is an error, and so is a pinned `ultra` (Codex accepts up to `xhigh`). Effort `low` is accepted (v1.9 runs report and gate
at low). Claude, Kimi and GLM keep their efforts.

```yaml
---
task: ACTL-PROOF
agent: codex
class: hard
effort: xhigh
effort_pin: true
effort_pin_reason: proof search across the whole scheduler
---
```

### Speed guard (Codex)

Since 0.27.7 (owner decision of 29.11 07:46: speed must be Standard) every Codex task starts at Standard speed. Codex 0.167–0.172 has
three speeds: Standard (the default service tier), Fast (`service_tier = "fast"`, request value `priority`; the model catalog makes it
the default of some models, e.g. gpt-6.2-astra and gpt-6.1-terra) and Ultrafast. agentctl appends the CLI's own overrides to every Codex
launch and resume, after `agents.codex.flags`, so a user flag cannot switch Fast back on:

```sh
codex … -c service_tier="default" -c features.fast_mode=false -c features.ultrafast_mode=false
```

(`-c features.<name>=false` is what `codex --disable <name>` does; on Codex 0.172 `codex features list` then shows `fast_mode` and
`ultrafast_mode` as `false`.) The speed of each live Codex task is read from its footer (status line: `gpt-6.2-astra high · fast`,
`Fast mode`, `Ultrafast`) and from its session log (`service_tier` of the last turn: `priority`/`fast` → fast, null/`default` → standard).
A speed outside `providers_config.codex.allowed_speeds` (default `[standard]`):

- makes the task `needs-attention` with the hint `speed fast, expected standard`;
- holds every further Codex start on that host (new, resume, queue: `wstrzymane: codex speed fast w <task> na <host>, …`) until a Codex
  task there reads Standard again; `agentctl speed` lists the holds and `agentctl speed --clear <host>` lifts one by hand.

`status` shows the speed next to the model (`codex/gpt-6.2-sol/medium [standard]`), TASK.md and the history keep the last reading
(`speed`), and `stats` gets a SPEED column (`standard 4, fast 1`). Every Codex task prompt also starts with the prompt gate
(`providers_config.codex.prompt_preamble`): ``Run on the default Codex service tier only. If the Codex footer shows another tier, stop and report `Werdykt: BLOCKED – speed <tier>`.`` To make your interactive Codex sessions Standard too, put this in `~/.codex/config.toml` (macOS, Linux, WSL) or
`%USERPROFILE%\.codex\config.toml` (Windows); `service_tier` belongs above the first `[table]`, and the two keys go into an existing
`[features]` table if you have one:

```toml
service_tier = "default"

[features]
fast_mode = false
ultrafast_mode = false
```

```yaml
providers_config:
  codex:
    allowed_speeds: [standard]   # default; [standard, fast] stops forcing and flagging Fast
```

### Banned models

Since 0.27.6 `providers_config.<p>.banned_models` lists model-ID globs that never run (`*` any run of characters, `?` one character,
case-insensitive). The 0.27.6 default banned the gpt-6.2 line for Codex; the owner revoked that on 29.11 07:46, so since 0.27.7 no
provider banned anything by default. Since 0.27.18 (owner decision 14.12) Codex bans `gpt-6-astra`, `gpt-6.1-astra` and
`gpt-6.2-astra` by default: of the Astra models only `gpt-6.3-astra` (the escalate cell, explicit-only) runs; a configured
`banned_models` list replaces this default. A spec, a configured default, `resume` of an older task or a `move` translation that lands on a
banned model runs the matrix cell of its class instead (feature when the class has no cell for the provider), even with `model_pin: true` or
`enforce_matrix: false`. The preview shows `rewritten: codex X → Y (banned)`; TASK.md keeps the order as written (`requested`) and records
`banned_rewritten: <glob>`, and `stats --json` counts `banned_rewritten` per group. Every launch checks the ban again and refuses a banned
model. A `model_matrix` cell that names a banned model is a config error; `banned_models: []` bans nothing (also lifting the Codex Astra default).

```yaml
providers_config:
  codex:
    banned_models: ["gpt-5.6-*"]   # example: never run the old gpt-5.6 line
```

