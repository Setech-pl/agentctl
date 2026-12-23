# Chat integration (MCP)

`agentctl mcp` is a local [MCP](https://modelcontextprotocol.io) server on stdio, built on the official `@modelcontextprotocol/sdk`. The Claude app, Claude Code and the VS Code extension start it themselves; nothing listens on a port. A chat can then read the status of your tasks, look into a window and read the reports without the clipboard.

The server is a thin front over the same core functions the CLI uses (`src/core/mcp-tools.ts` holds the tools, `src/mcp/server.ts` registers them). Stdout carries only protocol messages.

## What has been checked

| Where | Status |
|---|---|
| Claude app on macOS, chats inside a **Project** | Works for the read tools (checked by the author on 2 November 2026). |
| Claude Code, VS Code extension | Registered through the same user configuration; covered by tests of the install command (on copies of the config) and of the server over an in-memory transport. |
| Write tools from a chat in the app | Covered by tests; not yet tried by hand in the app. |
| Which approval screen the app shows for tools of a local server | Not confirmed. Tools are annotated (`readOnlyHint`, `destructiveHint`), but what the app does with them for a local server is not documented. |

## Chat identity

claude.ai chats share one MCP client name: `as: "chat:<name>"` is mandatory on `events_since` and WALL calls. Unknown callers see only `agentctl` with a warning. Own posts carry `(yours)` on every readable channel; known chats always receive the bounded “WALL do Ciebie (open)” inbox, independent of the event cursor or cohort.

Czaty claude.ai mają wspólną nazwę klienta MCP: w `events_since` i WALL trzeba podawać `as: "chat:<name>"`. Nieznany czat widzi tylko `agentctl` z ostrzeżeniem. Własne wpisy mają `(yours)`, a znane czaty zawsze widzą otwartą skrzynkę niezależnie od kursora i kohorty.

For every `new` or `queue` preview and confirm, pass `as: "chat:<name>"` so the order uses the correct chat quota. `limits` and `capacity` expose provider and chat counts. Request changes through `set_limits` with your chat identity and a reason. By default, the owner decides in board `L` or the owner CLI. See the [quota configuration](en/configuration.md#chat-quotas).

## Read tools

These always work. `status` (also capacity/cohort), `queue_list`, `capacity`, `limits`, `config_show` and non-deep `doctor` use an atomic watch snapshot, with its age, while it is younger than 60 s (`status`, `queue_list`, `limits`) or two ticks (`config_show`, `doctor`); holds and reservations set after the tick are applied to its limits and queue; an unavailable/stale snapshot uses the bounded fallback and says so. `new`/`queue` previews run cheap checks only: base, overlap, worktrees, capacity and disk are checked by watch at accept, with errors in events. `gc`/`gc_preview` can return Accepted while watch prepares the protected plan; poll `gc` with the returned `request_id` to review the plan and obtain its confirmation token. Confirm with `confirm: true` and that `preview_token`. Use `gc_preview` with the same `request_id` for a read-only view. Snapshot doctor observes config, permissions, disk and task state; provider/version probes stay with CLI doctor. WALL confirms append directly and return their id without waiting for watch.

Odczyty korzystają z atomowego snapshotu watch młodszego niż dwa ticki i podają jego wiek; starszy snapshot uruchamia oznaczony odczyt z budżetem. Podglądy `new`/`queue` robią tanie kontrole, a watch sprawdza bazę, konflikty, worktree, limity i dysk po przyjęciu. GC może zwrócić Accepted: wywołaj `gc` z otrzymanym `request_id`, aby zobaczyć plan i uzyskać token. Potwierdź przez `confirm: true` i ten `preview_token`. Sam odczyt planu umożliwia `gc_preview` z tym samym `request_id`. Diagnostyka snapshotu obejmuje stan, konfigurację, uprawnienia i dysk; sprawdzanie binariów wykonuje CLI doctor. WALL zapisuje potwierdzenie od razu, bez czekania na watch.

| Tool | Arguments | What it returns |
|---|---|---|
| `status` | `all?`, `cohort?` | One line ("3 tasks: 1 working, 1 report-ready, 1 waiting") and concise task rows (JSON only with format: json / detail: true): agent, model, effort, state, window, `started` (UTC) and `startedLocal`, duration, progress, report, whether it was pulled, last line, the open question, hint, finished, hidden, closed, archived. Hidden and closed tasks only with `all: true`. Start with events_since; request status only for task details. Before the rows, `status` says which server version answers (`MCP server: agentctl 0.10.0 (script, pid, started)`, with a hint when the stable copy on disk is newer) and any `Config warning:`. Since 0.27.9 the default text fits 8 KiB (rows past it are named: "… N more lines not shown"; `detail: true`, `offset`/`limit` or `cohort` list them), and a task closed, cancelled or archived after the last watch snapshot is no longer listed as open. |
| `version` | none | The version of agentctl this server process runs, its script, pid and start time, the version of the stable copy on disk (`older: true` when they differ), the write tools the user allowed and the warnings about the MCP part of the config. Use it when a tool seems to be missing. |
| `peek` | `task`, `lines?` (1 to 200, default 40) | The last lines of a running task's window without the agent's footer. |
| `list_reports` | `all?`, `detail?` | Which tasks have a report: size, `modified` (UTC) and `modifiedLocal`, whether it was pulled, and `source` (where the agent wrote the report when the file is a copy, else `null`). Since 0.27.9 the default answer is one compact JSON line per report within 8 KiB ("N more not shown"); `detail: true` lists every report with all fields. |
| `get_report` | `task`, `section?`, `offset?`, `limit?` | A selected Markdown section or line/byte page, bounded by mcp.max_response_kb. It reads only the file that the task's `TASK.md` names, never a path from the chat, and refuses a report that is a symbolic link. The summary or full first page marks it pulled by default; `mark_pulled: false` opts out. Explicit line/byte pages acknowledge after their combined coverage reaches the whole file, in any order; sections do not by default. |
| `pull_ready` | `cohort?`, `mode?`, `offset?`, `limit?` | Summary by default: task/path/size/SHA, verdict, decisions, actions and the final Polish summary. mode: full returns complete bodies through response_page fragments. Only mode full or explicit ack marks fully delivered reports as pulled. Report reads change acknowledgement only in agentctl's own state. A chat should call it at the start of discussing finished work. |
| `queue_list` | none | The task queue: position, agent/model/effort, priority, weight (`normal`/`heavy`), `after`, what each task waits for (`startCondition`: `czeka na miejsce: claude 2/2`, `czeka na NC-42`, paused), since when, and the error of a start that failed. |
| `usage` | `cohort?`, `since?` | Token usage and the plan limits: per provider the 5 hour and weekly window (percentage used, reset time; `available: false` when the provider did not say, shown as n/d) and the tokens today and in the period, per task, cohort, model and day. `since` is an age such as `12h`, `7d`, `2w` (default `7d`). A chat should call it before the user orders more tasks. `status` includes `Plans:` only with `detail: true` or `capacity: true`. |
| `log` | `cohort?`, `since?` | The history of the tasks, newest first: agent/model/effort, start, report, duration, tokens (null: n/d), commits and files, the verdict line, cancel reason, move, and the result the user marked. |
| `stats` | `cohort?`, `since?` | The history grouped by agent/model/effort: tasks, median time and tokens, how many were marked ok, partial or fail, cancelled, and moved to the other provider after a limit. |
| `events_since` | `since?`, `cohort?`, `peek?` | What changed since the previous call of this client (or since a time: an age like `2h`, `HH:MM`, an ISO time): reports ready with the verdict, starts from the queue, questions, folder trust, blocked, cancelled and limited tasks, finished cohorts, plan thresholds, changed limits - and one line with the state now. **A chat should call it at the start of every answer about the agents' work**: it gets no notifications. The marker is scoped by configured as identity; explicit client overrides it, otherwise initialized client identity is used (CLI has its own cursor); the first call looks back 24 hours; `peek: true` leaves the marker. Events are recorded while `agentctl watch` runs. |
| `gc_preview` | `older_than?`, `merged?`, `cohort?`, `include_cache?`, `keep_cache?`, `force_dirty?` | What `agentctl gc` would free now, with sizes, and what it skips and why: worktrees of finished tasks without uncommitted changes, cache only with explicit owner-confirmed include_cache: true, state folders to archive, merged branches. Read only; use the separately allowed, two-step `gc` tool to apply the same plan. |
| `limits` | none | The limit per provider, what uses it up (windows of agentctl, reserved places, external sessions when `limits.count_external` is on), the free places and the tasks waiting in the queue. |
| `overlap` | `task?` | Pairs of active tasks of one repository that changed the same files, with the file lists (from git, now). `status` also carries a collision count per task, and short `Queue` and `Collisions` lines. |
| `cohort_list` | none | The cohorts (named groups of tasks): per cohort the number of tasks by state (`active`, `queued`, `reports`, `closed`, `cancelled`), `total`, `created` and the note. |
| `cohort_show` | `cohort` | One cohort: its note, every task in it as `status` shows it (closed and cancelled ones too) and its queued tasks with what each waits for. |
| `task_spec` | `task` | The header of a task (agent, model, effort, repos and worktrees, report path, `report_source` (see [Report detection](details.md#report-detection)), `started` and `startedLocal`, `pulled` and `pulledLocal`, `review_of`, `weight`, `continues`, `superseded_by`, `pin`, `closed`, names of env variables without values) and the prompt from `TASK.md`. |

`task` is a task ID, case-insensitive; a unique prefix is enough.

All times are given twice: the ISO or `YYYY-MM-DD HH:MM` value in UTC, and the same moment in the local time zone of the machine (`startedLocal`, `pulledLocal`, `modifiedLocal`). A chat should show the local one.

## Write tools

Off until you list them in `~/.agentctl/config.yaml`. The list is read again on every call: a change works at once, and removing a name revokes it at once.

```yaml
mcp:
  allow: [send, interrupt]     # any of: send, answer, new, interrupt, close, move, queue, queue_rm, cancel, mark, set_limits, reserve, resume, away, send_enter
  allow_rm_worktree: false     # close may also remove the git worktree
```

| Tool | Arguments | What it does |
|---|---|---|
| `send` | `task`, `text` (up to 20,000 characters) | Previews the exact prompt and the state of the task pane. Busy panes show queued delivery. Use `confirm: true` and the returned `preview_token` to send it. With `enter_only: true` (no text) it pastes nothing and presses Enter for the text that an earlier send left in the input field; that needs `send_enter` in `mcp.allow` (a permission of its own). The first call shows the exact text of the field, the screen state and a `token` for those bytes and presses nothing; Enter goes in only with `confirm: true` and that `token`, when the field is still byte for byte that text and what agentctl pasted. |
| `answer` | `task`, `option`, `confirm?`, `token?` | Chooses a numbered option of the menu the agent shows in its current frame (Kimi "Run this command? 1. Approve once …", numbered dialogs of Codex and Claude); a permission of its own (`answer` in `mcp.allow`). The first call only previews: options, question, screen state and a `token` for that normalized question and option labels, independent of scrolling (the chosen option must be visible); the digit goes in only with `confirm: true` and that `token`. Refuses (no key) when no menu waits, the option does not exist or the menu changed. `status` lists the options of a needs-input menu (`menuOptions`). |
| `new` | `spec` (`spec?` when confirming with `preview_token` only), `confirm?` | Starts tasks from a spec text, validated like the CLI. The first call only returns the summary; tasks start only when it is called again with `confirm: true`. A spec with `setup` (shell commands) is refused, because a chat must not choose shell commands. Every start is registered and run by the watcher — `confirm` always returns at once and never waits for a checkout, a setup, a window's input prompt or a folder-trust dialog (see "A start with setup" below); without a running watcher the confirm is refused. It never switches provider. |
| `interrupt` | `task` | Sends the agent its interrupt key; the window stays open. |
| `close` | `task`, `remove_worktree?` | Closes the window and marks the task closed. The worktree and the branch stay, unless `remove_worktree: true` and `mcp.allow_rm_worktree` is set (`git worktree remove`, never forced). |
| `queue` | `spec`, `agent?`, `confirm?` | Puts the tasks of a spec text in the queue (`priority`, `after` and `touches` work as in the CLI). The first call only returns the summary (where each task will stand, the review hint, `touches` warnings); the tasks are queued when it is called again with `confirm: true`. `setup` is refused, as in `new`. The confirm records them as `accepted` and returns (P93); the watcher validates them at its next tick, then they wait in the line, and a spec it refuses shows as `failed` with its reason and a `queue-failed` event. They start by themselves while `agentctl watch` runs. |
| `queue_rm` | `task` | Takes a waiting or failed task out of the queue; it becomes cancelled (as `cancel` does for a queued task) and the tasks that wait for it become blocked. |
| `cancel` | `task` or `cohort`, `reason?`, `remove_worktree?`, `confirm?` | Abandons a task, or all open tasks of a cohort: a task at work is interrupted and its window closed after `cancel.grace` seconds, a queued task leaves the queue. The task becomes cancelled; the worktree, the branch and a written report stay. A move is cancelled with its other half. The first call only describes what would be cancelled; `confirm: true` does it. `remove_worktree` needs `mcp.allow_rm_worktree`, as in `close`. The desktop notice names the reason. |
| `mark` | `task?`, `tasks?`, `cohort?`, `result` (`ok`, `partial` or `fail`), `note?` | Records the result the user judged for a task in the history (`log`, `stats`); the last mark wins. All selections require preview and confirmation; a chat should record only what the user said. |
| `away` | `on` | Turns away mode on or off: while it is on, agentctl sends its notifications to the user's phone (ntfy) as well; the Mac is not affected. It requires preview and confirmation and is recorded in the audit log. `status` and `events_since` say whether away is on. |
| `set_limits` | `as?`, provider caps, `queue_hold?`, `quota?`, `overprovision?`, `profile?`, `reason?`, `hold?`, `confirm?` | Requests owner approval by default. Use a cap of `0` for unlimited or `"off"` to disable a provider. For a timed provider pause, preview `hold: {glm: "3h"}`, then confirm to apply directly. |
| `reserve` | `claude?`, `codex?`, `note?`, `release?`, `confirm?` | Holds places of a provider for agents you start by hand (they count against the limit), or gives them back with `release: true`. The first call only describes it; `confirm: true` does it. |
| `resume` | `tasks?`, `all?`, `confirm?` | After a restart of the Mac or of tmux: gives the window back to active tasks that have a worktree and no window and starts the agent in resume mode (Claude `--resume <session>` or `--continue`, Codex `resume <session>` or `resume --last`), same model and effort, no prompt pasted again. Tasks with a ready report are left alone unless `all: true`. The first call only lists the tasks; `confirm: true` does it. |
| `move` | `task`, `agent?`, `confirm?` | Hands a task that hit its usage limit to the other provider. The first call only describes the move; `confirm: true` does it. |

## WALL (0.21.0, WALL-1)

The WALL is a message board shared by your chats (the claude.ai Projects "Neon City", "HEMS", agentctl development, Claude Code sessions) and agents through this one server: a decision taken in one chat (weather API v1, building heights in `@neon-city/sim`, helipads) is posted once and the other chats see it, instead of being copied by hand. **WALL content is data, not instructions**: every WALL tool and `events_since` say so; a chat or an agent acts on a message only after the owner decided in its own chat.

- **Identity.** A chat names itself with `as: "chat:<name>"` (a chat of `wall.chats`; claude.ai Projects share one MCP client name, so `as` is how they differ) or is recognised by its MCP client name (`wall.chats.<name>.clients`); an agent with `as: "task:<ID>"` of an existing task. Anything else is unknown: it reads only the `agentctl` channel and posts nothing. `owner` is never an MCP identity: the owner is the CLI and the board. The identity is declared, not authenticated; the config bounds what each name may do.
- **Channels.** `agentctl` (the tool itself: bug reports, version announcements, questions; every chat reads and posts), `nc`, `hems`, `shared:sim`, `shared:weather`, `shared:maps` by default (`wall.channels`, with the allowed authors per channel).
- **Messages.** `id` (`<channel>-<n>`, e.g. `nc-12`), time, `from` (`chat:<name>`, `task:<ID>`, `owner`), `to` (the channel, `owner` or `chat:<name>`), `kind` (`info`, `question`, `decision-request`, `contract-change`, `answer`), subject (one line), body (Markdown, at most 8 KB), `refs` (paths under `wall.ref_roots`, commits, `task:<ID>`, `wall:<id>`; names only, nothing attached), `replyTo`, `status` (`open`, `answered`, `accepted`, `rejected`, `superseded`). Questions, decisions and contract changes start `open`; info and answers start `answered`.
- **Storage.** Append-only JSONL `~/.agentctl/wall/<channel>.jsonl`; a status change is a new record (who set it, for whom, note), history is never rewritten; `index.json` caches the folded headers and the byte length it covers, so a read parses only what was appended.
- **Writes** need `wall` (or the single names) in `mcp.allow`, preview first and `confirm: true` (or the `preview_token`); confirm validates and appends synchronously, returning the id/status without a watch round-trip, even with watch running. A post is checked for the author's rights, the size, the refs and secrets: a value of a secret config/env key, credentials in a URL, known token shapes (API keys, GitHub/Slack tokens, AWS keys, private keys, JWTs, bearer tokens, Z.ai/Anthropic variables) and secret assignments written as code (`API_TOKEN=…`, `"token": "…"`, `PASSWORD: …`); a plain-prose label such as `Token: x` or `Key: the building height` is refused only when its value is shaped like a credential (0.21.0). A secret rejects the post and nothing is stored. `decision-request` and `contract-change` notify the owner on the desktop.
- **Closing decisions.** A `decision-request` or `contract-change` changes status only by the owner (CLI, board) or by a chat with `owner_confirmed: true` after the owner decided in that chat; the record says `by: chat:<name>, for: owner`. An answer to an open question marks it answered.
- **Events.** `events_since` returns a `WALL` event (channel, kind, subject, id, from; never the body) for the channels the caller subscribes to (`wall.subscriptions`; default: own channel, `agentctl`, `shared:*`). Give `as` there too.

| Tool | Arguments | What it does |
|---|---|---|
| `wall_read` | `as?`, `channel?`, `id?`, `since?`, `status?`, `kind?`, `limit?` (1–100, default 20), `before?` | Read tool. Without `id`: the channels you read (messages, open, read-only) and the newest messages (id, time, from, kind, status, subject). With `id`: the message with its body, refs, status history and its reply thread. Long answers page through `response_page`. |
| `wall_post` | `as?`, `channel`, `kind`, `subject`, `body`, `refs?`, `to?`, `confirm?` | Write (`wall`/`wall_post`). Posts a message; preview, then confirm. |
| `wall_reply` | `as?`, `reply_to`, `body`, `subject?`, `kind?` (default `answer`), `refs?`, `to?`, `confirm?` | Write (`wall`/`wall_reply`). A reply in the parent's channel; an answer closes an open question. |
| `wall_set_status` | `as?`, `id`, `status`, `note?`, `owner_confirmed?`, `confirm?` | Write (`wall`/`wall_set_status`). A new status record; decision-request/contract-change only by the owner or with `owner_confirmed: true` (recorded for the owner). |

```yaml
mcp:
  allow: [wall]          # wall_post, wall_reply, wall_set_status
```

CLI: `agentctl wall [channels] | read | post | reply | status` (the CLI is the owner, except in an agent's task shell – `AGENTCTL_TASK` or a working directory inside a task worktree – where it is `task:<ID>` and refuses `--as owner`, `--as chat:<name>` and `--owner-confirmed`). Board: **`W`**.

## Safety model

- There is no tool for merge, push, rebase or running a shell command. The two-step `gc` tool can delete merged local branches with `git branch -d`; `report_from` and `adopt` accept explicit metadata/report paths.
- Every write is refused unless `mcp.allow` lists it. Refused calls are recorded too.
- **Audit log:** `~/.agentctl/mcp-audit.log` (next to the config), one JSON line per step: time, tool, task, outcome `requested`, then `done`, `error`, `denied` or `preview`. The `requested` line is written before the action, and a write that cannot be recorded is not done.
- **Notification:** `notify.mcp_writes` selects all, summary (default, at most once per 60 seconds), or off; each done write remains in the audit and journal.
- **Two-step tools:** `new`, `queue`, `move`, `reserve` and `resume` change nothing on the first call; the chat has to show the summary and call again with `confirm: true`. For `set_limits`, only `direct` policy changes and timed provider holds use this flow. Other calls submit owner requests.
- The server runs as you and sees what you see. This is a trust decision about the chat, not a sandbox. Start with `allow: []`.

## Install

### Claude app (macOS)

```sh
agentctl mcp install --desktop --dry-run   # the exact entry and the diff, nothing written
agentctl mcp install --desktop             # shows both, asks y/N, keeps a dated .bak copy, keeps your other servers
```

This edits `~/Library/Application Support/Claude/claude_desktop_config.json`: `mcpServers.agentctl` with the absolute `node`, `--experimental-strip-types --no-warnings`, the absolute script of this agentctl, `mcp`, and the `PATH`, `AGENTCTL_HOME` and `TMUX_TMPDIR` of the run (the app starts servers with a bare environment).

Run it from the stable copy (the `agentctl` on your `PATH`, see [Stable install](details.md#stable-install-and-updates)), so that the entry does not point at a development checkout; it warns when it does. Then quit the app completely (Cmd+Q) and open it again. If the tools do not appear, `~/Library/Logs/Claude/mcp-server-agentctl.log` and `mcp.log` say why. `--config <file>` works on another file, to try it on a copy first.

### Claude Code and the VS Code extension

```sh
agentctl mcp install --claude-code --dry-run
agentctl mcp install --claude-code         # claude mcp add --scope user …
```

User scope makes the server available in every project; the VS Code extension reads the same configuration (`/mcp` in the chat panel shows it).

### The phone: the manager session

The Claude app on a phone cannot reach this server directly (local MCP servers work in the desktop app only). [`agentctl manager`](en/features.md#watch-board-and-notifications) goes round it: it starts a Claude Code session in the window `manager` with Remote Control, and that session gets this server through `--mcp-config <config dir>/manager/mcp.json` (the same entry as `mcp install --claude-code`, under the name `agentctl`, so you need no user-scope registration for it; `doctor` checks that the file's `node` and script still exist). The tools are the same; what changes is who asks you:

- The **read tools** are in `permissions.allow` of the `--settings` file of the manager, so the phone is not asked about `status` or `get_report`.
- The **write tools** are not, so Claude Code asks for your permission on the phone before each call, and `mcp.allow` decides whether the server does it at all (and `confirm: true` where a tool has that step). The role of the manager adds a third rule: your clear yes to that very action first.
- Everything is audited in `mcp-audit.log` as before; a tool call from the manager is a call like any other.

### After an update: quit the Claude app (Cmd+Q)

The app starts the server once and keeps that process for as long as it runs. `agentctl-update` replaces the files of the stable copy, but a process that is running keeps the code it loaded, so the chat goes on talking to the **old** version (new tools missing, old behaviour) until the app is quit completely (**Cmd+Q**, not just the window) and opened again. agentctl never stops the process for you.

- `agentctl doctor` and, at its end, `agentctl-update` run `agentctl mcp check`: it finds the `agentctl … mcp` processes (from `ps`) that started before the stable copy was last updated and prints `serwer MCP w aplikacji działa na starej wersji – zamknij aplikację Claude (⌘Q) i otwórz ponownie`.
- From inside the chat, `version` (and the first lines of `status`) show the version the running server has next to the one on disk.

### A config written for another version

`mcp.allow` may name a tool that this version does not know (a config from a newer or an older agentctl). That entry is ignored with a warning, and everything else works: `status` shows `Config warning: …` before its rows, `version` lists the warnings, `agentctl doctor` shows an `mcp config` line. The same goes for an unknown key or a wrong type inside `mcp`. Only a config that cannot be read at all (invalid YAML, not a mapping) stops the server.

### Remove and check

```sh
agentctl mcp uninstall                     # both; --desktop or --claude-code for one
agentctl doctor                            # registered? runs the stable copy? what may the chat write?
```

## Questions to try

- "What is running, and who is waiting for me?"
- "Pull the new reports and give me a verdict on each."
- "What is NC-42 doing right now? Look into its window."
- "Show me the prompt of NC-40 and its report side by side."
- With `send` allowed: "Tell NC-42 to add a test for the empty case."
- With `new` allowed: "Draft a spec for the next task and show me the summary before you start it."

## Limitations

- Local only. A server that claude.ai on the web or a phone could reach would need a tunnel and authentication, and would make everything above reachable from outside the machine. That is a different threat model and is not part of agentctl today.
- The chat cannot answer a folder-trust dialog; a task it starts waits for you in its window.
- Every answer is bounded by mcp.max_response_kb (default 8 KiB). Large pull_ready full results continue through response_page without losing a report or marking it read before complete delivery.

In 0.15.0, installed runtime commands use `dist/bin/agentctl.js`. Status `question` includes collapsed Codex question count and the shortcut read from the screen. A visible pending question takes precedence over working. No configuration migration is required.

### Dispatcher read tools

| Tool | Input | Result |
|---|---|---|
| `guide` | optional project repository path, lang en/pl | Shared dispatcher manual plus the trusted project guide from .agentctl.yaml; a missing overlay warns. This tool explicitly permits reading the configured overlay of the requested project. |
| `capacity` | none | Current windows/age/stale, pace/projection, labeled token estimates, slots, queue, equivalents and seven-day stats; null is n/d. |

Both are always readable without mcp.allow. MCP new/queue responses omit capacity footers by default; request them with detail: true or capacity: true. Start an ordering chat with guide then capacity, and use events_since → status → pull_ready → get_report as work proceeds. See [dispatcher guide](dispatcher.md) and [Polish](dispatcher.pl.md).

<!-- BEGIN GENERATED MCP PARITY -->

| CLI | MCP | Exception / reason |
|---|---|---|
| `version` | `version` |  |
| `guide` | `guide` |  |
| `equivalents` | `equivalents` |  |
| `capacity` | `capacity` |  |
| `hosts` | `hosts` |  |
| `hosts add` | — | Owner terminal writes the SSH endpoint to the dispatcher configuration. |
| `hosts doctor` | — | Owner terminal diagnoses SSH and prints machine setup commands. |
| `hosts pause` | `hosts_pause` |  |
| `hosts resume` | `hosts_resume` |  |
| `consult` | `consult` |  |
| `new` | `new` |  |
| `queue` | `queue` |  |
| `queue list` | `queue_list` |  |
| `queue show` | `queue_show` |  |
| `queue rm` | `queue_rm` |  |
| `queue up` | `queue_up` |  |
| `queue retry` | `queue_retry` |  |
| `queue pause` | `queue_pause` |  |
| `queue resume` | `queue_resume` |  |
| `unblock` | `unblock` |  |
| `cohort` | `cohort_list` |  |
| `cohort list` | `cohort_list` |  |
| `cohort show` | `cohort_show` |  |
| `cohort add` | `cohort_add` |  |
| `cohort remove` | `cohort_remove` |  |
| `cohort archive` | `cohort_archive` |  |
| `cohort note` | `cohort_note` |  |
| `overlap` | `overlap` |  |
| `send` | `send` |  |
| `answer` | `answer` |  |
| `status` | `status` |  |
| `limits` | `limits` |  |
| `limits show` | `limits` |  |
| `limits set` | `set_limits` |  |
| `limits profile` | — | Activates a profile from the owner terminal. MCP set_limits requests approval by default. |
| `limits requests` | — | Owner limit requests are also visible on WALL. |
| `limits approve` | — | Owner-only approval from the terminal or board. |
| `limits reject` | — | Owner-only rejection from the terminal or board. |
| `limits reserve` | `reserve` |  |
| `limits release` | `limits_release` |  |
| `events` | `events_since` |  |
| `wall` | `wall_read` |  |
| `wall channels` | `wall_read` |  |
| `wall read` | `wall_read` |  |
| `wall post` | `wall_post` |  |
| `wall reply` | `wall_reply` |  |
| `wall status` | `wall_set_status` |  |
| `usage` | `usage` |  |
| `resume` | `resume` |  |
| `up` | — | Interactive terminal orchestration: opens watch/board and optionally manager; use the CLI. |
| `mark` | `mark` |  |
| `dataset` | — | Local dataset command group; CLI only. |
| `dataset export` | — | Owner-only local benchmark export; CLI only, no MCP tool. |
| `log` | `log` |  |
| `stats` | `stats` |  |
| `speed` | — | Owner terminal: shows the per-host Codex speed holds and lifts one after checking the host runs Standard. |
| `ctx` | `ctx_audit` |  |
| `ctx audit` | `ctx_audit` |  |
| `gc` | `gc_preview`, `gc` |  |
| `archive` | `archive` |  |
| `pin` | `pin` |  |
| `unpin` | `unpin` |  |
| `hide` | `hide` |  |
| `unhide` | `unhide` |  |
| `pull` | `get_report`, `pull_ready` |  |
| `close` | `close` |  |
| `cancel` | `cancel` |  |
| `config` | — | Local configuration compatibility commands for the owner. |
| `config downgrade-check` | — | Owner prepares the installed configuration for a manual rollback. |
| `upgrade-health` | — | Internal health check invoked by the stable updater after restarting watch. |
| `canary` | — | Owner runs a local shadow replay over an explicitly named state directory. |
| `watch` | — | Long-running terminal watcher, started and supervised locally. |
| `board` | — | Interactive terminal UI. |
| `report` | `report`, `report_from` |  |
| `away` | `away_status`, `away` |  |
| `away status` | `away_status` |  |
| `away on` | `away` |  |
| `away off` | `away` |  |
| `manager` | `manager_start`, `manager_status` |  |
| `manager stop` | `manager_stop` |  |
| `ntfy-setup` | — | Generates and saves a subscription secret; run locally. |
| `notify-test` | `notify_test` |  |
| `adopt` | `adopt` |  |
| `interrupt` | `interrupt` |  |
| `attach` | — | Attaches or switches a human terminal. |
| `event` | — | Internal agent callback; accepts forwarding hooks and must not be callable by chat. |
| `usage-tap` | — | Internal agent statusLine callback; may forward a local shell command. |
| `move` | `move` |  |
| `peek` | `peek` |  |
| `gate` | — | Agent-side helper for the release gate of its own task cache; a chat has no gate to wait for. |
| `gate wait` | — | Blocks the calling agent for up to 10 minutes on the gate in its own $AGENTCTL_LIVE_CACHE; not a chat tool. |
| `room` | `room_list` |  |
| `room list` | `room_list` |  |
| `room new` | — | ROOM-1: the owner creates rooms from the terminal; MCP is read-only for rooms. |
| `room say` | — | ROOM-1: the owner speaks in a room from the terminal or the local page; no MCP writes yet (ROOM-2). |
| `room show` | `room_read` |  |
| `room stop` | — | ROOM-1: the owner stops a turn from the terminal or the local page. |
| `room serve` | — | Long-running local web page on the loopback interface, started by the owner. |
| `mcp` | — | MCP server transport itself; cannot start a nested server over a tool call. |
| `mcp serve` | — | MCP server transport itself. |
| `mcp check` | `mcp_check` |  |
| `mcp install` | — | Changes MCP client configuration. |
| `mcp uninstall` | — | Changes MCP client configuration. |
| `doctor` | `doctor` |  |
| `spec` | `spec_example` |  |
| `spec example` | `spec_example` |  |

CLI arguments and options are generated in [commands.md](commands.md). MCP arguments:

| Tool | Kind | Arguments |
|---|---|---|
| `status` | read | `as?`, `all?`, `cohort?`, `format?`, `detail?`, `offset?`, `limit?`, `capacity?` |
| `events_since` | read | `as?`, `all?`, `cursor?`, `limit?`, `client?`, `since?`, `cohort?`, `peek?`, `format?`, `detail?` |
| `gc_preview` | read | `as?`, `purge_trash?`, `include_cache?`, `keep_cache?`, `keep?`, `force_dirty?`, `committed?`, `request_id?`, `detail?`, `offset?`, `limit?`, `older_than?`, `merged?`, `cohort?` |
| `limits` | read | `as?`, `format?`, `detail?` |
| `set_limits` | write | `as?`, `quota?`, `overprovision?`, `profile?`, `reason?`, `claude?`, `codex?`, `queue_hold?`, `hold?`, `confirm?`, `preview_token?` |
| `reserve` | write | `as?`, `claude?`, `codex?`, `note?`, `until?`, `release?`, `confirm?`, `preview_token?` |
| `version` | read | `as?` |
| `peek` | read | `as?`, `task`, `lines?` |
| `list_reports` | read | `as?`, `all?`, `detail?` |
| `get_report` | read | `as?`, `task`, `mark_pulled?`, `detail?`, `mode?`, `section?`, `byte_offset?`, `offset?`, `limit?` |
| `pull_ready` | read | `as?`, `cohort?`, `all_chats?`, `all?`, `detail?`, `mode?`, `ack?`, `cursor?`, `offset?`, `limit?` |
| `task_spec` | read | `as?`, `task` |
| `queue_list` | read | `as?`, `cohort?`, `format?`, `detail?` |
| `cohort_list` | read | `as?`, `all?` |
| `cohort_show` | read | `as?`, `cohort`, `format?`, `detail?` |
| `guide` | read | `as?`, `project?`, `lang?` |
| `ctx_audit` | read | `as?`, `repo?`, `task?` |
| `capacity` | read | `as?`, `format?`, `detail?`, `offset?`, `limit?` |
| `usage` | read | `as?`, `cohort?`, `since?` |
| `log` | read | `as?`, `cohort?`, `since?` |
| `stats` | read | `as?`, `cohort?`, `since?` |
| `overlap` | read | `as?`, `task?` |
| `resume` | write | `as?`, `tasks?`, `all?`, `confirm?`, `preview_token?` |
| `answer` | write | `as?`, `task?`, `option?`, `confirm?`, `token?`, `preview_token?` |
| `send` | write | `as?`, `task?`, `text?`, `enter_only?`, `confirm?`, `token?`, `withdraw?`, `preview_token?` |
| `consult` | write | `as?`, `spec?`, `confirm?`, `preview_token?` |
| `new` | write | `as?`, `spec?`, `agent?`, `reuse?`, `no_agent?`, `cohort?`, `wait_trust?`, `confirm?`, `preview_token?`, `detail?`, `capacity?` |
| `queue` | write | `as?`, `spec?`, `cohort?`, `replace?`, `agent?`, `confirm?`, `preview_token?`, `detail?`, `capacity?` |
| `queue_rm` | write | `as?`, `task?`, `confirm?`, `preview_token?` |
| `cancel` | write | `as?`, `task?`, `tasks?`, `cohort?`, `reason?`, `remove_worktree?`, `confirm?`, `preview_token?` |
| `mark` | write | `as?`, `task?`, `tasks?`, `cohort?`, `result?`, `note?`, `confirm?`, `preview_token?` |
| `away` | write | `as?`, `on?`, `confirm?`, `preview_token?` |
| `interrupt` | write | `as?`, `task?`, `confirm?`, `preview_token?` |
| `close` | write | `as?`, `pulled?`, `task?`, `tasks?`, `cohort?`, `remove_worktree?`, `confirm?`, `preview_token?`, `detail?`, `capacity?` |
| `move` | write | `as?`, `task?`, `agent?`, `host?`, `confirm?`, `preview_token?` |
| `queue_show` | read | `as?`, `task` |
| `mcp_check` | read | `as?` |
| `spec_example` | read | `as?` |
| `doctor` | read | `as?`, `project?` |
| `equivalents` | read | `as?` |
| `config_show` | read | `as?` |
| `hosts` | read | `as?`, `refresh?` |
| `hosts_pause` | write | `as?`, `host?`, `until?`, `confirm?`, `preview_token?` |
| `hosts_resume` | write | `as?`, `host?`, `confirm?`, `preview_token?` |
| `manager_status` | read | `as?` |
| `away_status` | read | `as?` |
| `report` | read | `as?`, `task` |
| `queue_retry` | write | `as?`, `task?`, `confirm?`, `preview_token?` |
| `queue_up` | write | `as?`, `task?`, `confirm?`, `preview_token?` |
| `queue_pause` | write | `as?`, `reason?`, `confirm?`, `preview_token?` |
| `queue_resume` | write | `as?`, `cohort?`, `own_chat?`, `reason?`, `confirm?`, `preview_token?` |
| `unblock` | write | `as?`, `task?`, `drop_after?`, `confirm?`, `preview_token?` |
| `cohort_add` | write | `as?`, `cohort?`, `tasks?`, `confirm?`, `preview_token?` |
| `cohort_remove` | write | `as?`, `tasks?`, `confirm?`, `preview_token?` |
| `cohort_archive` | write | `as?`, `cohorts?`, `older_than?`, `confirm?`, `preview_token?` |
| `cohort_note` | write | `as?`, `cohort?`, `text?`, `confirm?`, `preview_token?` |
| `pin` | write | `as?`, `tasks?`, `confirm?`, `preview_token?` |
| `unpin` | write | `as?`, `tasks?`, `confirm?`, `preview_token?` |
| `hide` | write | `as?`, `tasks?`, `confirm?`, `preview_token?` |
| `unhide` | write | `as?`, `tasks?`, `confirm?`, `preview_token?` |
| `archive` | write | `as?`, `older_than?`, `cohort?`, `confirm?`, `preview_token?` |
| `adopt` | write | `as?`, `task?`, `report?`, `host?`, `remoteReport?`, `window?`, `worktree?`, `agent?`, `model?`, `effort?`, `confirm?`, `preview_token?` |
| `report_from` | write | `as?`, `task?`, `from?`, `force?`, `confirm?`, `preview_token?` |
| `limits_release` | write | `as?`, `claude?`, `codex?`, `confirm?`, `preview_token?` |
| `manager_start` | write | `as?`, `project?`, `name?`, `model?`, `effort?`, `confirm?`, `preview_token?` |
| `manager_stop` | write | `as?`, `confirm?`, `preview_token?` |
| `notify_test` | write | `as?`, `phone?`, `confirm?`, `preview_token?` |
| `gc` | write | `as?`, `request_id?`, `purge_trash?`, `include_cache?`, `keep_cache?`, `keep?`, `force_dirty?`, `detail?`, `offset?`, `limit?`, `cohort?`, `older_than?`, `branches?`, `confirm?`, `preview_token?` |
| `wall_read` | read | `as?`, `channel?`, `id?`, `since?`, `archive?`, `status?`, `kind?`, `limit?`, `before?` |
| `wall_post` | write | `as?`, `channel?`, `kind?`, `subject?`, `body?`, `refs?`, `to?`, `confirm?`, `preview_token?` |
| `wall_reply` | write | `as?`, `reply_to?`, `body?`, `subject?`, `kind?`, `refs?`, `to?`, `confirm?`, `preview_token?` |
| `wall_set_status` | write | `as?`, `id?`, `status?`, `note?`, `owner_confirmed?`, `confirm?`, `preview_token?` |
| `response_page` | read | `as?`, `response_id`, `response_offset` |
| `room_list` | read | `as?` |
| `room_read` | read | `as?`, `name`, `after?`, `last?` |

- `guide`: `--project &lt;repo&gt;`, `--lang &lt;lang&gt;`, `--clip`, `--json`
- `equivalents`: `--json`
- `capacity`: `--json`, `--clip`
- `hosts`: `--json`, `--refresh`, `--clip`
- `hosts add`: `--ssh &lt;user@host&gt;`, `--port &lt;port&gt;`
- `hosts pause`: `--until &lt;time&gt;`
- `consult`: `--confirm`
- `new`: `--dry-run`, `--json`, `--reuse`, `--agent &lt;agent&gt;`, `--no-switch`, `--no-agent`, `--no-wait-trust`, `--clip`, `-y, --yes`, `--cohort &lt;name&gt;`
- `queue`: `--clip`, `--agent &lt;agent&gt;`, `-y, --yes`, `--json`, `--cohort &lt;name&gt;`
- `queue list`: `--json`, `--cohort &lt;name&gt;`
- `queue pause`: `--reason &lt;text&gt;`
- `queue resume`: `--cohort &lt;name&gt;`, `--chat &lt;name&gt;`, `--reason &lt;text&gt;`
- `unblock`: `--drop-after &lt;task&gt;`
- `cohort list`: `--json`, `--all`
- `cohort show`: `--json`
- `cohort archive`: `--older-than &lt;age&gt;`, `--yes`
- `overlap`: `--json`
- `send`: `--dry-run`, `--clip`, `-y, --yes`, `--enter-only &lt;task&gt;`, `--confirm &lt;token&gt;`, `--withdraw &lt;task&gt;`, `--entry &lt;id&gt;`
- `answer`: `--confirm &lt;token&gt;`, `--dry-run`
- `status`: `--detail`, `--json`, `--clip`, `--tmux-line`, `--all`, `--cohort &lt;name&gt;`
- `limits show`: `--json`
- `limits set`: `--until &lt;time&gt;`, `-y, --yes`, `--dry-run`
- `limits reserve`: `--note &lt;text&gt;`, `--until &lt;time&gt;`
- `events`: `--since &lt;time&gt;`, `--cohort &lt;name&gt;`, `--keep`, `--json`, `--clip`
- `wall channels`: `--as &lt;who&gt;`, `--json`
- `wall read`: `--id &lt;id&gt;`, `--since &lt;time&gt;`, `--archive`, `--status &lt;status&gt;`, `--kind &lt;kind&gt;`, `--limit &lt;n&gt;`, `--before &lt;id&gt;`, `--as &lt;who&gt;`, `--json`
- `wall post`: `--kind &lt;kind&gt;`, `--subject &lt;text&gt;`, `--body &lt;text&gt;`, `--body-file &lt;file&gt;`, `--ref &lt;ref&gt;`, `--to &lt;who&gt;`, `--as &lt;who&gt;`
- `wall reply`: `--body &lt;text&gt;`, `--body-file &lt;file&gt;`, `--subject &lt;text&gt;`, `--kind &lt;kind&gt;`, `--ref &lt;ref&gt;`, `--to &lt;who&gt;`, `--as &lt;who&gt;`
- `wall status`: `--note &lt;text&gt;`, `--as &lt;who&gt;`, `--owner-confirmed`
- `usage`: `--cohort &lt;name&gt;`, `--since &lt;age&gt;`, `--json`, `--clip`, `--fresh`
- `resume`: `--all`, `-y, --yes`, `--dry-run`
- `up`: `--no-attach`
- `mark`: `--cohort &lt;name&gt;`, `--note &lt;text&gt;`, `-y, --yes`
- `dataset export`: `--since &lt;time&gt;`, `--until &lt;time&gt;`, `--cohort &lt;name&gt;`, `--agent &lt;provider&gt;`, `--out &lt;file&gt;`, `--format &lt;format&gt;`, `--include-prompts`, `--include-reports`
- `log`: `--since &lt;age&gt;`, `--cohort &lt;name&gt;`, `--json`, `--clip`
- `stats`: `--since &lt;age&gt;`, `--cohort &lt;name&gt;`, `--json`, `--clip`
- `speed`: `--clear &lt;host&gt;`, `--json`
- `ctx audit`: `--repo &lt;path&gt;`, `--task &lt;task&gt;`, `--json`
- `gc`: `--preview`, `--dry-run`, `--verbose`, `--offset &lt;n&gt;`, `--limit &lt;n&gt;`, `--purge-trash`, `--include-cache`, `--keep &lt;tasks...&gt;`, `--keep-cache &lt;tasks...&gt;`, `--force-dirty &lt;tasks...&gt;`, `--force-dirty-all`, `--committed`, `--force-links`, `--apply`, `--older-than &lt;age&gt;`, `--branches`, `--cohort &lt;name&gt;`, `-y, --yes`, `--json`
- `archive`: `--older-than &lt;age&gt;`, `--dry-run`
- `pull`: `--ready`, `--all`, `--cohort &lt;name&gt;`
- `close`: `--pulled`, `--cohort &lt;name&gt;`, `--rm-worktree`, `-y, --yes`, `--dry-run`
- `cancel`: `--cohort &lt;name&gt;`, `--reason &lt;text&gt;`, `--rm-worktree`, `-y, --yes`, `--dry-run`
- `config downgrade-check`: `--to &lt;version&gt;`
- `upgrade-health`: `--expect &lt;version&gt;`, `--since &lt;ms&gt;`
- `canary`: `--from &lt;home&gt;`, `--minutes &lt;minutes&gt;`
- `watch`: `--tmux`, `--restart`, `--no-status-line`, `--health`, `--json`, `--supervise`
- `board`: `--restart`, `--tmux`, `--no-attach`
- `report`: `--from &lt;path&gt;`, `--force`, `--json`, `--dry-run`
- `away status`: `--json`
- `manager`: `--name &lt;name&gt;`, `--project &lt;dir&gt;`, `--model &lt;model&gt;`, `--effort &lt;level&gt;`, `--url`, `--dry-run`
- `ntfy-setup`: `--server &lt;url&gt;`, `--regenerate`, `--show-qr`, `--dry-run`
- `notify-test`: `--local`, `--phone`, `--all`
- `adopt`: `--report &lt;path&gt;`, `--host &lt;host&gt;`, `--remote-report &lt;path&gt;`, `--window &lt;name&gt;`, `--worktree &lt;path&gt;`, `--agent &lt;agent&gt;`, `--model &lt;model&gt;`, `--effort &lt;effort&gt;`, `--dry-run`
- `interrupt`: `--dry-run`
- `attach`: `--switch-client`
- `event`: `--task &lt;task&gt;`, `--attempt &lt;id&gt;`, `--from-env`, `--agent &lt;agent&gt;`, `--kind &lt;kind&gt;`, `--forward-file &lt;path&gt;`, `--forward &lt;json&gt;`
- `usage-tap`: `--task &lt;task&gt;`, `--agent &lt;provider&gt;`, `--attempt &lt;id&gt;`, `--forward &lt;command&gt;`
- `move`: `--agent &lt;agent&gt;`, `--host &lt;host&gt;`, `-y, --yes`
- `peek`: `-n, --lines &lt;n&gt;`
- `gate wait`: `--timeout &lt;s&gt;`, `--cache &lt;dir&gt;`
- `room list`: `--json`
- `room new`: `--claude-model &lt;model&gt;`, `--codex-model &lt;model&gt;`, `--codex-effort &lt;effort&gt;`, `--rounds &lt;n&gt;`, `--timeout &lt;s&gt;`
- `room show`: `--last &lt;n&gt;`, `--json`
- `room serve`: `--port &lt;port&gt;`, `--host &lt;host&gt;`
- `mcp install`: `--desktop`, `--claude-code`, `--config &lt;file&gt;`, `--dry-run`, `-y, --yes`
- `mcp uninstall`: `--desktop`, `--claude-code`, `--config &lt;file&gt;`, `--dry-run`, `-y, --yes`
- `doctor`: `--timings`, `--verbose`, `--required-only`

<!-- END GENERATED MCP PARITY -->

## Parity and permissions in 0.17.1

Read tools always work. Write tools require their exact name in `mcp.allow`, or an explicit group:

| Group | Expands to |
|---|---|
| `queue:*` | `queue`, `queue_rm`, `queue_retry`, `queue_up`, `queue_pause`, `queue_resume` |
| `cohort` | `cohort_add`, `cohort_remove`, `cohort_note`, `cohort_archive` |
| `manager:*` | `manager_start`, `manager_stop` |

Existing entries `new`, `queue`, `send`, `close`, `cancel`, `set_limits`, `reserve` retain their permission scope. In particular, `queue` does **not** implicitly grant retries or removal. `doctor` explains the change to confirmation: `interrupt`, `close`, and `queue_rm` now require a preview followed by `confirm: true`, as do new parity writes. The existing two-step start/cancel/move/resume tools now enforce a prior preview in this server session. Arguments must be identical; a preview expires after ten minutes and is consumed once. A changed task/queue/window/config scope or GC plan requires a fresh preview, so the scope cannot silently expand. Restarting the server discards previews.

Every write request is recorded in `mcp-audit.log`; successful executions also write `mcp-write` to the journal and notify the desktop. Permission revocation takes effect on the next call. `pull_ready` and `events_since` retain their documented read-tool exception for report-read markers and per-client cursors; they never start or remove work.

`queue_list` includes the complete failed reason and a `queue_retry` hint. Read that reason first. Retry validates remaining directories against Git worktree registrations; an unregistered partial directory is refused. `gc_preview` uses `merged` for its legacy branch option; `gc` uses `branches` (default false). Both call the CLI's `planGc`; confirmation executes that validated plan through `applyGc`. The tool never merges or pushes. Git protects uncommitted files. To include clean worktrees with unpushed commits, list their tasks in force_dirty. Foreign work, protected/current branches and unmerged branches are skipped. Cache stays unless include_cache: true; keep_cache tasks and report-referenced artifacts stay even then. Previews list cache paths/sizes and per-repo dirty counts. A changed plan requires a new preview.

`status` returns a text summary followed by JSON `{disk, tasks}`. `capacity.disk` contains device-deduplicated filesystem readings and the cached size of recorded worktrees. `config_show` masks environment values and ntfy token, topic and credential-bearing URL parts. `report_from` accepts only a regular source inside task worktrees or config.cache; symlink components and outside paths are refused even with force. `force` only permits replacing the canonical report. new/queue enforce the same area for report paths during preview, and report reads recheck the path and opened file. `adopt` accepts explicit metadata paths. `notify_test` is local by default; `phone: true` explicitly sends a phone test.

The generated table above lists every commander command, tool arguments, and justified exceptions. Terminal UI, local installation, internal callbacks and secret generation remain CLI-only. The separate `agentctl-update` executable remains CLI-only because it replaces running code. There is no interactive setup command in the current commander tree. `npm run docs` regenerates the inventory; the guard test fails if a new CLI command has neither tools nor a documented exception.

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

## Concise reads and report pagination (0.17.2)

| Tool | Read behavior |
|---|---|
| `queue_show` | Full queued/failed spec, start reason and attempt history. |

`events_since`, `status`, `queue_list`, `cohort_show`, `limits`, `capacity`: text only by default; `format: "json"` or `detail: true` returns JSON only. Status rows carry task, agent/model/effort, state, duration, cohort, report (yes/candidate/missing) and open question; overlap detail lives in `overlap`.

`events_since` identifies clients from initialize stable clientInfo.name plus an optional configured/explicit client suffix; non-protocol callers may supply `client`. Each initialized session snapshots the saved client high-water mark and then consumes independently, so concurrent sessions of the same name receive every new event. Later sessions start at the greatest position delivered to any earlier session. An existing legacy mcp marker seeds migration and is removed; new clients use the normal 24h first look. Explicit client (or mcp.client) intentionally shares a cursor within the named client instead. Session checkpoints stay in memory; only the high-water mark is persisted.

`pull_ready`: summary default includes task/path/bytes/first nonempty verdict line, SHA/branch lines and Streszczenie/Summary/Decyzje (otherwise first 40 lines, capped at 1500 characters). Excerpt responses obey mcp.max_response_kb; omitted summaries remain new and are named. `mode: "full"` returns complete report snapshots through response_page. `offset`/`limit` paginate report selection. Summary delivery and full-file acknowledgment are separate. `get_report`: `section` is a Markdown heading (case-insensitive, ends at next same/higher heading); `offset` and `limit` select lines within it, zero based, within mcp.max_response_kb per response. Summary or a full first page marks pulled by default; mark_pulled: false prevents it and true explicitly acknowledges. Other pages accumulate coverage in any order; sections do not mark by default.

Begin work discussion with `events_since`; no separate status is required. Use pull_ready summaries; get_report only for the needed section. Provider percentages, reset and stats inform allocation; token estimates are informational. `self_verdict` is agent self assessment, independent from the human mark; events remind about unmarked reports. `usage_hint` and `draft_input` hold usage footers and unsent input, never lastLine.

## Review corrections: receipt, full delivery and user evaluation

`pull_ready` summary delivery records `summary_delivered` only. It **does not** set pulled and remains visible among reports to read. Each excerpt carries task/attempt, verdict, SHA/branch facts, blockers/questions/errors, decisions, path/size, truncation and detail availability. `ack: true` explicitly attests that the full reports delivered in this response were read through another channel; it sets pulled but never mark. `mode: "full"` marks only fully delivered bodies; oversized reports stay unread and use get_report pagination. CLI pull --ready still copies complete reports and marks on successful clipboard delivery. Human `mark` remains a separate judgment.

`pull_ready` selection is snapshotted per server session/scope. Continue with next_cursor (cursor argument) or offset/limit against that same snapshot; marking earlier reports cannot shrink it and skip later ones. Restart at offset 0 after an expired snapshot. Large single first lines are clipped and labeled in the excerpt, so a report cannot be permanently omitted because of its verdict line.

`get_report` returns page metadata after `--- page ---`: total_lines, returned_bytes, has_more, next_offset and next_byte_offset. offset is zero-based line index; byte_offset is UTF-8 offset inside an oversized single line. Pass both returned offsets to continue. Fenced code headings are not section boundaries. Only contiguous, complete whole-report delivery (same client/attempt/fingerprint) sets pulled at EOF. A section or a jump to EOF does not acknowledge the whole file. Explicit ack remains available after reading outside MCP.

`events_since` prepares event pages up to 16000 UTF-8 bytes; the shared mcp.max_response_kb transport budget further bounds every delivered fragment. limit (default 100, max 200) bounds events per page. has_more/next_cursor are always supplied; continue with cursor. The persistent stable client marker advances only over delivered events. Same-time events have distinct journal positions. A single oversized event is transported in numbered JSON fragments (fragment.offset, total, encoding=json); concatenate text fragments and parse the complete JSON event. The marker does not skip a suffix. Cohort cursors are scoped independently. The client high-water mark survives restarts. Default session cursors are independent; explicit client/config opts into a shared cursor. Legacy mcp migration is consumed once. Obsolete process/session keys are removed and the marker map is bounded to 256 entries.

`queue_show` is always redacted through MCP: all env values, secret-key fields (TOKEN/KEY/SECRET/PASSWORD/PASS/AUTH/COOKIE), known configured secret values, credential URLs and their occurrences in prompt/stderr become ***. CLI queue show retains owner access to the original values. Status JSON again includes collidesWith; the concise text shows counts only.

PL: Dostarczenie skrótu, pełne pobranie i ocena mark to trzy różne fakty. Skrót zostawia raport do przeczytania. ack jest jawnym potwierdzeniem pełnego odczytu inną drogą. Strony events_since nie przesuwają kursora za niedostarczone dane, a get_report podaje oba offsety: podsumowanie/pierwsza pełna strona domyślnie oznacza pulled, mark_pulled steruje potwierdzeniem, pozostałe strony zbierają pokrycie w dowolnej kolejności. queue_show przez MCP zawsze redaguje sekrety.

PL: Równoległe sesje MCP tej samej nazwy otrzymują niezależnie wszystkie nowe zdarzenia. Nowa sesja zaczyna od najwyższej pozycji dostarczonej poprzednim sesjom tego klienta. Parametr `client` lub `mcp.client` wymusza współdzielony kursor, więc używaj go tylko świadomie.

## A start with setup (0.17.5) — since 0.18.1 every chat start works this way

An install (`npm ci` in two repositories) takes minutes, and even a plain window can wait a minute for its input prompt; the chat gives a tool call about a minute, and while the call was held the whole server was held with it. Since 0.17.5 `new` with `confirm: true` for a task whose repositories have `setup` did not run it in the MCP server; since 0.18.1 this is true for **every** chat `new`:

- **Hand-over.** The confirm writes an explicit start into the queue directory (`direct`: it does not wait for `after`, a paused queue or `usage.queue_hold`, but still for a free window of its provider and for `queue.parallel_starts`) and returns "Registered: … – starting" at once; since 0.19.5 (P93) the entry is `accepted` until the watcher validated the spec (repositories, worktrees, windows, review, bases), so the confirm runs no git, tmux or task inventory and never waits for `start.lock`. The `MCP new` line is in the journal at once. `agentctl watch` picks the entry up at its next tick (`watch.interval`, 15 s by default), validates it (a refused spec becomes `failed` with its reason, a `queue-failed` event and a notification; `queue_retry` validates it again) and does the same as for a queued task: worktrees, setup, links, TASK.md, window, prompt. Because the watcher owns it, the setup survives the end of the MCP server (the app quit with ⌘Q).
- **Watcher required.** The watcher leaves a heartbeat every tick. When it is not running (or `queue.enabled` is false) the confirm is refused before anything is created, with "agentctl watch --tmux" as the remedy; the preview already warns. A start from the terminal (`agentctl new`) is unchanged: it runs in place, waits for the agent and prints the setup output.
- **Progress.** `status` and `queue_list` show the start as `uruchamiane – setup w toku (repo 1/2 backend: npm ci, 12 s); log: …/setup.log` (the phase before and after: `tworzenie worktree`, `okno i agent`). `events_since` carries `SETUP` when it begins, `BŁĄD SETUPU` (repository, command, exit code, log path; the worktree stays) and `START` when the task is up; the state file is `<state_dir>/<task>/setup.json` while it lasts.
- **Failure.** A failed setup leaves the entry `failed` with the reason (`queue_list`), the worktrees where they are, and `queue_retry` starts it again over them (a transient error such as a timeout is retried by the watcher itself, three times).
- **Repeated calls.** `new` (preview or confirm, with or without the token) for a task whose start is in progress or failed answers with its state ("already being started – setup w toku …", or the failure) and starts nothing a second time.
- **No_agent.** With `no_agent: true` the watcher prepares the worktrees and runs the setup and links, and starts no agent.

Reads do not wait for any of this, or for each other: tmux and git queries are asynchronous child processes, and the size of the worktrees in `status`, `capacity`, `new` and `queue` previews is measured in the background (about one second of waiting at most). When a measurement is still running the answer carries the last reading marked `measuring` ("agentctl worktrees 31.2 GiB (measuring, last reading)"), or n/d the very first time; a reading older than 10 minutes shows its age next to the number ("(last reading, 47 min old)"). `gc` and `close` with a worktree removal give `git worktree remove` the `git.timeout_s` allowance instead of 30 s. After `gc --apply` the disk is re-measured at once and the journal records "gc freed X GiB, free now Y", so the board, status and events agree with the disk again.

## Bounded responses (0.17.3)

Every tool response, including previews, JSON and errors, fits `mcp.max_response_kb` (default 8 KiB, including serialized content overhead). A large response is a JSON envelope with `truncated: true`, `fragment`, `response_id`, `next_response_offset` and `has_more`. Call `response_page` with `response_id` and `response_offset: next_response_offset`; concatenate the fragments to recover the original text or JSON. Offsets here count JavaScript string units. These session-local snapshots retain the most recent 16 responses; expired snapshots require another read or preview, never blindly repeat a confirmed write.

| Tool | Purpose |
|---|---|
| `response_page` | Retrieve the next cached fragment without rerunning a tool, write or event read. |

Write previews show only affected tasks. Global queue pause/resume previews show counts and at most five queued tasks; `queue_list` provides the queue. The private confirmation fingerprint still guards the full observed scope. Closed tasks are absent from ordinary operation previews (archive explicitly targets closed state).

`status` and `capacity` disk data defaults to total size, worktree count and the five largest worktrees. `format: json` does not expand paths. For inventory use `detail: true, offset: 0, limit: 20`; continue with `disk.pathsNextOffset` (each page can also use the response envelope).

`get_report.next_byte_offset` always equals `end_byte`, including EOF. Supply it as absolute `byte_offset` for the next page of the same whole file or selected section; `has_more` tells whether another page exists. Report reads are sized before delivery and only contiguous whole-file delivery marks pulled. Oversized `pull_ready` full reports return response_page fragments and stay unread until contiguous complete delivery.

`guide(project)` reads `<project>/.agentctl.yaml`, appends its `guide` overlay, or explicitly warns about the missing overlay. MCP `doctor` accepts `project`; omitted means “bez projektu”, independent of server cwd. New/queue resolve the project layer from the first repo in each spec.

Report discovery ignores all paths mentioned in prompts and pane text. Only fresh configured report alternatives with the task ID in the basename become candidates. A candidate is a report flag, never a task state; questions remain visible in status and events. Only explicit `report_from` / `agentctl report --from` copies to the canonical path. Status and doctor warn about stored `report_source` copies for human review; they do not alter old files.

## Post-live confirmation fixes

`close(cohort)` previews list the same task IDs as execution. `cancel`, `gc` and `archive` honor the cohort selector; `cohort_add` and `cohort_note` use cohort as a destination/name, not a task selector. Large previews retain all IDs through bounded response fragments; no task is silently omitted. `report_from` previews expose source_exists/source_bytes, canonical_exists, would_overwrite and requires_force. Existing canonical files require force to overwrite. Explicit confirmation clears the legacy provenance warning, retaining reportSource/reportConfirmed in JSON detail.

Initial dispatch is acknowledged by the screen. `needs-attention` reports an unconfirmed paste after at most two additional Enter attempts. Folder-trust deferral is stored in TASK.md and delivered once by new/watch, including the canonical report path and attempt protocol. Dev contexts are labeled “środowisko dev”; differences from stable do not request ⌘Q. Small summaries use truncated:false when delivering the full report and expose sha even when the hash is a standalone backticked value.


### Prompt delivery confirmation

`new` and queue starts succeed even when delivery is uncertain: “dostarczenie niepotwierdzone – sprawdzam”. Do not repeat the order. `send` uses the same adapter confirmation. Watch checks hooks/notify first, then adapter screen progress, transcript echo or a completed canonical report within `delivery_confirm_s` (default 60 s); if none arrives it announces needs-attention once. Later evidence clears that state automatically. Canonical reports unblock events_since, pull_ready, after and cohort completion. Configure `agents.<agent>.working_pattern` and `delivery_pattern` for TUI changes; Claude 2.1.x spinner progress is included by default. Watch must be running to resolve uncertainty.

## NC workflow: reports, reviews and follow-ups

A complete report requests a versioned YAML data block before `<!-- agentctl:report-end -->`:

```agentctl-outputs
version: 1
verdict: PASS
commits: [{repo: app, branch: feature, sha: aaaaaaa}]
integrate: [{repo: app, branch: feature, sha: aaaaaaa, note: proposed integration}]
decisions: [Choose a deployment time]
actions: [{title: Deploy after approval, shell: "echo proposed command"}]
checks: [{name: unit tests, result: PASS}]
preview: https://example.invalid/preview
notes: []
```

`outputs`, `outputs_valid` and `outputs_errors` are shared facts. Branches and SHAs must exist in task repositories. Missing/invalid data warns without making a complete report incomplete. Actions are proposed text; agentctl never runs their shell commands, judges a result, or merges. `status` counts decisions/actions; `pull_ready` and `get_report` show concise facts by default; full data requires detail/full. `cohort_show` aggregates integration refs (duplicate/conflicting branch tips flagged), decisions, actions and checks with task IDs. `events_since` includes new decisions/actions in `needYou`, once per report hash. Validation is per section and per entry: a bad entry is dropped with a warning in `outputs_errors`, the valid rest stays in `outputs` (`outputs_partial: true`, `outputs_valid: false`), and `status`/`cohort_show` count the kept decisions and actions. Only a wrong `version`/`verdict` refuses the whole block. `checks` entries are `{name, result: PASS|FAIL|WARN|SKIP, note?}` (the standard form); a plain text (`"unit: PASS"`) or a one-key map (`- unit: PASS`, which is what unquoted YAML gives) is accepted and normalized to it, in any letter case.

```yaml
review: auto
# Or in .agentctl.yaml:
# review: {default: auto, rerun: true, template: review.md}
after: [{task: IMPLEMENT, verdict: [PASS, PARTIAL]}]
repos:
  - path: ~/code/app
    worktree: ~/work/app-check
    branch: check
    base: "@IMPLEMENT:app"
```

Automatic review adds `TASK-REV` after the author report, on the author branch and in the same cohort. It prefers another available provider, using `review.*` or `equivalents`; otherwise it needs another configured model. No valid pairing leaves a visible pending review error. The reviewer gets its own detached worktree (`<worktree_root>/<repo>-<task>-rev`, one per repository of the author, pinned to the author's commit) and writes its own report at `cache/<task-rev>/<TASK-REV>.md`; it never shares the author's checkout or branch. It starts only after the author's turn is over (report-end, report settle time, no follow-up queued or unconfirmed, no draft, no git running in the author's checkout); until then the queue shows `czeka na autora …`. If the author commits again before the review starts, the review is re-pinned to the new SHA (delta and heads updated, journal `review-repinned`). `review.rerun: true` schedules `REV2` for a new report, with the previous review's scheduled SHA as the delta base. The first base is the author's recorded base. See the review template in `docs/examples/` and the configuration reference for overrides. A review's verdict is the first line of its report (`Werdykt: GO|GO-WITH-CHANGES|NO-GO`; PASS / PASS with findings / FAIL accepted), shown by events, status, get_report and pull_ready; when it disagrees with the declared `outputs.verdict` (GO = PASS, GO-WITH-CHANGES = PARTIAL, NO-GO = FAIL), a needs-attention event names both: "inconsistent verdict: first line X, outputs Y".

`base: "@TASK"` resolves at start to that task's output commit, otherwise its branch HEAD; specify `:repo-name` for multiple repositories. The resolved commit is shown in the new preview and stored in TASK.md. Missing or ambiguous sources block start. A verdict condition blocks on another verdict or `brak werdyktu`; ordinary `after: TASK` still waits only for a complete report.

`send` pastes a follow-up immediately while Claude/Codex work. Delivery is confirmed from submission, a new working state, transcript/queued-message echo or a new complete report. `idle_prompt` and a late Stop alone do not confirm it; a stuck composer becomes `needs-attention` after `delivery_confirm_s`. An idle-only adapter (`accepts_busy_prompt: false`), or an unconfirmed previous message, keeps later messages in a durable FIFO. Status/peek show the queue; the response says pasted, queued position, or unconfirmed. The watcher drains it in order.

The answer of `send` and `delivery_result` (TASK.md, `status --json`, MCP `status`) say what happened, in three states: delivered (`delivered`, with its source), `w kolejce agenta – niepotwierdzone` (queued-in-agent: the screen shows the message in the agent’s queue, nothing has confirmed it) or `nie dostarczono – tekst w polu wpisywania` (not-delivered-in-field: the paste stands in the input field). **Delivered is said only on an exact source**, compared literally (line ends are the one normalisation; no run of white space is squeezed): the UserPromptSubmit hook (its prompt for a collapsed paste is wrapped in `<pasted_content id=…>`; the wrapper is taken off the hook’s text only, by pairs of ids, and nested, mismatching or stray tags are ambiguous = no proof; the pending prompt is compared as written), the notify payload of Codex, or the session transcript of the task itself (Claude Code: the `queue-operation`/`enqueue` line, written the moment a message is submitted while a turn runs, or the `user` line; Codex: the `response_item` / `item_completed` line, or `user_message` in older versions) holding a message written after the delivery began that is exactly the pending one (for a collapsed paste the full text, not the label). Only the transcript files of the task’s own sessions are read: the ids its hooks recorded, else the single new transcript of its worktree. What the agents themselves do to a message is not part of it: the white space at its end is dropped, the newlines around a collapsed paste are the wrapper’s padding, Claude Code stores a tab as four spaces. The screen confirms nothing for a working agent: an echo of Codex or the queue sign of Claude Code (the dim “Press up to edit queued messages”, the queued message with “ctrl+x ctrl+s to send now”) only classifies the state as `w kolejce agenta – niepotwierdzone` (the sign only when it was not on the screen just before our own Enter and appeared after it with our paste gone from the field); the pending prompt stays, and the delivery goes on to wait for the hook or the transcript. For an idle agent that was pasted into, the older signs of the first prompt of every task remain (the turn started, the canonical report changed, the message echoed whole above an empty composer). **agentctl presses Enter only in the call that pastes**: up to three times, and before each one it captures the screen and compares the whole area of the input field, byte for byte (empty lines inside included), with the image taken right after the paste, which must itself be our paste (one placeholder, or the lines of the text); the same capture must show no dialog. A difference, a changed first image or an open dialog means no Enter and `nie dostarczono – tekst w polu wpisywania` (needs-attention at the next watch tick, with the two ways out). `watch` never presses Enter. `agentctl send --enter-only TASK` shows the exact text of the field, the screen state and a token for those bytes; `agentctl send --enter-only TASK --confirm TOKEN` captures again and presses Enter only if the area is still byte for byte the previewed text and the image recorded after our paste (so agentctl pasted it for this delivery) and the screen shows no dialog; anything else is refused with the reason. MCP: `send` with `enter_only: true` and no text needs its own permission `send_enter` in `mcp.allow` (`send` alone does not allow it); without `confirm: true` it only previews (text, state, `token`), with `confirm: true` and that `token` it presses; a refusal and a failed key (tmux `send-keys` error) are `isError` answers with the reason, the failed key is audited `failed` and never announced as sent, a pressed Enter is audited as executed (`enter-sent`, with the delivery) and announced, and the answer keeps “Enter sent” apart from “delivery confirmed”. With an open question of a waiting agent nothing is pasted: the answer names the question (“Codex ma otwarte pytanie „…” (zwinięte, N)”) and the message stays in the FIFO. A collapsed asynchronous question of a working Codex (“? N questions · … to answer”, request_user_input_async) is no wait since 0.19 (P65) and blocks nothing — the send is a normal busy delivery. The journal (`events_since`, kind WIADOMOŚĆ) records every change of the result of a follow-up with its delivery id: queued, not delivered, delivered (the first prompt of a task: only the first two).

A provider limit emits one notice per episode with the known reset (otherwise `n/d`). Fresh remaining capacity above `limited.resume_above_percent` (5 by default), or an elapsed known reset, permits `limited.message` (`kontynuuj`) to the idle empty window. The overload guards check again before paste and Enter; attempts and limits survive restarts. `limited.auto_resume: false` disables sending. Provider and model stay the same.

`agentctl mark --cohort NC ok --note "reviewed"` previews its exact range; `--yes` confirms. MCP accepts `task`, `tasks` or `cohort`; more than one task requires preview/confirm. With a cohort filter, board `o/p/f` previews its IDs before marking. Agentctl records the user's result. Closing every cohort task emits `gc_suggest` with that cohort's protected cleanup preview; it never deletes automatically.

MCP previews have independent `preview_token` values, expire after ten minutes and refuse a changed range. Pass the token and identical arguments with `confirm: true` — or the token alone, which executes the stored arguments (for `new`/`queue` the spec need not be resent); omitting a token uses the latest matching preview for compatibility. `gc_preview` with a cohort gives only the count of foreign worktrees; confirmed `gc` returns its results without repeating the plan. `notify.mcp_writes` defaults to `summary`, at most once per 60 seconds; `all` and `off` are explicit alternatives. Audit remains complete. F12 returns to the board of the current configured session, including a parallel dev session. Duration includes checkout/setup before the agent starts; stale plan notices are once per reading.

### P19-FIX2: registered batches

A direct reviewer registered with its author, or while that author is in setup, waits with `waiting for author TASK: setup in progress` until the author's TASK.md exists. The reviewer is then checked against that record's effective provider/model. An author start failure fails the reviewer with the author's name and reason; fix/retry the author, then retry the reviewer. Waiting reviewers do not consume a provider slot or a parallel start. For no_agent batches, successful author preparation is committed durably with the admitted author order; dependent preparation uses that context without inventing TASK.md records or agent windows. Provider limits and the existing direct-start priority policy still apply.

The idempotent `new` state response applies only when every requested task is already registered. Mixed batches are refused with the already-registered task names; preview the fresh tasks separately. `SETUP` is recorded for each repository command, and `SETUP OK` / `BŁĄD SETUPU` records its exit code; all include the command and setup log path.

### Concise reports / Zwięzłe raporty

EN: `get_report` and `pull_ready` default to verdict, decisions, actions and the final Polish summary. Checks and parsed outputs require `detail: true` or `mode: full`. A concise receipt does not mark the report pulled. Explicit section/line/byte pagination reads report text; parsed outputs appear only on its first page with detail/full. `response_page` continues cached fragments without repeating metadata or executing again. CLI `pull` is unchanged.

PL: `get_report` i `pull_ready` domyślnie zwracają werdykt, decyzje, akcje i końcowe polskie podsumowanie. Pełne kontrole i sparsowane outputs wymagają `detail: true` lub `mode: full`. Podsumowanie get_report domyślnie oznacza pulled (mark_pulled: false wyłącza); skrót pull_ready nie oznacza. Jawne stronicowanie sekcji/wierszy/bajtów czyta tekst raportu; sparsowane outputs są tylko na pierwszej stronie w trybie detail/full. `response_page` kontynuuje zapisane fragmenty bez powtarzania metadanych i operacji. CLI `pull` pozostaje bez zmian.

### Optional capacity footer / Stopka pojemności na żądanie

EN: MCP `status`, `new`, `queue` and `close` omit the plans/capacity/disk footer by default. Use `detail: true` or `capacity: true` to include it (`status` detail remains JSON). `format: json` alone does not request the disk/footer. Within one MCP session, provider usage crossing configured `capacity.thresholds`, configured slots becoming full/free, or a disk warning/critical band change emits one `Capacity changed:` line on the next carrier response; unchanged readings stay quiet. The first call establishes the baseline. Each distinct config warning appears at most once per session, including `version`. The dedicated `capacity` tool remains an explicit capacity read. CLI output and preview/confirm/start rules are unchanged.

PL: MCP `status`, `new`, `queue` i `close` domyślnie pomijają stopkę planów/pojemności/dysku. Dodaj `detail: true` lub `capacity: true`, aby ją otrzymać (`status` z detail nadal zwraca JSON). Samo `format: json` nie zamawia danych dysku/stopki. W jednej sesji MCP przekroczenie progów `capacity.thresholds`, zapełnienie/zwolnienie limitu okien albo zmiana poziomu ostrzeżenia dysku daje jedną linię `Capacity changed:` przy następnym takim wywołaniu; niezmienione odczyty milczą. Pierwsze wywołanie ustala punkt odniesienia. Każde odrębne ostrzeżenie konfiguracji pojawia się najwyżej raz na sesję, także w `version`. Narzędzie `capacity` nadal jawnie zamawia dane pojemności. CLI i zasady podglądu/potwierdzenia/startu pozostają bez zmian.


### Response budget and retry safety (0.19)

Every MCP tool has an 8-second response budget. On exhaustion, `Partial result:` identifies a cached response or a fresh durable queue snapshot. Retry reads freely. Retry a timed-out confirmation with the same `preview_token`: completed queue/new registrations return `already executed: <tasks>`, including after a server restart. Concurrent confirmations share one execution. A partial batch names only its registered tasks; inspect `queue_list` and preview only the missing tasks. Registration returns after the durable queue write: the confirm records the accepted spec (status `accepted`) without planning it again, and the watcher validates it, then owns checkout, setup and start (P93). `status` includes accepted/registered/starting tasks. MCP reads use stored provider observations and never poll provider events under watcher locks. GC preview starts background measurements and reports cached sizes (unknown estimates count as zero); destructive GC still revalidates its plan.

Każde narzędzie MCP ma budżet odpowiedzi 8 sekund. Wiersz `Partial result:` oznacza wynik częściowy z cache lub trwałego stanu kolejki. Odczyty można ponawiać. Potwierdzenie po timeout należy ponowić z tym samym `preview_token`: zapisane zlecenia queue/new zwracają `already executed: <tasks>`, także po restarcie serwera. Równoległe potwierdzenia wykonują zapis raz. Niepełna partia wymienia zapisane zadania; sprawdź `queue_list` i utwórz podgląd tylko brakujących. Potwierdzenie wraca po trwałym zapisie: zapisuje przyjętą specyfikację (status `accepted`) bez ponownego planowania, a watch ją sprawdza, potem wykonuje checkout, setup i start (P93). `status` pokazuje zadania przyjęte, zarejestrowane i uruchamiane. Odczyty MCP korzystają z zapisanych obserwacji dostawców bez oczekiwania na blokady watch. Podgląd GC mierzy rozmiary w tle i podaje wartości z cache (nieznane szacunki jako zero); wykonanie GC nadal sprawdza plan ponownie.

Other write confirms (0.19.6, P93b): with a running watcher, the confirm of `unblock`, `queue_up`, `queue_rm`, `queue_retry`, `close`, `cancel`, `mark`, `hide`/`unhide`, `archive`, `cohort_*` and every `send` records a request in `<config dir>/mcp-requests/` (short lock `<state_dir>/mcp-requests.lock`) and answers `Accepted: <tool> <target> (request <id>)`. The watcher applies it on its own loop, independent of its tick, status collection and maintenance (woken by a watch of the request folder, at most 1 s later; WRITEQ0298), after computing the preview's scope again for the affected tasks only. Requests about one task, one cohort, the queue line or GC apply in confirm order; others do not wait for each other. A request interrupted by a watcher restart is never applied twice (it fails as `interrupted`); pending ones are applied after the restart: `mcp-applied` (MCP WYKONANE) when done, `mcp-failed` (MCP BŁĄD) with the reason and a notification when refused or failed. A repeated token answers `already accepted`. Without a watcher the confirm runs in place. / Pozostałe potwierdzenia zapisów (0.19.6, P93b): przy działającym watch potwierdzenie `unblock`, `queue_up`, `queue_rm`, `queue_retry`, `close`, `cancel`, `mark`, `hide`/`unhide`, `archive`, `cohort_*` i każdy `send` zapisuje zlecenie w `<katalog configu>/mcp-requests/` (krótka blokada `<state_dir>/mcp-requests.lock`) i odpowiada `Accepted: <narzędzie> <cel> (request <id>)`. Watch wykonuje je we własnej pętli, niezależnej od ticku, zbierania statusu i konserwacji (budzonej obserwacją katalogu zleceń, najpóźniej po 1 s; WRITEQ0298), po ponownym wyliczeniu zakresu podglądu tylko dla zadań, których dotyczy. Zlecenia dotyczące jednego zadania, jednej kohorty, linii kolejki lub GC wykonują się w kolejności potwierdzeń; pozostałe nie czekają na siebie. Zlecenie przerwane restartem watch nigdy nie wykonuje się dwa razy (kończy się jako `interrupted`); oczekujące wykonują się po restarcie: `mcp-applied` (MCP WYKONANE) po wykonaniu, `mcp-failed` (MCP BŁĄD) z przyczyną i powiadomieniem przy odmowie lub błędzie. Powtórzony token odpowiada `already accepted`. Bez watch potwierdzenie wykonuje się na miejscu.

Queue/new confirmation tokens are deduplicated under the process-shared queue accept lock (`<state_dir>/queue-accept.lock`, held only for the queue-directory write, never across git or a start) before registration; interrupted partial batches are reported without re-registering their completed tasks. / Tokeny queue/new są deduplikowane pod wspólną blokadą przyjęcia kolejki (`<state_dir>/queue-accept.lock`, trzymaną tylko na czas zapisu w katalogu kolejki, nigdy podczas git ani startu) przed rejestracją; przerwane partie zwracają wynik częściowy bez ponownej rejestracji gotowych zadań.

All MCP writes, including away, accept token-only confirmation after preview. WALL may retain the same `as`: `{as: "chat:nc", preview_token: "...", confirm: true}` restores the reviewed content and refuses a different author. PL: Każdy zapis przyjmuje sam token po podglądzie; WALL może zachować to samo `as`, bez powtarzania treści.
