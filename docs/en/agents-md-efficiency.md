# AGENTS.md template: execution efficiency

Paste the block into the `AGENTS.md` (or `CLAUDE.md`) of a repository that agentctl dispatches work to. It keeps agents cheap and quick:
small reads, short logs, targeted tests, no unrequested subagents, an early stop on blockers and at acceptance. agentctl's own
`AGENTS.md` carries the same section. The `new`/`queue` preview warns when a task prompt is longer than 3 KB: move the standing rules
into `AGENTS.md` and keep the prompt to the task.

~~~markdown
## Execution efficiency

- Smallest scope first: read the files the task names and the code they call; widen only when that is not enough.
- Filtered logs: `grep`, `tail -n 50` or the failing test's output; never paste or read whole logs or generated files.
- Targeted tests first: run the tests of the files you changed, then the gate tier the prompt names, once.
- No subagents unless the prompt asks for them.
- After two failed attempts at the same step, stop and report the blocker with the command, the error and what you tried.
- Stop at acceptance: when every acceptance item holds, write the report; no extra refactors or polish.
- Concise summaries: facts, commands, results and deviations; no narration.
~~~

## Measuring the context budget (0.27.8)

`agentctl ctx audit [--repo R | --task T] [--json]` (MCP `ctx_audit`) lists what an agent reads before it works: the always-loaded
files (the repository `CLAUDE.md` with its `@` imports, every `CLAUDE.md` of the parent folders, `AGENTS.md`) and the must-read docs
that a "read … before" / "przeczytaj … przed" rule names, each with KB and estimated tokens (4 bytes per token). It warns above
12 KB always-loaded, 20 KB must-read and 30 KB for a single doc. The `new`/`queue` preview prints the same total as
`context budget: always X KB, must-read Y KB` (with the warnings) and the spec's own prompt size next to what the configuration adds.

Standing text belongs in the configuration rather than in every spec: `cohorts.<name>.preamble` and `cohorts.<name>.report_template`
for one batch of work, `wall.chats.<chat>.preamble` for every task a chat orders.

Per-task metrics come from the task's own session files (no inference): model turns, mean and max context per turn, the share
read from the prompt cache and tool results above 2k tokens. `agentctl status --detail` prints them per task, `stats` adds a
CONTEXT column (median mean / max context, cache-read share, big tool results) and the report header of `pull` / `get_report`
carries a `metrics:` line.

`agentctl send` (and MCP `send`) warns when a follow-up above 1 KB goes into a session whose newest turn had more than 150k tokens
of context; the message is still delivered, and short corrections never warn.
