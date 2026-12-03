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

## Pomiar budżetu kontekstu (0.27.8)

`agentctl ctx audit [--repo R | --task T] [--json]` (MCP `ctx_audit`) pokazuje, co agent czyta przed pracą: pliki zawsze ładowane
(`CLAUDE.md` repozytorium z importami `@`, każdy `CLAUDE.md` folderów nadrzędnych, `AGENTS.md`) oraz obowiązkowe lektury wskazane regułą
"read … before" / "przeczytaj … przed", każdy z KB i szacunkiem tokenów (4 bajty na token). Ostrzega powyżej 12 KB plików zawsze
ładowanych, 20 KB lektur obowiązkowych i 30 KB pojedynczego dokumentu. Podgląd `new`/`queue` pokazuje tę sumę jako
`context budget: always X KB, must-read Y KB` (z ostrzeżeniami) oraz rozmiar promptu samego speca obok tego, co dodaje konfiguracja.

Stały tekst należy do konfiguracji, a nie do każdego speca: `cohorts.<name>.preamble` i `cohorts.<name>.report_template` dla jednej
partii pracy, `wall.chats.<chat>.preamble` dla każdego zadania zleconego przez czat.

Metryki zadania pochodzą z jego własnych plików sesji (bez inferencji): tury modelu, średni i maksymalny kontekst tury, udział odczytu
z cache promptu i wyniki narzędzi powyżej 2k tokenów. `agentctl status --detail` pokazuje je per zadanie, `stats` dodaje kolumnę
CONTEXT (mediana średniego / maksymalny kontekst, udział cache, duże wyniki narzędzi), a nagłówek raportu w `pull` / `get_report`
zawiera wiersz `metrics:`.

`agentctl send` (i MCP `send`) ostrzega, gdy wiadomość powyżej 1 KB trafia do sesji, której ostatnia tura miała ponad 150k tokenów
kontekstu; wiadomość i tak jest dostarczana, a krótkie poprawki nigdy nie ostrzegają.
