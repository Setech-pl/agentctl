# agentctl

Lokalny dispatcher zadań dla Claude Code, OpenAI Codex CLI, Kimi Code CLI i Z.ai GLM. Specyfikacja Markdown zamienia się w worktree Git, interaktywnego agenta tmux i raport do oceny. Watch obsługuje kolejkę, dostarczanie, powiadomienia i konsultacje.

[English](README.md) · **[Polska instrukcja](docs/pl/overview.md)** · [Od zera](docs/pl/tutorial.md) · [Wydanie 0.27.10](docs/release-notes/0.27.10.pl.md) · [0.27.9](docs/release-notes/0.27.9.pl.md) · [Changelog](CHANGELOG.md)

![Prawdziwy board, syntetyczne zadania, bez inference](docs/img/board-main.png)

## Co potrafi (0.27.10)

- **Antigravity CLI / agy (0.27.10).** Opcjonalny dostawca `agy` z Gemini 4 Hydrogen (`--mode=accept-edits`, effort wybierany przez ID modelu, xhigh tylko z `effort_pin`); komórki Gemini 4 Neon są wyłączone (`providers_config.agy.models.neon`). Macierz: `class: architecture|migration|audit` = escalate, a podgląd wskazuje klasę zamówionego modelu. [Wydanie 0.27.10](docs/release-notes/0.27.10.pl.md).
- **Poprawki z terenu (0.27.9).** Blokady kolejki znikają same, gdy ustąpi przyczyna (`queue retry` zdejmuje blokadę zadania w kolejce); rezerwacje perf pokazują, kto je trzyma i w jakim stanie; martwy watch jest pierwszą linią status, events, board i doctor z komendą restartu; watch działa w stałym katalogu, a GC nigdy nie usuwa działającej instancji; katalogi domowe dostawców z Maca nie trafiają na hosty zdalne; `peek`/`send` obsługują okna zdalne; mniej szumu na WALL. [Wydanie 0.27.9](docs/release-notes/0.27.9.pl.md).
- **Zadania i raporty.** Zależności i werdykty, sloty dostawców i blokady planów, bezpieczne follow-upy, kohorty, WALL i CONSULT. [Wszystkie funkcje](docs/pl/features.md), [widoki TUI](docs/pl/screenshots.md).
- **Hosty zdalne.** `host: pc` lub `host: auto` uruchamia worktree, setup i agenta na hoście SSH (PC/WSL); reguły rozmieszczania, pobieranie gałęzi, okna dostępności właściciela, `agentctl hosts pause|resume`. [Hosty](docs/pl/hosts.md).
- **Stan z plików sesji i hooków.** Status i watch czytają pliki sesji Claude i Codex oraz zdarzenia hooków zamiast przechwytywać ekran przy każdym odczycie; ekran jest rozwiązaniem zapasowym dla pytań i dialogów. `usage` odpowiada ze snapshotu watch.
- **Macierz modeli.** `class:` jest rozwiązywane przez MODEL-MATRIX v1.9 i egzekwowane (`model_pin: true` wyłącza); konfigurowalne `providers_config.<p>.banned_models` i `model_matrix`. [Dostawcy](docs/pl/providers.md), [konfiguracja](docs/pl/configuration.md).
- **Blokada szybkości Codexa.** Tylko Standard: każdy start i wznowienie ustawia `service_tier="default"` i wyłącza fast/ultrafast; odczyt Fast wstrzymuje starty Codexa na hoście (`agentctl speed`, `--clear <host>`).
- **Bramki agentów.** `agentctl gate wait` to jedno blokujące czekanie (do 10 minut) zamiast odpytywania.
- **Budżet kontekstu.** `agentctl ctx audit [--repo R | --task T] [--json]` wypisuje pliki ładowane zawsze i dokumenty do przeczytania z KB i tokenami; podgląd `new`/`queue` pokazuje budżet; metryki zadania w `status --detail` i `stats`.
- **Preambuła kohorty.** `cohorts.<name>.preamble` / `.report_template` i `wall.chats.<chat>.preamble` dodają stały tekst do promptów.
- **Nieszkodliwe dialogi.** Watch odpowiada na znane niegroźne dialogi CLI (wskazówka trybu auto w Claude) i zapisuje to w dzienniku.
- **Szybkie odczyty MCP.** Raporty są czytane z plików zadań, status/limity korzystają ze świeżego snapshotu watch; `mcp.response_budget_s` (domyślnie 8, maks. 50). [Narzędzia MCP](docs/pl/mcp-tools.md).
- **GC i dysk.** `agentctl gc` najpierw pokazuje podgląd (`--apply` wykonuje); automatyczne GC (`disk.auto_gc`) zostawia niewysłane, zmienione i kolejkowane prace; start sprawdza wolne miejsce per wolumin. [Zarządzanie dyskiem](docs/pl/configuration.md#zarządzanie-dyskiem).

| Początek | Referencja |
|---|---|
| [Instalacja i pierwsze zadanie](docs/pl/tutorial.md) | [Konfiguracja/specyfikacje](docs/pl/configuration.md) |
| [Dostawcy/logowanie](docs/pl/providers.md) | [Wszystkie narzędzia MCP i Accepted](docs/pl/mcp-tools.md) |
| [Ekonomia tokenów](docs/pl/token-economics.md) | [Problemy/watchdog](docs/pl/troubleshooting.md) |
| [Wstawka do instrukcji Projektu](docs/pl/agent-insert.md) | [Przewodnik agenta zlecającego](docs/pl/agent-guide.md) |
| [Szablon wydajności AGENTS.md](docs/pl/agents-md-efficiency.md) | [Polecenia CLI](docs/commands.md) · [Katalog regresji](tests/regression/CATALOG.md) |

## Architektura

![C4 System Context](docs/diagrams/context.svg)

[Kontenery i diagramy sekwencji](docs/pl/architecture.md) pokazują Accepted, zaufanie, raporty/odzyskiwanie, WALL i CONSULT.

## Instalacja

Wymagane: Node ≥22.14.0, Git, tmux oraz osobno zainstalowane i zalogowane CLI dostawców (npm CLI Kimi wymaga Node ≥22.19.0). [Samouczek](docs/pl/tutorial.md) opisuje instalację i pierwszą konfigurację.

~~~sh
git clone https://github.com/Setech-pl/agentctl.git
cd agentctl
npm ci
npm run build
./bin/agentctl-update --ref v0.27.10 --dry-run
agentctl doctor
~~~

`agentctl-update` przyjmuje tag, gałąź lub SHA i kończy się od razu, gdy ref nie istnieje na origin. `./bin/agentctl-dev-update v0.27.17` przebudowuje kopię deweloperską z własnym katalogiem domowym (`--status`, `--rollback`, `--no-restart`, `--skip-ci`). [Bezpieczeństwo wydania, canary i rollback](docs/pl/release-safety.md) · [Informacje o wydaniu 0.27.17](docs/release-notes/0.27.17.pl.md) · [aktualizacja z 0.27.8 i starszych](docs/release-notes/0.27.8.md#upgrade-notes-configuration).

## Granice

Agentctl działa z Twoimi uprawnieniami; worktree nie są piaskownicą systemu. Zaufanie do folderu nigdy nie jest akceptowane automatycznie. Lokalny MCP używa stdio na komputerze; web i telefon nie połączą się bezpośrednio. Właściciel ocenia dowody i decyduje o integracji i publikacji; akcje z raportów są propozycjami. [Granice](docs/pl/overview.md#granice).

[Współtworzenie](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Licencja MIT](LICENSE). Używaj bramki repozytorium i cache zadania.
