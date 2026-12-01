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
