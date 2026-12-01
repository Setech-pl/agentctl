# Szablon AGENTS.md: efektywność wykonania

Wklej blok do `AGENTS.md` (albo `CLAUDE.md`) repozytorium, do którego agentctl zleca pracę. Utrzymuje agentów tanich i szybkich:
małe odczyty, krótkie logi, celowane testy, żadnych niezamówionych subagentów, wczesne zatrzymanie przy blokerze i po spełnieniu
akceptacji. Własny `AGENTS.md` agentctl ma tę samą sekcję. Podgląd `new`/`queue` ostrzega, gdy prompt zadania ma ponad 3 KB:
przenieś stałe reguły do `AGENTS.md`, a w prompcie zostaw samo zadanie.

Blok jest po angielsku, bo agenci czytają go razem z resztą `AGENTS.md`:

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

Znaczenie po polsku: najpierw najmniejszy zakres; tylko przefiltrowane logi; najpierw celowane testy; bez subagentów, o ile prompt
ich nie zamawia; po dwóch nieudanych próbach tego samego kroku zatrzymaj się i zgłoś bloker; koniec przy spełnionej akceptacji;
zwięzłe podsumowania.
