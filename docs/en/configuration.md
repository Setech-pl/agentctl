# Configuration reference

Order: global config → first repository's .agentctl.yaml → spec. Global home is AGENTCTL_HOME, else ~/.agentctl. Unknown keys are errors; MCP config instead warns and drops invalid permissions. Watch/MCP reload valid edits; invalid edits retain the previous config and warn. Restart MCP after providers change.

`env` merges by key. `links` merges by `from`. A `setup` command list replaces inherited commands and `[]` disables them. Each repo uses `repos[].setup` or its own project setup. Global and top-level commands apply to the first repo. Paths expand `~` and `{task}/{TASK}/{cache}`. MCP accepts a source-only `setup` mapping and rejects shell commands in submitted specs.

Types/defaults below are cross-checked with [config.ts](../../src/core/config.ts), [spec.ts](../../src/core/spec.ts) and adapters. g/p/s = global/project/spec. Compact legacy rows sometimes state default/type in their meaning. Exact regex defaults: [shared adapters](../../src/core/providers/settings.ts), [Kimi](../../src/core/providers/kimi-settings.ts), and [detailed reference](../configuration.md). Report mapping uses path OR paths plus settle_s/clean_worktree_cache; readiness still requires the current attempt. No owner-specific capacities are implied.

## Hosts

`hosts.<name>` configures SSH, remote clones, providers, environment and optional provider caps. A spec with `host: <name>` runs remotely and mirrors its report locally. See [Hosts](hosts.md) for the complete config, limits, recovery and PC example.

| Key | Type / default / layers | Meaning |
|---|---|---|
| `hosts` | mapping · `{}` · g | Named SSH hosts: ssh, port, identity_file, work_dir, repos, providers, limits, env. [Full host configuration](hosts.md). |
| `perf` | mapping · 30m, 2048 MiB · g | Exclusive host wait and artifact size limit. |
| `placement` | mapping · local · g | Automatic host placement, preference, failover and chat/cohort overrides. |
| `host` | name · none · s | Execute this task on a configured host; keep the local report mirror and account plus host limits. |
| `on_pass` | cohort or pattern · unset · s | Wait for the matching integration PASS. |
| `at` | HH:MM · unset · s | Next daily local-time boundary for the order. |
| `start_after` | ISO timestamp · unset · s | Earliest eligible perf start. |
| `results` | relative path · unset · s | Perf result directory to copy back to the Mac. |
| `artifacts` | list · [] · s | Perf inputs from Mac build directories. |
| `reuse_worktree` | task ID · unset · s | Reuse a closed task’s registered worktree on its own host. |
| `base_task` | task ID · unset · s | Use another task’s output or branch as the worktree base. |

## Layers and instance

| Key | Type / default / layers | Meaning |
|---|---|---|
| `worktree_root` | path · none · g p | Directory for new worktrees: `<worktree_root>/<repo-name>-<task>`. Without it every `repos[]` entry needs its own `worktree`. |
| `worktrees` | mapping · none · g p | Worktree root and optional external mount point. |
| `worktrees.root` | path · none · g p | Mapping form of `worktree_root`. Use one form per config file. |
| `worktrees.mount` | path · inferred for `/Volumes/<name>` and `/mnt/<name>` · g p | Mount point that contains the root. Set it for other external mount locations. A missing mount blocks the start and `status` reports the volume as unavailable. |
| `links` | list · `[]` · g p s | Symlinks created in the first worktree. |
| `links[].from` | path · required · g p s | Where the link goes, relative to the first worktree. A glob links every match. |
| `links[].to` | path · required · g p s | What it points at. Must exist. `from` and `to` ending in `/*` make one link per entry of the directory. |
| `env` | mapping · `{}` · g p s | Environment variables of the tmux window (strings, numbers or booleans). |
| `report` | path or list · `{cache}/{task}/{TASK}.md` · g p s | Where the agent writes its report. Used by `status`, `pull` and the notifications. A list: the first entry is the canonical path, the others are places to look (paths and globs `*`, `?`, `**`; absolute, `~/` or relative to the worktree; `{task}` and `{TASK}` work), e.g. `[~/workspace/cache/{task}/{TASK}.md, docs/reports/*{task}*.md, docs/reports/*{TASK}*.md]`. Fresh alternatives bearing the task ID become candidate flags (see [Report detection](../details.md#report-detection)); copying requires explicit `report --from` / `report_from`. |
| `setup` | list of strings · `[]` · g p s | Shell commands run after `git worktree add` and before the links; a failing command stops `new`. Every repository runs its own setup in its own worktree: `repos[].setup` in the spec, else the `setup` of that repository's `.agentctl.yaml`. The top-level spec `setup` and the global one belong to the first repository only (compatible with single-repo specs). The preview lists them per repository (`backend 1/1, client 1/1`). MCP specs can name a clone source. Shell commands come from project or global config. |
| `setup.commands` | list of strings · inherited · g p s | Mapping form of the setup list. `[]` disables commands, including an implicit `npm ci`. CLI, global and project YAML can supply commands. |
| `setup.from_task` | task ID · none · s | `link-from` is an alias. Try a copy-on-write `node_modules` clone from a matching repository in this local task. |
| `setup.node_modules` | `clone` or `off` · `off` · g p | Reuse compatible npm installs from `<AGENTCTL_HOME>/nm-store` on the same filesystem. The repository can override the global mode. |
| `close` | mapping · `{}` · g p | Settings applied after closing a task. |
| `close.cleanup` | list of relative paths or globs · `[]` · g p | Delete matching Git-ignored output after closing the task, using `gc.delete_mode`. Globs match within one path component. A project list replaces the global one. |
| `defaults` | mapping · `{}` · g p | Values for a spec that leaves them out: `agent`, `model`, `effort`. |
| `defaults.agent` | active provider · none · g p | Agent when the spec has no `agent`. |
| `defaults.model` | string · `default` · g p | Model when the spec has none. `default` passes no model flag. |
| `defaults.effort` | `low` `medium` `high` `xhigh` `max` · `high` · g p | Effort when the spec has none. |
| `defaults.remote_control` | boolean · `false` · g p | `true`: Claude tasks start with Remote Control (see the spec key `remote_control`) unless the spec says `remote_control: false`. A Codex task is not affected. |
| `providers` | global · `[claude, codex]` | Active providers in order; both claude and codex are required, without duplicates. |
| `providers_config` | mapping · `{}` · g | Per-provider launch overrides: `providers_config.glm.command` and `providers_config.glm.env` (see [GLM](providers.md#glm-coding-plan-zai)). |
| `providers_config.glm.command` | string · `claude-glm` · g | The executable that starts GLM tasks (one name or path, no arguments). |
| `providers_config.glm.env` | mapping · `{CLAUDE_CODE_AUTO_MODE_SERVER: "0"}` · g | Environment of every GLM task, added to the built-in default; a key you set wins over the default. The Z.ai endpoint and token (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`) are refused: they come only from the wrapper. |
| `providers_config.agy.models.neon` | boolean · `false` · g | Gemini 4 Neon cells of the matrix (feature/review medium, hard/escalate high). They take over only when `agentctl doctor` saw Neon in `agy models`; otherwise the Hydrogen cells run (see [agy](providers.md#google-antigravity-cli-agy)). |
| `providers_config.<p>.enforce_matrix` | boolean · `true` for codex and agy, else `false` · g | Rewrite a spec outside the matrix cell of its class (`class:`; without it feature, or review with `review_of`; the task name only adds a preview warning) to that cell; the preview shows `rewritten: X → Y (matrix)`. |
| `providers_config.<p>.banned_models` | list of globs · codex `[gpt-6-astra, gpt-6.1-astra, gpt-6.2-astra]`, others `[]` (0.27.18: of the Codex Astra models only gpt-6.3-astra runs) · g | Model IDs that never run (`*`, `?`); a configured list replaces the default (`[]` lifts the Astra ban). A banned model is replaced by the matrix cell of the class (feature when the class has none) even with `model_pin: true` or `enforce_matrix: false`; the preview shows `rewritten: X → Y (banned)`, `resume` and `move` replace it too, and every launch refuses it. `[]` bans nothing. A `model_matrix` cell that names a banned model is a config error. |
| `providers_config.<p>.allowed_speeds` | list · `[standard]` for codex · g | Speeds a task may run at. Codex starts with `-c service_tier="default" -c features.fast_mode=false -c features.ultrafast_mode=false`; a Fast/Ultrafast reading (only the real Codex footer row, `<model> <effort> · <speed>`, or the session log `service_tier`; never prompt, preamble or agent text) makes the task needs-attention (`speed fast, expected standard`) and holds Codex starts on that host until a Standard reading (`agentctl speed`). See [speed guard](../configuration.md#speed-guard-codex). |
| `providers_config.<p>.prompt_preamble` | string · codex: the speed gate · g | Paragraph before every task prompt of the provider (above `Model: …`). Codex default: ``Run on the default Codex service tier only. If the Codex footer shows another tier, stop and report `Werdykt: BLOCKED – speed <tier>`.``; `""` switches it off. |
| `providers_config.codex.hooks` | boolean · `false` · g | Wire Codex hooks (SessionStart, UserPromptSubmit, PermissionRequest, Stop) with one stable command; they run after you trust it once in Codex `/hooks` (no trust bypass); `doctor` shows `trustStatus`. |
| `model_matrix` | mapping · MODEL-MATRIX v1.9 · g | `{<class>: {<provider>: {model, effort}}}` over the dispatch matrix. v1.9 Codex: report `gpt-6-luna/low`; simple/smoke `gpt-6-luna/medium`; gate `gpt-6.2-sol/low`; visual-compare `gpt-6.1-terra/medium`; feature/bugfix/merge/creative/review `gpt-6.2-sol/medium`; hard/sim/visual/design `gpt-6.2-sol/high`; escalate `gpt-6.3-astra/high` (explicit-only; 0.27.18, before `gpt-6.2-astra/high`). |
| `start_failure` | mapping · `{keep_window: true}` · g | What a start that did not reach the agent's input leaves behind. |
| `start_failure.keep_window` | boolean · `true` · g | `true`: the window of a failed start (the agent never showed its input) stays open for diagnosis, and its last screen is saved in `<state_dir>/<task>/start-failure-screen.txt` either way. `queue_retry` closes the leftover window first. `false`: the window is closed at once (the capture stays), so it cannot hold a provider slot. A window that waits for you (folder trust, first-run onboarding) is never closed. |
| `launch` | mapping · `{grace_s: 120}` · g | Automatic recovery of an exited agent window. |
| `launch.grace_s` | nonnegative seconds · `120` · g | Watch retries once after an exit before prompt confirmation or within this interval. |
| `cache` | path · ~/Projects/cache · g | Directory with one folder per task, `<cache>/<task>/`: the only place the agents write to (reports). |
| `state_dir` | path · `<config dir>/tasks` · g | agentctl's own state per task (`TASK.md`, `setup.log`, `event.json`, `notified.json`), out of the agents' reach. Closed tasks are archived next to it, in `archive/`. |
| `tmux` | mapping · socket unset · g | Optional dedicated tmux server. |
| `tmux.socket` | string · unset · g | Server name passed to `tmux -L` for every invocation; letters, digits, `_` and `-`. Default: existing server selection. Doctor checks server/session AGENTCTL_HOME. |
| `session` | string · `agentctl` · g | Name of the tmux session. Letters, digits, `_` and `-`. |
| `ui` | mapping · `{}` · g | Instance labels for the board, tmux status-left and board/watch terminal titles. |
| `ui.instance_name` | string · automatic · g | Override `agentctl` (prod) or `agentctl-dev` (doctor/version dev detection). 1–64 letters/digits/spaces/dots/underscores/hyphens. Applied at board/watch/status-bar startup; restart those views after changing it. |
| `equivalents` | list · `[]` · g | Extra equivalents for active providers, e.g. `{claude: "opus/medium", codex: "gpt-6-astra/low", kimi: "kimi-for-coding/high"}`, consulted before the built-in table. Each provider column is `model/effort`. |
| `mirror_dir` | path · none (off) · g | `status` and `pull` copy reports and `status.json` there. |
| `preview` | mapping · `{ttl_s: 600}` · g | MCP preview token lifetime and argument identity. |
| `preview.ttl_s` | positive seconds · `600` · g | Lifetime measured from preview creation; responses include TTL and expiry. A GC plan from `gc_preview` and its `gc` token live at least 3600 s (GCPLAN0342); the scope is checked again at apply. Canonical YAML key order/formatting and trailing prompt whitespace are ignored. Read tools and unrelated starts do not invalidate previews. Destructive target changes still require a fresh preview; refusals identify TTL, changed fields, session or invalidation. |
| `delivery_confirm_s` | seconds · `60` · g | Watch deadline for uncertain prompt delivery; positive number. Start/send succeeds with a warning while checking; no evidence by the deadline produces needs-attention. |
| `AGENTCTL_HOME` | — | Directory of the global config instead of `~/.agentctl`. |
| `CODEX_HOME` | — | Where agentctl looks for the `notify` command of Codex's own `config.toml`, to forward to it (default `~/.codex`; a spec's `env` may set it). |
| `guide` | mapping (global), path (project) · `{lang: en}` globally · g, p | Global guide settings; project `.agentctl.yaml` uses `guide: docs/agent-dispatch.md` (repository-relative or `~/…`) as a trusted project overlay. A missing file warns in guide and doctor, and does not fail an order. |
| `guide.lang` | en or pl · en · g | Default language for CLI, MCP and manager shared guide. |

## Spec and review

| Key | Type / default / layers | Meaning |
|---|---|---|
| `wall` | mapping · see below · g | WALL: the message board of your chats and agents (channels, chats, subscriptions, ref roots). |
| `task` | string · required · s | Task ID: uppercase letters, digits, `-`, `_`, starting with a letter, up to 40 characters (`NC-42`). The window is the lowercase ID. |
| `agent` | active claude/codex/kimi/glm/agy · `defaults.agent` · s | Agent that runs the task. Required unless a `defaults.agent` is set. |
| `class` | one of the matrix classes · none · s | Task class from [data/model-matrix.yaml](../../data/model-matrix.yaml) (`report`, `simple`, `gate`, `smoke`, `feature`, `bugfix`, `review`, `merge`, `hard`, `sim`, `visual`, `visual-compare`, `design`, `creative`, `escalate`): with `agent`, the model and effort come from the matrix, before configured defaults. An explicit `model`/`effort` wins, with a preview warning when it contradicts the matrix. An unknown class is an error listing the classes; a class whose cell is `none` refuses that agent. Aliases: `architecture`, `migration`, `audit` → `escalate`. Without `class:` the task name decides; the words ARCH, ARCHITECTURE, AUDIT, MIGRATION, MIGRATE, ESCALATE give `escalate`. When the matrix rewrites an ordered model that is the cell of another class (gpt-6.3-astra: escalate), the preview says `use class: escalate or model_pin: true`. `agentctl equivalents` (MCP `equivalents`) lists the cells dispatch runs per class. |
| `model_pin` | boolean · `false` · s | Keep `model`/`effort` outside the model matrix of an enforcing provider (codex by default); see [model matrix enforcement](../configuration.md#model-matrix-enforcement). |
| `pin_reason` | text · none · s | One line (at most 200 characters) why `model_pin: true` keeps this model outside the matrix (0.27.9); shown in the preview. Needs `model_pin: true`; a banned model is replaced all the same. |
| `effort_pin` | boolean · `false` · s | With `effort_pin_reason`: keep a Codex effort above high (`xhigh`, `max`); otherwise `xhigh`/`max`/`ultra` run as `high` and the preview says `rewritten: codex effort xhigh → high (no effort_pin)`. See [effort pin](../configuration.md#effort-pin). |
| `effort_pin_reason` | string · — · s | One line (≤ 200 characters) why the task needs more than high; required with `effort_pin: true`. |
| `model` | string · `defaults.model`, else `default` · s | Model name passed to the agent. `default`: no model flag. |
| `effort` | `low` `medium` `high` `xhigh` `max` · `defaults.effort`, else `high` · s | Effort level. Codex has no `max`. |
| `repos` | list · required · s | At least one repository. The agent starts in the worktree of the first one. |
| `repos[].path` | path · required · s | The existing checkout. |
| `repos[].worktree` | path · `<worktree_root>/<repo>-<task>` · s | Where the new worktree goes. Must differ from `path`. |
| `repos[].setup` | list of strings · none · s | Shell commands for this repository's own worktree (see `setup`). The chat cannot send it. |
| `repos[].base` | git ref · none · s | Start point of the worktree. |
| `repos[].base_task` | task ID · unset · s | Resolve one repository’s base from the named task. |
| `repos[].branch` | string · none · s | Branch to create (or reuse). Without it the worktree is detached. |
| `review_of` | task ID or list · none · s | The task(s) under review. For every listed task the reviewer must use another agent or another model than its author; the preview warns when the reviewer shares the author's provider. The first ID is the primary reviewed task. |
| `review.mode` | `readonly-on-author` · own checkout · s | Use a stopped local author's worktree, with separate report and evidence under `cache`. Requires exactly one `review_of`. |
| `merge_base_check` | `warn`, `block`, `candidate` · unset · s | Compare against local `main`/`master` before launch. `warn` records a note. `block` waits for an update. `candidate` uses a separate `review/<TASK>` branch and blocks on conflicts. |
| `keep_cache` | boolean · `false` · s | Keep all task cache entries during gc. Default cache deletion is off; include_cache: true / --include-cache requires explicit owner confirmation. Report persist/artifacts/refs also protect entries. |
| `remote_control` | boolean · `false` · s | `true` (Claude only): the agent starts with `claude --remote-control <TASK>`, so the task shows up as a session named after it in the Claude app (Code) and can be answered from the phone. It goes with `--settings` (the event hooks), `--model` and `--effort`: it is an interactive session, not the server mode `claude remote-control`. The first start asks in the window once to "Enable Remote Control" (agentctl does not answer it, like the folder trust). A `needs-input` notification to the phone then says where to answer. `remote_control: true` on a Codex task is an error. Needs a claude.ai login (Pro, Max, Team, Enterprise), not an API key. |
| `pin` | boolean · `false` · s | `true`: never move the task to the other provider, by `--agent` or by a limit. |
| `after` | task ID or list · none · s | Complete reports and accepted first-line verdicts. Missing verdict waits while author is live or report settling; rejection blocks. Corrected accepted reports auto-unblock next watch tick. Unknown tasks/cycles fail. |
| `after_verdict` | non-empty verdict list · `[PASS, PARTIAL]` · s | Non-empty accepted list; requires after. Default PASS/PARTIAL with first-line aliases PASS with findings and GO. |
| `touches` | glob or list of globs · none · s | Files the task will change. `queue` and `new` warn (and ask y/N) when an active task of the same repository already changes matching files. |
| `integration` | boolean · false · s | Suppress overlap warnings with a note; other tasks compare the spec base and exclude imported merges. |
| `owner` | chat name · inferred · s | Fallback owner for chat quota accounting. Accepts a chat name, `chat:<name>`, or `default`. |
| `cohort` | name · none · s | The cohort of the task: letters, digits, `-`, `_` and `.` (at most 40 characters), compared without regard to case and shown as it was first written. The cohort is made by its first task; its file is `<config dir>/cohorts/<name>.json`. Without the key the task belongs to no cohort (there is no default one). `new --cohort` and `queue --cohort` override it for the whole file. See [cohorts](../details.md#cohorts). |
| `weight` | `normal` or `heavy` · `normal` · s | Heavy tasks share the queue cap across providers; starting tasks and live task windows count, including report-ready. Immediate new is outside queue admission. |
| `priority` | `high` or `normal` · `normal` · s | Queue order: `high` tasks start before every `normal` one (first come, first served inside each class). `new` ignores it. |
| `report.settle_s` | — | 30 seconds without report changes after an ended agent turn. Set with mapping syntax below. Zero disables the settling delay, not attempt checks. |
| `report.path` | — | Canonical path in mapping syntax, compatible with legacy report: path. |
| `report.paths` | — | Canonical first path and detection alternatives in mapping syntax, compatible with legacy report: [paths]. |
| `cohorts` | mapping · none · g | Per cohort name: standing prompt text (below). |
| `cohorts.<name>.preamble` / `.report_template` | string · none · g | Paragraph above the `Model: …` header / text before the report protocol of every task prompt in the cohort. The preview shows the spec's own prompt size. |
| `cohort.done_grace_s` | `300` | Wait after the last observed membership or task-state change before announcing all reports ready. Adding work cancels the pending completion; persisted across watcher restarts. `0` restores immediate notices. |
| `review` | disabled · global, project, spec | Automatic review settings. In a spec: `auto`, `false`, or `{agent, model, effort, prompt_template}`. |
| `review.default` | `false` · global, project | `auto` schedules a review after a complete author report. Explicit spec `false` disables it. |
| `review.agent` | other provider · global, project, spec | Explicit reviewer provider. Prefer a different installed provider; if unavailable or unmapped, use a different configured model on the author provider. |
| `review.model` | equivalents · global, project, spec | Reviewer model; no guessed models. A same-provider reviewer must use another model. |
| `review.effort` | equivalents · global, project, spec | Reviewer effort, validated against the selected provider. |
| `review.template` | built-in · global, project | Path to a review prompt. Alias of `prompt_template`; relative paths use the author repository. Default example: [review-template.md](../examples/review-template.md). |
| `review.prompt_template` | built-in · global, project, spec | Template path. Placeholders: `{task}`, `{report}`, `{delta}`. |
| `review.rerun` | `false` · global, project, spec | A new author report schedules `TASK-REV2`, then `REV3`, etc.; the previous scheduled review SHA becomes the next delta base. |
| `review.prefer` | provider IDs · `providers` order | First active installed mappable provider other than the author. Inactive IDs are skipped. |
| `read_only` | — | Task spec boolean: detached worktrees only; skip setup and links, install a task-scoped commit-refusing Git hook, retain a HEAD baseline for CONSULT report findings. This is a cooperative guard, not an OS sandbox. Example (a repo entry without `branch:`): [docs/examples/spec.md](../examples/spec.md#read-only-task-in-a-detached-worktree), `agentctl spec example`. |
| `report.clean_worktree_cache` | boolean · true · g | Remove eligible per-worktree .cache after a current sentinel report settles and its turn ends; shared checkouts, escaping symlinks and reports inside cache are protected. Does not remove node_modules. |

## Providers and limits

| Key | Type / default / layers | Meaning |
|---|---|---|
| `limits` | mapping · none · g | Most simultaneous windows per provider. |
| `limits.claude` | positive integer, `0` or `off` · unlimited · g | Cap for Claude windows (agentctl windows + reserved places + external sessions when counted). `agentctl limits set claude=3` changes it. `0` means no limit (kept for compatibility); `off` disables the provider: no Claude window starts. |
| `limits.codex` | positive integer, `0` or `off` · unlimited · g | Cap for Codex windows. `0` = no limit, `off` = disabled. |
| `limits.heavy` | positive integer · `1` · g | Maximum queued heavy tasks running or starting across providers; previews explain waits. |
| `limits.count_report_ready` | boolean · `false` · g | Idle windows with a complete report do not occupy provider slots by default. Capacity/limits separate working windows and reports awaiting collection. A follow-up counts again; send warns and refuses to resume it when the provider is full. |
| `limits.report_ready_grace_m` | number (minutes) or `off` · `30` · g | An alive window whose report is complete stops counting against provider and host limits when its report is pulled (at once) or this many minutes after the report was written, whatever its screen shows; an idle report-ready window is released at once as before. The window, worktree and report stay. Status, board and limits show "report-ready (not counted)". `off` keeps the 0.27.17 rule; `count_report_ready: true` counts every window until close. |
| `limits.count_external` | boolean · `false` · g | Terminal sessions of active providers (`claude`, `codex`, `kimi` when enabled) outside the windows of agentctl (found with `ps`, not MCP servers, headless runs or agentctl itself) count against the limit and show as "external" in `agentctl limits`. Places for agents you start by hand can also be held with `agentctl limits reserve`. |
| `agents` | mapping · see below · g | Settings per provider: `agents.claude`, `agents.codex`, `agents.kimi` (when enabled). |
| `usage` | mapping · see below · g | Token usage and plan limits: thresholds, queue hold, tmux status line, where the agents keep their logs. |
| `usage.warn` | percentage or mapping · `80` · g | From this percentage of a plan window `watch` sends one notification per window and reset. |
| `usage.critical` | percentage or mapping · `95` · g | The same, louder; not below `warn`. |
| `usage.queue_hold` | percentage, mapping or `false` · `false` · g · The queue does not start a task of a provider whose plan is above this percentage (in any window); `queue list` says so. `false`: the plan never holds the queue. Request through MCP `set_limits` `queue_hold` or apply from the owner CLI `agentctl limits set queue_hold=90 · off | queue_hold.<provider>=N`; a running watch applies it from its next tick. |
| `usage.status_line` | boolean · `true` · g | The plan percentages (`C 62% · X 18%`) in the tmux status line of the agentctl session. |
| `usage.claude_tap` | boolean · `true` · g | `new` sets the `statusLine` of a Claude window to `agentctl usage-tap`, which records the plan limits that Claude gives only to a statusLine and passes your own statusLine on. `false`: Claude's limits are n/d. |
| `usage.claude_dir` | path · `$CLAUDE_CONFIG_DIR`, else `~/.claude` · g | Where Claude Code keeps `projects/` (the transcripts). |
| `usage.codex_dir` | path · `$CODEX_HOME`, else `~/.codex` · g | Where Codex keeps `sessions/`. |
| `usage.glm_dir` | path · `$CLAUDE_CONFIG_DIR`, else `~/.claude` · g | Transcript root: explicit usage.glm_dir, else process CLAUDE_CONFIG_DIR, else ~/.claude. Set to the wrapper directory for separate accounting; onboarding discovery separately inspects the wrapper. |
| `usage.agy_dir` | path · `~/.gemini/antigravity-cli` · g | agy data root: process logs (`log/`) bind a task to its conversation, `brain/<id>/.system_generated/logs/transcript.jsonl` gives tokens. Read only. |
| `agents.<agent>.flags` | list of strings · `[]` · g | Extra flags appended to the agent command line. |
| `agents.<agent>.effort_args` | list of strings · claude `['--effort', '{effort}']`, codex `['-c', 'model_reasoning_effort={effort}']` · g | Flags that carry the effort; `{effort}` is replaced. `[]` passes nothing. |
| `agents.<agent>.ready_pattern` | regex · see below · g | The agent shows its input box. |
| `agents.<agent>.ready_timeout` | seconds · `60` · g | How long `new` waits for `ready_pattern` (base value; `providers_config.<p>.ready_timeout_s` overrides it, and both scale with load1/cores up to 180 s). |
| `agents.<agent>.trust_pattern` | regex · see below · g | The agent shows its folder-trust dialog. agentctl never answers it. |
| `agents.<agent>.dialog_pattern` | regex · claude and glm: the first-run onboarding screens (see below), codex `'Update available\|Skip until next version'` · g | Another startup dialog a human must answer (the Codex "Update available" modal, Claude Code's first-run onboarding: theme picker, "Security notes … Press Enter to continue", login choice): `new` stops at it at once as needs-input (with a clear line and a notification, the window stays) instead of failing after `ready_timeout`; once you have answered it, watch carries on with folder trust, the input and the prompt. agentctl never answers it. Codex task windows also start with `-c check_for_update_on_startup=false`, so a current Codex does not show the modal at all. |
| `agents.<agent>.trust_timeout` | seconds · `600` · g | How long `new` waits for you to answer the trust dialog. |
| `agents.<agent>.working_pattern` | regex · see below · g | A turn is running, including Claude 2.1.x spinner progress. The spinner frame `✳` is not in the pattern: it counts only as a spinner line (word, `…`, a bracket that starts with the elapsed time) right above the input box, never in the transcript, whatever the pattern says. |
| `agents.<agent>.delivery_pattern` | regex · see below · g | New adapter assistant output acknowledges a submitted prompt; input drafts never count. |
| `agents.<agent>.interrupt_key` | tmux key name · `Escape` · g | Key sent by `agentctl interrupt`. |
| `agents.<agent>.footer_patterns` | list of regexes · see below · g | Lines of TUI chrome that `status` and `peek` skip. |
| `agents.<agent>.question_pattern` | regex · see below · g | The agent asks you something and waits (state `needs-input`). |
| `agents.<agent>.async_question_pattern` | regex · see below · g | An asynchronous question the agent is not waiting on while it works (Codex's collapsed "? N question · … to answer"); `needs-input` only once the agent is no longer working. |
| `agents.<agent>.limit_patterns` | list of regexes · see below · g | The usage limit is used up (state `limited`). A message has to open its line, so a diff or a quoted sentence is not taken for one. |
| `agents.<agent>.background_patterns` | list of regexes · see below · g | The agent waits for its own shells or monitors (state `background`). |
| `capacity` | mapping · see below · g | Dispatcher capacity settings. |
| `capacity.load_threshold` | positive number · 3 × logical CPUs for alerts · g | Watch emits machine-load-high and machine-load-recovered on 1-minute load crossings. Queue admission uses the explicit threshold when `queue.hold_on_load: true` is set. |
| `capacity.snapshot` | boolean · true · g | Add both providers' capacity to new and queue responses. |
| `capacity.stale_minutes` | integer 1–10080 · 30 · g | Reading age that sets stale; emits one event per reading while that provider has active task windows. |
| `capacity.sample_limit` | integer 2–10000 · 2048 · g | Maximum combined provider samples in `usage-samples.jsonl` (under 10 MB even at maximum). Each distinct usage reading is sampled; repeated timestamps do not create samples. |
| `capacity.thresholds` | percentage list · `[80, 95]` · g | Up to 20 thresholds applied to each provider window. Crossings and reset events are deduplicated per provider, window and reset boundary. `usage.warn`/`critical` independently control desktop/phone warnings. |
| `capacity.codex_refresh` | boolean · true · g | For capacity, query Codex app-server account/rateLimits/read (3 s deadline), without a thread or agent turn. False uses existing session readings only. Failure retains the original timestamp and provenance of the last known reading. |
| `overload` | — | Technical recovery of provider overload; independent of usage limits. |
| `overload.auto_retry` | — | `true`; retry only at a visible idle prompt with no draft or background work. |
| `overload.retry_after` | — | `300` seconds between attempts; recheck busy windows next watch tick. |
| `overload.max_retries` | — | `3`; then keep overloaded and notify “wymaga uwagi”. Attempts persist and are journaled. |
| `overload.message` | — | `kontynuuj`; submitted as a prompt, never a command. |
| `agents.<agent>.overload_patterns` | — | Adapter-specific regexes matched only against the last non-chrome error element, outside fenced code. Claude: ⎿ API Error: 529 or ⎿ Overloaded directly below a ⏺ block (not tool output or intervening prose); Codex: ■ Selected model is at capacity. Mentions, test output and stale errors do not match. `[]` disables screen overload detection for this adapter. |
| `overload.give_up_after` | — | 1800 seconds from the start of an overload episode, including time when retry is unsafe. Independent of max_retries. Brief working/waiting does not reset it; watcher restarts preserve it. Completion/report clears it. |
| `overload.reset_after_s` | — | 600 seconds of continuous working without another overload before clearing the episode. Waiting/background/question interrupts the recovery timer. |
| `limited` | see below · global | Recovery of windows stopped at a provider usage limit; never changes provider or model. |
| `limited.auto_resume` | `true` · global | Send `limited.message` after confirmed recovery at an idle, empty composer. |
| `limited.resume_above_percent` | `5` · global | Remaining percentage must be strictly above this threshold (0–<100), from a fresh reading since the episode; a known elapsed reset also permits recovery. Unknown/stale readings do not imply recovery. |
| `limited.message` | `kontynuuj` · global | Recovery message. Uses overload retry delay, maximum attempts, give-up interval and sustained recovery duration. |
| `agents.<agent>.accepts_busy_prompt` | `true` · global | Claude/Codex accept follow-ups while working. Set `false` for an adapter that needs idle; messages remain in a durable FIFO, visible in status/peek. |
| `agents.<agent>.env` | Global · `{}` | Per-provider environment; task env overrides it. Kimi telemetry is disabled by default; trust bypass and disabled dangerous-command guard are rejected. |
| `agents.<agent>.approval_pattern` | Global · Adapter default | Separate approval dialog regex; Kimi approvals and question Submit are distinct panels. |
| `agents.kimi` | mapping · adapter defaults | Interactive Kimi settings; registered always, active only in `providers`. |
| `limits.kimi` | positive integer · unlimited | Simultaneous Kimi task windows, reservations and optional external sessions. |
| `usage.kimi_dir` | path/null · `$KIMI_CODE_HOME`, else `~/.kimi-code` | Legacy Kimi home fallback. `agents.kimi.env.KIMI_CODE_HOME` takes precedence, then this explicit setting, then process `KIMI_CODE_HOME`, then `~/.kimi-code`. Task windows, doctor and passive reads share this resolver. Only config.toml and candidate session logs are read. |
| `capacity.kimi_usage_probe_model` | string · `k3` | Model alias for the slash-command-only probe; configurable, including `default`. The default never selects Highspeed. No thinking effort is set or inherited; no model turn is submitted. |
| `capacity.kimi_usage_probe` | boolean · false | On-demand hidden TUI `/usage` probe in `<agentctl home>/kimi-usage-probe`; at most once per five minutes. |
| `limits.glm` | positive integer, `0` or `off` · `2` · g | Cap for GLM windows (agentctl windows + reserved places + external sessions when counted); `0` = no limit, `off` = disabled. Separate from the Claude account limit. |
| `limits.agy` | positive integer, `0` or `off` · `2` · g | Cap for agy windows, 2 by default once agy is active; local host only (a remote host may not list agy). |
| `capacity.claude_usage_probe` | boolean · false · g | Neutral slash-command-only /usage; no inference prompt. |
| `capacity.claude_usage_probe_interval_minutes` | integer 15–10080 · 15 · g | Minimum interval between attempts, including failures. |

## Chat quotas

| Global key | Default | Effect |
| --- | --- | --- |
| `limits.change_policy` | `owner-approve` | MCP `set_limits` submits a request. The owner decides in board `L` or with `agentctl limits approve ID` / `reject ID` within two hours. `direct` restores the previous MCP permission and confirmation flow. |
| `limits.profiles.<name>` | absent | Maps providers to caps (`0` for unlimited, `off` for disabled). Optional `shares: {nc: 40}` overrides chat percentages while active. Missing entries inherit the base configuration. |
| `limits.schedule` | absent | Daily profile switches using `timezone` (IANA) and `switches` (quoted local `HH:MM` keys mapped to profile names). A missing spring hour shifts ahead by the DST gap. An autumn switch uses the first occurrence of its local time. |
| `limits.active_profile`, `limits.timed_overrides` | absent | Agentctl persists manual profile selection and timed provider ceilings here. Use the board or CLI to edit them. |
| `quotas` | absent | Enables chat-aware admission. |
| `quotas.chats.<name>.share` | absent | A percentage from 0 to 100. For a positive share, the effective ceiling is `max(floor, round(global × overprovision × share / 100))`. A zero share or disabled provider gives zero slots. A positive share of an unlimited provider has no ceiling. |
| `quotas.chats.<name>.<provider>` | inherit | A nonnegative integer overrides the calculated ceiling for that provider. |
| `quotas.default.<provider>` | unbounded within the global limit | Shared ceiling for owners without a configured chat and older tasks without an owner. Named chats inherit this when they specify neither a share nor a provider override. |
| `quotas.floor` | `1` for a named chat with a positive ceiling | A nonnegative integer overrides the default floor for percentage quotas. Existing provider mappings are also accepted. The effective admission floors are allocated in chat-name order up to the global limit, with the default bucket last. |
| `quotas.overprovision` | `1.5` | Multiplier of at least `1`. Doctor and MCP `config_show` report over-budget allocations and floors. The provider's global cap still bounds admission. |
| `quotas.cohorts.<cohort>` | absent | Case-insensitive fallback owner for a cohort. Use a chat name, `chat:<name>` or `default`. |
| `quotas.per_host` | `false` | When true, ceiling use is counted per host. Provider caps and floor use remain global. |
| `quotas.self_service` | `off` | In `direct` mode, `within_overprovision` allows a WALL chat to adjust its own allocation within the budget. |

The dispatcher assigns task ownership at registration from MCP `as: "chat:<name>"`, the `wall.chats.<name>.clients` mapping, spec `owner:`, `quotas.cohorts`, then the default bucket. The queue serves eligible chats below their floor first, then by the lowest used/ceiling ratio, then by priority and order. Manual reservations and counted external sessions consume global places. `limits.count_report_ready` controls both counts for report-ready windows.

Use `agentctl limits set quota.nc.share=40` for a percentage or `quota.nc.claude=4` for an absolute override. A permanent edit changes the active profile's value if that profile defines the setting, and the base value otherwise. `agentctl limits profile night` keeps the selection until the next scheduled switch, or until changed if there is no schedule. `agentctl limits set claude=10 --until 23:00` temporarily overrides both base and profile ceilings. It reverts to the profile then in effect. HH:MM uses the dispatcher's local time. ISO timestamps and durations such as `3h` are also accepted.

The board, CLI and MCP `limits` and `capacity` show effective ceilings. MCP `config_show` returns them in `effective_chat_ceilings`. Each applied settings change produces one WALL info on `agentctl` with the source, old and new values, and effective ceilings. The original decision-request changes status after approval, rejection or expiry. Timed provider pauses (`hold`) and the GLM peak hold bypass owner approval. A running watch applies time-based changes to admission and records their events. [Limits for several chats](tutorial.md#limits-for-several-chats) walks through migration.

## Watch, board and notifications

Board, limits and doctor show when a config edit was first rejected and the timestamp of the version still in use. A tool response from an MCP server older than the running watch carries a version warning. Watch refreshes worktree sizes in bounded batches and saves observed transitions for replay if journaling is delayed. `events_since` lists the names of unpulled reports for its scope within the response budget.

| Key | Type / default / layers | Meaning |
|---|---|---|
| `watch` | mapping · see below · g | `agentctl watch` and the window icons. |
| `notify` | mapping · see below · g | Notifications and the events of the agents. |
| `board` | mapping · see below · g | The board and the navigation in the tmux session. |
| `away` | mapping · see below · g | When the phone gets notifications: `away.auto_idle`. See also `notify.ntfy`. |
| `manager` | mapping · see below · g | The dispatcher session you talk to from the Claude app on the phone (`agentctl manager`). |
| `watch.interval` | seconds · `15` · g | Time between two polls of the watcher. |
| `watch.idle_confirm_ticks` | positive integer · `2` · g | Consecutive idle reads required after visible work before waiting. Working resets the counter. Stop may end an idle turn immediately; running tools/spinners always win over Stop. |
| `watch.waiting_after` | seconds · `120` · g | How long an idle task may wait before it is worth a notification. |
| `watch.window_icons` | `true`, `false` or mapping · `true` · g | State icon in front of tmux window names. A mapping replaces single icons by state name (`{working: "▶", needs-input: "❓"}`); `false` leaves the names alone. |
| `watch.status_line` | boolean · `true` · g | `watch --tmux` shows the task counts in the status bar of the agentctl session. |
| `watch.native_state` | boolean · `true` · g | Settle working/idle windows from the Claude session registry + transcript and the Codex rollout instead of capturing every screen each poll; the screen stays the fallback. `false`: capture every window (pre-0.27.5). |
| `notify.backend` | `auto`, `terminal-notifier`, `osascript` · `auto` · g | Channel of desktop notifications. `auto` tries terminal-notifier (a click goes to the window) and falls back to osascript when it fails. |
| `notify.events` | boolean · `true` · g | The agents report questions, end of turn and limits to `agentctl event` (Claude hooks, Codex `notify`). `false`: screen reading only. |
| `notify.turn_end` | boolean · `true` · g | A notification when a turn ends and the agent waits. `false`: only questions, reports and limits. |
| `notify.terminal_app` | bundle ID · detected · g | The terminal app a click on a notification brings to the front, for example `com.apple.Terminal`. |
| `notify.verdict_pattern` | regex · none · g | Picks the report line quoted in the "report ready" notification; its first group, else the whole line. Without it: the `verdict` of the report's `agentctl-outputs` block, else a verdict line in the report header (`Werdykt: PASS`, `Verdict - FAIL`, or `# Werdykt` with the value on the next line); never an arbitrary line of text. |
| `notify.ntfy` | mapping · none · g | Notifications to a phone through [ntfy](https://ntfy.sh); the keys below. Without `topic` nothing is sent. `agentctl ntfy-setup` writes it for you. |
| `notify.ntfy.server` | URL · `https://ntfy.sh` · g | The ntfy server; your own for a private one. |
| `notify.ntfy.topic` | text · none · g | The topic the phone subscribes to (letters, digits, `_`, `-`). On the public server its name is the only protection: keep it long and random. |
| `notify.ntfy.token` | text · none · g | Bearer token for a private server or an ntfy account. |
| `notify.ntfy.events` | list · all ten · g | `needs-input`, `needs-trust`, `limited`, `blocked`, `report-ready`, `cohort-done`, `queue-failed`, `orphan`, `dead`, `usage-critical`. |
| `notify.ntfy.priority` | mapping · `needs-input`, `limited`, `usage-critical`: `high`; the rest `default` · g | ntfy priority per event: `min`, `low`, `default`, `high`, `urgent`. |
| `notify.ntfy.include_question` | boolean · `false` · g | Opt in to sending question text to the phone (clipped to 120 characters). By default only the opening instructions and session hints are sent; local notifications, board, peek and status/MCP retain the question. Reloads live, including queued retries. |
| `notify.ntfy.include_verdict` | boolean · `true` · g | The first line of the verdict goes into "report ready". Never more of the report; no paths or file names. |
| `notify.ntfy.click_url` | URL · none · g | Opened by a tap on the notification, for example the address of the chat. |
| `notify.ntfy.always` | boolean · `false` · g | Send always, not only while `agentctl away` is on. |
| `away.auto_idle` | minutes · none · g | The Mac counts as away after this many minutes without keyboard or mouse (macOS, `HIDIdleTime`), and back at the first touch. Off by default; `agentctl away on|off` always works. |
| `manager.project` | path · none · g | The directory the session runs in (it should be a folder you have trusted in Claude Code, e.g. `~/src/sample-app`). Without it the manager runs in the directory where `agentctl manager` is typed. `--project` overrides it. |
| `manager.name` | string · `agentctl manager` · g | The name of the session in the Claude app (`claude --remote-control <name>`). One line, at most 80 characters. |
| `manager.model` | string · `sonnet` · g | `--model` of the session; `default` passes none. |
| `manager.effort` | `low` `medium` `high` `xhigh` `max` · `medium` · g | `--effort` of the session. |
| `manager.guide` | path · none · g | A local copy of the rules for writing specs (`claude/AGENTCTL-SPEC-GUIDE`): its text is appended to the role of the manager. Optional; a missing file is a warning, not an error. |
| `manager.autostart` | boolean · `false` · g | `agentctl up` starts the manager too. |
| `board.auto_hide_pulled_dead` | boolean · `true` · g | Pulled tasks without a window hide automatically except report-ready, which remains visible until closed. |
| `board.pulled_collapse_after` | number · `0` · g | Minutes since pull before cohort collapse; 0 is immediate. |
| `board.pulled_auto_close_after` | number/false · `false` · g | Owner opt-in: watch closes pulled report-ready tasks N hours since pull, with an event, keeping worktrees. |
| `board.mouse` | boolean · `true` · g | `mouse on` in the agentctl tmux session (this session only). |
| `board.return_key` | tmux key name or `false` · `F12` · g | Key (no prefix) that goes back to the board from any window of the session. `false`: none. |
| `board.model_versions` | alias → quoted version mapping · `{}` · g | Fallback versions for aliases after observed session model; never guessed. |
| `board.list_width` | integer >=64 or percentage string · automatic · g | List width with preview; 92+ at 140+ terminal columns by default, at least 32 columns left for preview. |
| `board.cohorts_recent` | integer >= 1 · `10` · g | How many of the most recently active cohorts the board's `k` choice lists (cohorts with active or queued work always show). Older quiet cohorts fold into `starsze… (n)`; ↑↓ PgUp/PgDn scroll the choice. `agentctl cohort archive` removes finished cohorts from it altogether. |
| `board.window_title` | boolean · `true` · g | The board names its terminal window `<instance> <version> · board` (OSC 2 with xterm title-stack restoration) and temporarily sets this session’s `set-titles` / `set-titles-string` (`<instance> <version> · #W`). Previous title settings are restored on exit. `false` disables board title changes; the instance label in status-left remains. |
| `board.selection` | mapping · `{}` · g | Fields are `bg` and `fg` (quoted `"#RRGGBB"` or an integer 0–255), `bold` (boolean, default `true`) and `style` (`bar` or `reverse`, default `bar`). |
| `board.selected_color` | legacy Ink color name · g | Accepted for compatibility. Use `board.selection` to set the selection colors. |
| `notify.mcp_writes` | `summary` · global | `all`, `summary`, `off`. Audit and journal still record every write. Summary emits at most once per interval; watch flushes pending summaries. |
| `notify.mcp_writes_interval_s` | `60` · global | Positive seconds between write summaries, persisted over restarts. |

The selection covers the full width of the list pane, including the gaps between columns. In 256-color and truecolor terminals, the default is bold bright white on dark blue. Tab or the Left and Right arrows switch focus when the preview is visible. Up, Down, Page Up and Page Down scroll the focused preview, and the selection stays visible in slate. Hex colors are mapped to the nearest extended palette color in 256-color terminals. A 16-color terminal uses reverse video with bold while the list is focused. A monochrome terminal or nonempty `NO_COLOR` uses reverse video. `agentctl doctor` reports invalid selection settings.

## Queue, MCP, WALL and maintenance

| Key | Type / default / layers | Meaning |
|---|---|---|
| `mcp` | mapping · see below · g | The local MCP server. |
| `queue` | mapping · see below · g | The task queue (`agentctl queue`). |
| `collisions` | mapping · see below · g | Warnings about two active tasks changing the same files. |
| `cancel` | mapping · see below · g | `agentctl cancel`: how a task at work is stopped. |
| `mcp.allow` | list · `[]` · g | Write tools the chat may call: any of `send`, `new`, `interrupt`, `close`, `move`, `queue`, `queue_rm`, `cancel`, `mark`, `set_limits`, `reserve`, `resume` (full list below); `wall` allows the three WALL writes (`wall_post`, `wall_reply`, `wall_set_status`). Read again on every call. |
| `mcp.allow_rm_worktree` | boolean · `false` · g | `close` and `cancel` from the chat may also remove the git worktree (never forced). |
| `wall.channels` | mapping · `agentctl`, `nc`, `hems`, `shared:sim`, `shared:weather`, `shared:maps` · g | The channels. A name is lower-case words with an optional `group:` prefix. |
| `wall.channels.<name>.authors` | list · `[owner]` (built-in: `agentctl` and `shared:*` `["*"]`; `nc`/`hems` owner, their chat, `task:*`) · g | Who may post: `owner`, `chat:<name>`, `chat:*`, `task:<ID>`, `task:*`, `*` (every known identity). |
| `wall.channels.<name>.description` | text · none · g | Shown by `wall channels`, `wall_read` and the board. |
| `wall.chats` | mapping · `nc` (`nc`, `agentctl`, `shared:*`), `hems` (`hems`, `agentctl`, `shared:*`), `agentctl` (`agentctl`, `shared:*`) · g | The chats that may name themselves with `as: "chat:<name>"`. Any other name is unknown: it reads only `agentctl` and posts nothing. |
| `wall.chats.<name>.channels` | list · `[agentctl]` · g | Channels (patterns like `shared:*`) the chat reads and may post in (posting also needs the chat among the channel's authors). `agentctl` is always readable. |
| `wall.chats.<name>.clients` | list · `[]` · g | MCP client names (the client's initialize name) that are this chat without an explicit `as`. |
| `wall.chats.<name>.preamble` | string · none · g | Paragraph above the `Model: …` header of every task this chat orders (owner `chat:<name>`). |
| `wall.subscriptions` | mapping · own channel + `agentctl` + `shared:*` · g | Per chat (or MCP client) name: the channels whose `WALL` events `events_since` returns. Limited to what the chat reads. The owner (CLI, board) sees everything. |
| `wall.ref_roots` | list · `[~/Projects/cache]` · g | A path in `refs` must be under one of these; nothing is read from it (refs only, no attachments). |
| `queue.enabled` | boolean · `true` · g | `false`: `watch` never starts a queued task (entries can still be added and listed). |
| `queue.parallel_starts` | positive integer · `2` · g | Most queued tasks that `watch` is in the middle of starting (worktree, setup, waiting for the agent or for the folder-trust dialog) at the same time. |
| `queue.hold_on_load` | bool · `false` · g | When true, the queue holds above the explicit load threshold and reports the reason. |
| `cancel.grace` | seconds (0 or more) · `5` · g | Time between the interrupt key and the closing of the window of a task that is cancelled while it works. `0`: the window is closed at once. |
| `collisions.enabled` | boolean · `true` · g | `false`: no `COLLIDE` column, no marker on the board, no notification. `agentctl overlap` still works. |
| `collisions.interval` | positive number · `300` · g | Seconds between two checks by `watch`. |
| `collisions.notify` | boolean · `true` · g | One notification for each new pair of colliding tasks. |
| `collisions.ignore` | list of globs · `[]` · g | Paths that never count as shared, e.g. `["**/package-lock.json", "dist/**"]`. |
| `disk` | mapping | Disk thresholds, in GiB (1024³ bytes). |
| `disk.worktree_share_percent` | `20` | Report worktree share above this percentage in detailed disk data. The disk level and board colour use fresh free space. The size and age of a cached worktree reading are informational. The threshold must be positive and at most 100. |
| `disk.warn_gb` | `50` | Warn below this available space on any known filesystem. |
| `disk.critical_gb` | `20` | Critical below this space; must not exceed warn_gb. |
| `disk.workers` | `2` | Process-wide tree-measurement worker cap shared by disk facts, capacity, previews and GC; integer 1–8. A lower reloaded cap admits no new work until existing workers drain below it. |
| `disk.measurement_timeout_s` | `600` | Maximum execution time of a tree measurement. A timed-out worker is terminated and frees its slot; reads retain the last known value and report a measurement error. |
| `git` | mapping | Worktree checkout limits. |
| `git.timeout_s` | `600` | Positive timeout in seconds for the Git checkout stage. |
| `start_lock_stale_s` | `180` | Seconds before reclaiming a lock without an owner. A lock with an exited PID can be reclaimed immediately. |
| `tool_check_timeout_s` | `20` | Budget in seconds of each `tmux -V`, `git --version` and `<agent> --version` check before a local start (was a fixed 5 s). A check that times out is tried once more; a successful answer is reused by the same watch for 10 minutes. Starts from the queue run in the background, so the check never holds a watch tick (CODEXVERSION0328). On an SSH host (`tmux -V` and `<agent> --version` over ssh) the same budget applies to one attempt that follows the start's cancellation; a successful answer is reused per host for 6 hours (a changed host or provider command is asked again), and a timeout fails only that start, which the queue retries later (REMOTEIO0337). |
| `setup.timeout_s` | `900` | Total setup budget in seconds for each task. Use the global setup mapping to set it. The existing command list syntax still works. |
| `gc.delete_mode` | `delete` | Delete eligible cache, stale node_modules and close cleanup directly. `trash` records the resulting OS Trash path and purges the recorded item. Git only forces removal for explicitly authorized dirty task IDs. |
| `gc` | mapping | Integration cleanup settings. |
| `gc.after_integration` | `propose` | `propose` prepares a request-ID GC plan on local `main`/`master` advances and routes a WALL message to each owning chat. `off` disables proposals. |
| `mcp.client` | — | Optional stable suffix to clientInfo.name that intentionally shares a cursor between sessions. Tool parameter client overrides it. By default each session consumes independently from its initialization checkpoint; new sessions inherit the client high-water mark. |
| `mcp.max_response_kb` | `8` | Limit of each serialized MCP tool result in KiB (1–1024). Larger results return fragments through `response_page`; continuation never repeats the operation. |
| `mcp.response_budget_s` | `8` | MCP deadline in seconds (>0–50); default 8. Use 25 on heavily loaded hosts. Direct report reads bypass this shared deadline. |

## Disk management

Disk limits are in GiB. `disk.warn_gb` (50) and `disk.critical_gb` (20) classify available space per volume. `disk.min_free_start_gb` (30) holds local and queued starts below that threshold or when a fresh reading is unavailable. With automatic GC enabled, a measured local start hold also schedules a run and identifies it in the held reason.

The owner enables automatic GC in `config.yaml`. Merge the following into the existing `disk` section. This is the recommended safe start (0.26.4): run it with `dry_run: true` for 24 hours. In that mode watch only posts the plan (`Automatyczne GC — plan`) to the `agentctl` WALL channel and the journal. Check those plans and the run time (`czas … s`) in each entry, then set `dry_run: false`.

~~~yaml
disk:
  auto_gc:
    enabled: true
    dry_run: true            # first 24 h: WALL plan only; then false
    trigger_free_gb: 50
    target_free_gb: 60
    older_than: 2d
    categories: [own_trash, stale_node_modules, closed_clean_worktrees, closed_task_cache]
    max_per_run_gb: 50
    max_run_s: 300
    report_every: 12h
    ignored_ok: [node_modules, .cache/vite, dist, coverage, .turbo]
    cohorts_exclude: []
~~~

Automatic GC is off by default. Defaults:

- The trigger defaults to `disk.warn_gb`.
- The target defaults to the highest of the trigger, warning and start thresholds.
- The budget is 50 GiB of estimated data per run.
- `max_run_s` (default 300) is the wall-clock limit of one run.
- `report_every` (default `12h`) repeats an unchanged plan as a journal event (`events_since`) after this interval. Since 0.27.9 a WALL note is posted only when the plan changes materially (other candidates, other blockers or counts, another stop reason, or the estimate moving by about a quarter) or once a day; byte drift of the same plan stays an event. Changes to the plan are reported when the preview completes. A preview that reaches its deadline resumes on the next watch run in the same process. Skipped categories show measured GiB, sample age and outstanding readings. Pinned rows count distinct tasks and show the owner actions.
- `ignored_ok` lists git-ignored paths that a worktree may hold and still be removed. A bare name such as `node_modules` matches at any depth; a path with `/` such as `.cache/vite` is relative to the worktree root.

Watch checks the internal and configured external volumes independently. It processes categories in order and checks each candidate only when it is the next one needed. It checks free blocks after each removal and stops at the target, the run budget, `max_run_s`, or when no candidates remain. One run shares one inventory of task records, one index of declared links and real symlinks, and one read of the reports. Inside `node_modules`, only the package level is read for symlinks. Every walk yields to the event loop, so the watch tick stays responsive.

Only verifiable agentctl data is eligible. The following stays:

- pinned, active, dirty, unpushed, linked, protected-branch and `keep_cache` data;
- reports and excluded cohorts;
- worktrees with ignored files outside `ignored_ok` (for example `.env` or `.cache/evidence`);
- worktrees whose ignored files a report names;
- everything a queued, starting or needs-attention task still needs: the tasks named by `review_of`, `after` and `base: "@TASK"`, the task itself (a retry reuses its worktree), and paths named in its spec or prompt.

Before deleting, watch takes the same path claim as a start, under the start lock. It then rechecks the queue, ownership, age and filesystem boundaries. A start that needs the same path waits until the deletion ends. A path claim records its time and the start time of its process, so a reused PID cannot pin a path.

Only watch runs automatic GC. When a CLI or MCP start meets a local disk hold, it leaves `auto-gc-kick.json` for the next watch tick and does not delete anything itself. Ctrl-C on watch lets the current item finish and stops before the next one. A config reload stops a run only when the `disk.auto_gc` settings changed.

Each changed plan or run result goes to the journal and the `agentctl` WALL channel. It records the duration and the bytes freed according to `statfs`.

Preview Trash with `agentctl gc --purge-trash`, then use `--apply` to confirm. In MCP, call `gc` with `purge_trash: true`, get the preview token (poll by `request_id` when watch prepares the plan), and confirm the same token. Receipts identify the exact items. Legacy candidates have a separate section and require agentctl ownership markers. Actual reclaimed space is recorded from free blocks on each affected filesystem. The owner may authorize named dirty worktrees with `--force-dirty TASK` or MCP `force_dirty: [TASK]`; those overrides are journaled.

MCP GC writes require `gc` in `mcp.allow`. Set `mcp.gc_scope` to `all` (default), `own-cohort` (the configured chat may apply plans only to cohorts it exclusively owns), or `owner` (GC writes through the owner CLI). With `own-cohort`, supply `as: "chat:<name>"` or use a client mapped in `wall.chats`. A confirmed plan is checked again when watch applies it.

## Example

~~~yaml
providers: [claude, codex, kimi, glm, agy]
worktree_root: ~/Projects/worktrees
cache: ~/Projects/cache
session: agentctl
limits: {claude: 2, codex: 2, kimi: 2, glm: 2, agy: 2, heavy: 1}
usage: {queue_hold: {claude: 90, codex: 85, kimi: 90, glm: 90, agy: 90}}
report: {path: "{cache}/{task}/{TASK}.md", settle_s: 30}
mcp: {allow: []}
~~~

[MCP](mcp-tools.md) · [Providers](providers.md) · [Tutorial](tutorial.md)

## WALL defaults / Domyślne czaty WALL

~~~yaml
mcp:
  allow: [wall]
wall:
  chats:
    nc: {channels: [nc, agentctl, "shared:*"]}
    hems: {channels: [hems, agentctl, "shared:*"]}
    agentctl: {channels: [agentctl, "shared:*"]}
~~~

## Hotfix 0.22.4: provider holds, snapshots and integrations

`set_limits` accepts `hold: {glm: "21:50"}` (next local occurrence), an ISO timestamp, a duration such as `"3h"`, or `"off"`. Every active provider supports it. CLI: `agentctl limits set hold.glm=3h`; clear with `hold.glm=off`. These durable holds are independent of percentage-based `queue_hold` and do not require a usage reading. They block queued and explicit asynchronous starts, survive watch restarts, appear in queue_list/limits/capacity/board, and expire with a `limits-changed` event. `off` clears the current timed hold; a new provider error can hold it again.

Provider quota/rate-limit errors in windows, hooks and the pinned current-attempt transcript set `limited` and an automatic provider hold. A stated reset (ISO/local clock or Retry-After) wins; otherwise the hold lasts one hour. Stale evidence does not extend or re-arm it. Only provider error records count in transcripts; ordinary user/tool discussion does not. GLM usage can remain n/d while its provider is held. Fixtures cover Z.ai 1113 (balance), 1302 (rate), 1308 (usage/reset), Anthropic-compatible 429 and existing Kimi errors; [Z.ai error codes](https://docs.z.ai/api-reference/api-code), [Claude rate limits](https://platform.claude.com/docs/en/api/rate-limits). Fixtures are deterministic examples based on those documented formats, without inference or network calls in tests.

Cached text begins with `stan z HH:MM, 2h 44m temu`; JSON snapshot records carry `snapshot_age_s` (and object responses `snapshot_age`). Status snapshots or budget caches older than five minutes return a short queue/journal fallback with last-observed event times instead of a stale full table. It explicitly says that it does not probe live windows. In JSON (`format: json`) the answer still carries `tasks`, the last known list marked `stale: true`, with `tasks_at`.

`integration: true` in the spec suppresses overlap warnings with an explicit note. Otherwise overlap uses the spec base through its merge-base and excludes files imported by the predecessor's own merges; uncommitted changes still count. Declare the branch being integrated as `repos[].base`. Integration is a declaration about warnings, not permission to merge.

A pending `queue_rm` is named with its request ID in queue previews. MCP `queue` with `replace: true` removes a waiting entry and adds the new spec in one watch step; starting entries are refused. Never-started removals are hidden `cancelled` tasks, without vanished-window alerts. Report instructions put the attempt marker after the first verdict line; parsers tolerate leading comments. Report reads/events expose `outputs_errors`; duplicate blocks select the last valid block with a finding. `Verdict:` and `Werdykt:` and documented check aliases remain accepted.

### WALL lifecycle (0.22.7)

`watch` maintains WALL on each tick. Closed messages (`answered`, `accepted`,
`rejected`, `superseded`, `stale`) whose latest status is older than
`wall.archive_after_days` (default **14**) move to
`~/.agentctl/wall/archive/<channel>-<YYYY-MM>.jsonl` (month of the original post).
The complete post and status history remain available. Each file is replaced
atomically under the WALL write lock; archive-first ordering and deduplication
make an interrupted move safe to retry. IDs and reply threads remain resolvable,
including after a restart, and new posts continue the channel's sequence.

`wall_read` lists default to `since: 7d`. An explicit `since` searches that window
across active and archived records; `archive: true` searches all history.
ID lookups always include archives. CLI equivalents are `wall read --since 30d`,
`wall read --archive`, and `wall read --id <id>`.

An open question or request with no reply/status activity for
`wall.remind_after_hours` (default **24**) produces one durable reminder:
`WALL czeka na odpowiedź: <id>`. The author chat and addressee receive it through
`events_since`; a channel addressee means its subscribed chats. After
`wall.stale_after_days` (default **7**), an inactive question becomes `stale` with
a status-history note. Decision requests and contract changes receive reminders
but retain the owner-only closure rule and never become stale automatically.
`stale` is closed for inbox/archive purposes; reopening still requires the owner
(or an explicitly owner-confirmed chat).

In board **W**, unread counts include only the last 7 days plus all open items.
**A** switches between active and archived message lists; stale messages are dim
gray. `events_since` shows the age of each open item and excludes stale items.
After handling a question: `wall_reply` or `wall_set_status`.

```yaml
wall:
  archive_after_days: 14
  remind_after_hours: 24
  stale_after_days: 7
```

All three thresholds must be positive finite numbers. Maintenance requires watch;
list windows and ID/archive reads work independently of watch.

GC previews separate **Would remove**, **Skipped (uncommitted changes)** and **Skipped (pinned)**, each with sizes. The MCP JSON includes the same presentation in `text`; skipped bytes never count as reclaimable.

`agentctl pin TASK` / `unpin TASK` (MCP `pin` / `unpin`, `tasks: [TASK]`, respective mcp.allow permissions) persist `pin` in task state, including closed/archived tasks. Pinned worktrees and cache cannot be GC-removed even with force flags; pins also prevent provider moves. `agentctl gc --keep TASK` / MCP `gc` or `gc_preview` with `keep: [TASK]` protects these resources for one run. Status and board show 📌.

Queue starts require fresh free space ≥ `disk.min_free_start_gb` (default 30, GiB). Low/unknown space holds all queued and MCP direct starts; running tasks continue. `queue.max_parallel_setups` (default 2) limits worktree/setup phases independently of `parallel_starts` (which includes waiting for agent readiness). A slot is held only while its starter runs the start: every watch tick frees the slot of a start whose process is gone (exit, crash, watch restart, a PID now used by another process, or a start of this watch that ended without updating its entry) and records one `setup-slot-reclaimed` event ("SLOT SETUPU ZWOLNIONY") naming the tasks; the task goes back to the queue over its worktree. Queue previews estimate each repository from its last measured worktree size and show its age; unknown sizes say n/d.

Status/capacity and disk events refresh filesystem free space with statfs; worktree totals retain their last measurement timestamp/age. Share-based warnings carry that age too. A GC hint explains that pins, active tasks, uncommitted/unpushed work, links and the default cache policy can block removal; it does not promise those bytes can be reclaimed.

Provider peak schedules apply to new starts only, including direct starts; running tasks continue. Default GLM: `providers_config.glm.peak: [{days: mon-fri, from: "14:00", to: "18:00", tz: Asia/Singapore}]`, `peak_policy: hold`. This is 07:00–11:00 in Warsaw winter and 08:00–12:00 in summer. Prefer the Singapore form to follow Z.ai; use `tz: Europe/Warsaw, from: "07:00", to: "11:00"` for a fixed Polish clock window. Other providers support the same schedule fields. `peak: []` disables scheduling. `peak_policy: short_only` admits class report/simple/smoke/gate or a boolean `peak_ok: true` spec flag. Weekday ranges/lists and overnight windows are supported; end times are exclusive. Queue/board/status show the local peak end.

After `notify.attention_after_min` (default 15) continuously in needs-trust/needs-input, watch sends one desktop alert, a configured phone alert and an `agentctl` WALL decision-request addressed to owner. The timer and one-per-attempt receipt survive restarts. Watch marks its WALL request answered when that wait ends and superseded when the task closes or is cancelled. The status history records why. Phone escalation works even when away mode is off, honors `notify.ntfy.events`, privacy settings and retry policy. Ordinary transition notifications remain independent.

Every MCP tool accepts optional `as`; only WALL/events use it. Status cohort filters use the fresh watch snapshot and report overlap only when collisions exist. Confirmation previews show both ISO `expires_at` and `expires_at_local`.

Project default links to closed/cancelled/archived task worktrees are errors, including missing targets. Use the spec’s own backend worktree (`{worktree:backend}` with backend in repos), or `links: []`. A default link to a repository already supplied by the spec is skipped; intentional `{worktree:...}` links remain. Explicit spec links remain an opt-in and still undergo target checks.

`agentctl-outputs` integrate entries accept optional `base` alongside repo/branch/sha/note. A repository outside the task spec is retained with `outputs_warnings` and a hint to add it to repos; its Git references cannot be verified and are not probed. This advisory does not invalidate outputs; ambiguous repository aliases and malformed references remain errors.

### 0.22.8 settings

| Key | Default | Meaning |
|---|---|---|
| `disk.min_free_start_gb` | `30` | Minimum fresh free GiB before a queued start. |
| `disk.min_free_state_gb` | `5` | Minimum fresh free GiB on each state and cache volume. |
| `queue.max_parallel_setups` | `2` | Maximum concurrent worktree/setup phases. |
| `notify.attention_after_min` | `15` | Minutes before one desktop/phone/WALL escalation. |
| `providers_config.<p>.peak` | `glm: Singapore 14:00–18:00 mon-fri` | Windows {days, from, to, tz}; IANA time zone; peak: [] disables. |
| `providers_config.<p>.peak_policy` | `hold` | hold or short_only; applies to new starts. |
| `peak_ok` | `false` | Spec flag permitting a short_only peak start. |
