# Standing agent rules

- The first shell command must export `AGENTCTL_LIVE_CACHE` to the absolute task directory given in the prompt. Keep all task-owned scratch, builds, caches and evidence there; fail closed if it is missing. At the end remove disposable files, keep reports/logs and bounded JSON/final PNG evidence (at most 200 MB), stop owned processes and release ports. Agents never run `rm`/`rm -rf` (Kimi's dangerous-command guard stops them): cleanup is `npm run gate -- clean`, which removes only what the gate itself created inside `$AGENTCTL_LIVE_CACHE` (gate work dirs, live sandboxes with their npm caches/prefixes/tmp; leftover sandbox tmux servers are stopped) and keeps logs and `gate-results`. Retain worktree `node_modules` and shared runtimes. Report task cache and worktree `.cache` size before/after cleanup (`du -sh`) and disk space (`df -h /System/Volumes/Data`).
- Never push, open a PR, tag, publish, run `npm link` or `agentctl-update`, or rewrite history. Bump versions only when explicitly instructed.
- Never touch `~/.agentctl`, `~/.agentctl-dev`, `~/Projects/cache/agentctl-p19`, or other worktrees. Never run real Claude, Codex or Kimi inference unless the prompt explicitly allows it.
- Run gates only through `npm run gate -- <tier>`: fixes/features use `quick`; integration merges use `full`; release candidates use `release`. Reviewers use `quick` and do not repeat a gate already recorded PASS for the same SHA. Check that the recorded scope matches (including dirty state and skipped live checks). Never build custom runners.
- Never wait for machine load. Gates use `nice -n 10` and, on macOS, `taskpolicy -b`; full/release wait only for the shared gate lock. Prefer deterministic assertions over wall-clock assertions.
- Branch from the integration tip named in the prompt. Make one commit per item. Record changes under CHANGELOG `[Unreleased]`. Document user-visible behavior in English and Polish; preserve the product language.
- Write the report in English, at most about 3 KB. Its first line must literally be `Werdykt: PASS` or `Werdykt: FAIL`. Include commits, one line per gate, deviations, not covered, and exactly one fenced `agentctl-outputs` YAML block (`version: 1`, repository `agentctl`, existing branch names and full SHAs). Keep evidence files next to the report; collapse SKIP lists to one line. End the report and the final terminal message with a 3–6 sentence summary in Polish for Marcin. Follow any attempt marker/report-end protocol in the prompt.
- Regression catalog: every bug fix adds, in the same commit, a deterministic scenario (fake tmux/agent fixtures, no inference, no network) that fails on the release before the fix, and one entry in `tests/regression/catalog.ts` (bug ID, one-line symptom, scenario, fixed-in version). Reuse the test written with the fix by referencing it; do not copy it. Then run `npm run regression -- --against <previous release> --ids <ID> --record` and `npm run regression -- --catalog` so `tests/regression/CATALOG.md` shows the measured proof (or `noProof` with the reason). `npm run regression` runs inside every `npm run gate` tier; a regression fails the build.

## Execution efficiency

- Smallest scope first: read the files the task names and the code they call; widen only when that is not enough.
- Filtered logs: `grep`, `tail -n 50` or the failing test's output; never paste or read whole logs or generated files.
- Targeted tests first: run the tests of the files you changed, then the gate tier the prompt names, once.
- No subagents unless the prompt asks for them.
- After two failed attempts at the same step, stop and report the blocker with the command, the error and what you tried.
- Stop at acceptance: when every acceptance item holds, write the report; no extra refactors or polish.
- Concise summaries: facts, commands, results and deviations; no narration.
