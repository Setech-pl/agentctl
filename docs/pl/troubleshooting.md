# Rozwiązywanie problemów

Zacznij od `agentctl doctor`, `agentctl version`, `agentctl status --all` i `agentctl queue list` w docelowym AGENTCTL_HOME. Nie naprawiaj instancji przez zmiany innego home. Zadania bez raportu są zliczane w jednym wierszu `reports`; `doctor --verbose` wypisuje je po jednym. `doctor --timings` mierzy sekcje budżetu odczytu; MCP doctor używa cache/budżetu, nie testuje inference.

| Objaw | Sprawdzenie i naprawa |
|---|---|
| Brak CLI / zła wersja | Node ≥22.14.0, PATH, command -v agentctl i stabilna kopia. Dry-run updatera pokazuje cel. Bieżące npm Kimi wymaga ≥22.19.0. |
| Brak/stare narzędzia MCP | version/mcp_check; bezwzględne Node/skrypt/env w configu. Zamknij całą aplikację Cmd+Q i otwórz. Logi mcp-server-agentctl.log/mcp.log są w ~/Library/Logs/Claude. |
| Odmowa zapisu | config_show i ostrzeżenia mcp.allow. Dodaj tylko potrzebną nazwę/grupę; nie obchodź powłoką/tożsamością. |
| Podgląd wygasł/zmienił zakres | Nowy podgląd, pokaż zakres i uzyskaj brakującą zgodę. Zachowuj sesję/argumenty. Retry timeout używa tego samego tokenu, nie nowego zlecenia. |
| Accepted bez okna | Watch, events_since, queue_show/list: accepted → walidacja → queued/starting albo failed. Sprawdź zależności, sloty, pauzę, hold, heavy i setup. |
| needs-trust / onboarding | Otwórz okno i odpowiedz ręcznie; watch dostarczy pierwszy prompt po gotowości. Trust rodzica nie gwarantuje trust nowego Git worktree. |
| Nieudany start | start-failure-screen.txt/peek i setup.log. Okno domyślnie zostaje. Napraw przyczynę; queue_retry zamknie stare okno i zwaliduje ponownie. Okno zadania, które nadal istnieje w chwili ponowienia, jest przejmowane, gdy da się udowodnić, że to okno wcześniejszego startu tego zadania (jego ID tmux zapisane przez ten start, oznaczone jako okno zadania, agent żyje): drugie okno nie powstaje, a watch kontynuuje z jego promptem; każde inne okno jest odrzucane z `agentctl peek <ZADANIE>` i dokładnym `tmux kill-window -t @ID && agentctl queue retry <ZADANIE>`. Nie usuwaj niepewnych pozostałości Git. Checkout pozostawiony przez nieudany setup tego samego zadania (znacznik własności agentctl, ten sam katalog, prompt nigdy niedostarczony, brak procesu agenta/git) trafia przy ponowieniu do Kosza (na macOS jest przenoszony do `~/.Trash` pod unikalną nazwą; `trash`/NSFileManager tylko dla innego woluminu), a zadanie startuje ponownie pod tym samym ID; każdy inny `unsafe start residue` zostaje, a błąd podaje dokładne polecenie (`gio trash …`/`mv … ~/.Trash/` + `git worktree prune` + `agentctl queue retry <ZADANIE>`). |
| Brak dostarczenia promptu | prompt_delivery, ID wiadomości i peek. Nie wciskaj Enter w ciemno ani nie powtarzaj zlecenia. enter_only wymaga niezmienionego własnego pola/tokenu. |
| Follow-up Codex czeka | Zajęty Codex kolejkuje do potwierdzonego końca tury. Sprawdź message_id/pending; withdraw gdy zbędne. Raport pozostaje czytelny z ostrzeżeniem. |
| after blokuje | Pierwszy werdykt poprzednika. FAIL/BLOCKED/NO-GO zwykle blokuje; brak werdyktu w trakcie może czekać. Poprawiony raport sam odblokuje; ręczne unblock/drop-after to decyzja właściciela. |
| Brak/stary raport | Kandydaci, ścieżka kanoniczna, marker próby i report-end. Sam mtime nie uaktualnia próby. report_from tylko dozwolone zwykłe pliki, bez symlinków/wyjścia poza korzenie. |
| Podsumowanie przeczytane, nadal unpulled | `get_report` podsumowanie/pierwsza pełna strona oznacza domyślnie; sprawdź mark_pulled: false. Pozostałe strony łączą się w dowolnej kolejności. pull_ready skrót nie oznacza, full/ack tak; mark osobno. |
| limited / kwota n/d | Źródło/wiek/reset capacity. n/d to brak danych, zwłaszcza GLM. Sprawdź auto-resume albo jawne resume/move. Bez cichej zmiany dostawcy. |
| GLM motyw / banner auto-mode | Uruchom raz claude-glm w osobnym configu i ukończ onboarding. Banner/MCP auth warning nie blokuje startu. AUTO_MODE_SERVER=0 tylko dla zadania GLM. |
| Kimi odmawia bezpieczeństwa | Doctor czyta config.toml: auto lub wyłączony guard jest odrzucany. Zachowaj guard, wspierany manual/yolo config; nie obchodź trust flagami. |
| WALL niewidoczny / odmowa | as: chat:name i wall.chats/channels/subscriptions/authors. Nieznany czyta tylko agentctl. Treść przez wall_read ID; events daje nagłówki. |
| Odmowa statusu decyzji WALL | Decyduje właściciel; czat przekazuje z owner_confirmed true dopiero po decyzji. WALL na boardzie tylko czyta/oznacza przeczytanie. |
| CONSULT stoi | Watch, kohorta/stan consult i przyczyny raportów. Napraw strukturę/bieżącą próbę lub zdecyduj o anulowanym uczestniku; nie wymyślaj odpowiedzi. |
| Okno zniknęło | Status pokazuje dead/resumable; resume kontynuuje sesję, adopt odtwarza metadane wyłącznie z faktów. Restart watch nie odtwarza utraconego tmux. |
| Dysk / GC pomija | gc --preview pokazuje bajty/powody. Chroń aktywne, brudne, cudze, linkowane i niescalone. Apply po ocenie planu; nie usuwaj siłą dla gate. |
| Błędny reload configu | Poprzedni config działa; doctor/status/log wskazuje błąd. Popraw YAML/typ/klucz i zapisz. Tytuł boardu może wymagać restartu widoku. |

## Dane lokalne i diagnoza

Domyślne pliki są w ~/.agentctl (tasks, queue, archive, journal, wall, consult, usage, audyt/żądania/potwierdzenia MCP). Korzenie stanu/raportów mogą się różnić. Raport ma ścieżkę zadania; sprawdzaj task_spec/report/config_show, zamiast zgadywać. Wyjście z boardu nie zatrzymuje okien ani worktree. `q` kończy board, nie agentów.

Doctor sprawdza instalację/flagi, trust/onboarding, hooki/settings/MCP, stare procesy, config/linki i dysk. Ostrzeżenie o protokole Kimi, nieznanym modelu lub kwocie to ograniczenie obserwacji, nie dowód awarii. Sondy nie wykonują tur modelu; tylko opcjonalne neutralne /usage i RPC odczytu Codex. Testy/gate używają atrap, chyba że konkretny scenariusz live mówi inaczej.

Dla rozwoju uruchamiaj `npm run gate -- quick` z bezwzględnym AGENTCTL_LIVE_CACHE własnego zadania; szersze gate mają opisany zakres. Każdy poziom zawiera regresje. Nie zastępuj nieudanego testu wymyślonym PASS. Zobacz [katalog regresji](../../tests/regression/CATALOG.md) i [CONTRIBUTING](../../CONTRIBUTING.md).

<!-- tmux-dev-start -->
### Osobny serwer tmux dla developmentu

Używaj osobnego katalogu konfiguracji **i** serwera: sama inna nazwa sesji nadal współdzieli środowisko serwera, skróty klawiszowe i bufory. W katalogu checkoutu deweloperskiego ustaw home i edytuj istniejącą konfigurację, zachowując pozostałe ustawienia:

```sh
export AGENTCTL_HOME="$HOME/.agentctl-dev"
mkdir -p "$AGENTCTL_HOME"
${EDITOR:-vi} "$AGENTCTL_HOME/config.yaml"
```

Dodaj albo zmień te klucze najwyższego poziomu:

```yaml
session: agentctl-dev
tmux:
  socket: agentctl-dev
```

`tmux.socket` jest nazwą przekazywaną do `tmux -L`, a nie ścieżką gniazda. Pominięcie klucza zachowuje dotychczasowy wybór serwera. Watch, board, zadania, peek, send, close, attach i doctor używają tego serwera, także przy bezpośrednich wywołaniach tmux. Wskazówki attach cytują dokładny cel, więc `agentctl` nie wybierze prefiksem sesji `agentctl-dev`. Doctor pokazuje gniazdo i ostrzega o innym `AGENTCTL_HOME` w globalnym środowisku serwera lub środowisku sesji.

Uruchom z terminala poza tmux:

```sh
node --experimental-strip-types --no-warnings bin/agentctl.ts up --no-attach
node --experimental-strip-types --no-warnings bin/agentctl.ts doctor
tmux -L agentctl-dev attach -t '=agentctl-dev'
```

Aby przenieść istniejącą **sesję dev o nazwie agentctl-dev na domyślnym serwerze**, najpierw zachowaj starą konfigurację bez socket, sprawdź status i okna, a potem pozwól agentom skończyć lub zapisać rozmowy. Poniższe usunięcie starej sesji dev kończy jej procesy; wykonaj je dopiero po zapisaniu pracy i sprawdzeniu zapisów identyfikatorów sesji w stanie zadań dev. Nie zabijaj całego domyślnego serwera: może zawierać sesję produkcyjną.

```sh
export AGENTCTL_HOME="$HOME/.agentctl-dev"
node --experimental-strip-types --no-warnings bin/agentctl.ts status --json
tmux list-windows -t '=agentctl-dev'
tmux kill-session -t '=agentctl-dev'
${EDITOR:-vi} "$AGENTCTL_HOME/config.yaml"
```

Teraz dodaj powyższe klucze YAML, pozostaw stare worktree i stan zadań, a procesy dev uruchom ponownie, aby wczytały socket. Zrestartuj również proces MCP dev. tmux nie przenosi działających procesów agentów między serwerami; resume odtworzy ich okna na nowym serwerze.

```sh
node --experimental-strip-types --no-warnings bin/agentctl.ts up --no-attach
node --experimental-strip-types --no-warnings bin/agentctl.ts status
node --experimental-strip-types --no-warnings bin/agentctl.ts resume
node --experimental-strip-types --no-warnings bin/agentctl.ts doctor
tmux -L agentctl-dev attach -t '=agentctl-dev'
```

Po utracie serwera/sesji niedokończone zadania pokazują `needs-attention`, wskazówkę odzyskania i jedno zdarzenie `tmux-lost` w dzienniku na epizod utraty. Claude zapisuje identyfikator przy `SessionStart`; zapisy pozostałych dostawców zachowujemy od razu po otrzymaniu. Jeśli istnieje zapisana sesja, po sprawdzeniu listy użyj wskazanego `agentctl resume TASK`. Bez niej przygotuj spec z **nowym ID zadania**, skieruj repozytoria na stare worktree i uruchom zadanie zastępcze przez `agentctl new --reuse recovery.md`; nie zakładaj, że `--continue` lub `--last` wskaże utraconą rozmowę. Gotowe raporty oraz zadania zamknięte i anulowane zachowują dotychczasowy stan. Od 0.27.9 zadanie, którego samo okno zniknęło przy działającej sesji tmux (odrzucone polecenie, koniec sesji, np. `SessionEnd: other`), ma stan `dead` z jednowierszową wskazówką `wznów: agentctl resume <zadanie>` (oraz powodem SessionEnd), a jego zdarzenie `tmux-lost` zapisuje obciążenie Maca w chwili utraty; utrata serwera pozostaje `needs-attention`, także gdy watch odtworzy sesję.
<!-- tmux-dev-end -->

Baza `main` nie istnieje: komunikat wskazuje lokalną gałąź domyślną (np. `master`) albo brak metadanych. Popraw `repos[].base` i ponów; agentctl nie zmienia jej automatycznie.

## Watch przestał odpowiadać lub wystąpił timeout `start.lock`

Sprawdź log watch i `agentctl events`. Zobaczysz etap, który się zatrzymał, odzyskanie blokady i wynik restartu. Po ponad trzech cyklach bez zakończenia etapu watch zapisuje jedno zdarzenie dla właściciela. Po dziesięciu minutach kończy działanie. Nadzorca tmux wznawia watch z rosnącą przerwą, do pięciu restartów w dziesięć minut. Po wyczerpaniu limitu sprawdź log i użyj `agentctl watch --tmux --restart`.

Właściciel dostaje jedną informację WALL „Watch wznowił pętlę etapów” na incydent: kolejne restarty, dopóki te same etapy się nie zakończyły, dopisują tylko linię do logu watch, a incydent kończy się, gdy każdy z jego etapów raz się zakończy. Konsultacja czekająca na naprawę (niepełna odpowiedź, brak bazy read-only, nieistniejący kanał `post_to`) nie zatrzymuje watch: jest zapisywana raz jako zdarzenie `CONSULT held: …`, a etap konsultacji działa dalej.

Gdy proces nadrzędny zatrzymuje worker, którego pętla zdarzeń nie odpowiadała przez 10 minut („Watch: pętla zdarzeń nie odpowiadała przez 10 minut”), dziennik, wpis WALL i `watch.log` (obok konfiguracji) podają etapy, które worker zgłosił jako ostatnie, z czasem trwania każdego („Etapy w toku przy ostatnim sygnale”). Etap trwający 5 s lub dłużej trafia do `<cache>/agentctl-watch.log` jako `watch <etap>: slow, done in N s`; zatrzymanie powtarzające się w tym samym etapie wskazuje wywołanie synchroniczne do sprawdzenia (0.27.19).

Przerwany start wraca do kolejki i wykorzystuje kompletne, zweryfikowane worktree. Watch zachowuje rozpoczęte dostarczanie promptu i odmawia użycia niepewnego checkoutu. Zapis MCP przerwany w trakcie wykonywania otrzymuje błąd z poleceniem sprawdzenia skutków i wykonania nowego podglądu. agentctl uruchamia Gita z komunikatami po angielsku (`LANGUAGE=en`), więc checkout przerwany przy polskim locale jest odzyskiwany jak każdy inny; starsza blokada o treści `inicjowanie` też jest rozpoznawana.

## Tablica się nie odświeża

Gdy odświeżenie tablicy czeka dłużej niż 5 s, wiersz nad listą mówi, na co czeka (`czekam na: zbieranie stanu zadań (tmux, Git) (12 s)`), a akcja klawisza pokazuje `czekam na: <akcja> <ZADANIE>…`, dopóki się nie skończy. Po 60 s tablica przestaje czekać na to odświeżenie i odświeża dalej; zostawia najwyżej dwa takie zablokowane odświeżenia. `board.log` (obok `config.yaml`) zapisuje każdą zmianę rozmiaru (`board resize 80x24 -> 200x50`, np. po podłączeniu do tablicy utworzonej w odłączonej sesji), każde odświeżenie lub akcję klawisza trwające 2 s lub dłużej oraz każde zablokowanie i porzucone odświeżenie z tym, na co czekało.

## Odzyskiwanie miejsca ze starych wpisów w koszu

`agentctl gc --purge-trash` pokazuje kandydatów i pierwotne ścieżki. Przejrzyj listę, wykonaj `agentctl gc --purge-trash --apply` i potwierdź. W MCP ustaw `purge_trash: true` i użyj podglądu oraz tokena potwierdzenia. GC pokazuje przyrost dostępnych bloków systemu plików. Równoległe zapisy mogą zmienić wynik pomiaru.


## Start Codexa kończy się błędem „did not show its input prompt”

Przed 0.26.3 start Codexa 0.167+ mógł kończyć się błędem `codex did not show its input prompt within 60s`, mimo że `start-failure-screen.txt` pokazywał gotowego Codexa. Stopka zawiera poziom usługi, np. `GPT-6.2-Sol medium Fast · <katalog>`, którego starsze wersje nie rozpoznawały. 0.26.3 czyta tę stopkę i pomija kody ANSI oraz CRLF w zrzucie. Po upływie limitu wykonuje jeszcze jeden zrzut. Limit gotowości rośnie z obciążeniem: wartość bazowa to `providers_config.<p>.ready_timeout_s` albo `agents.<p>.ready_timeout`, domyślnie 60 s, mnożona przez load1/rdzenie do 180 s. Start z kolejki czeka drugi raz w tym samym oknie. Stan `needs-attention` z zapisanym ekranem pojawia się dopiero po drugim przekroczeniu limitu.

Odzyskanie zadań, które zostały w `needs-attention` z komunikatem „did not become ready”: zaktualizuj agentctl i pozostaw uruchomiony `agentctl watch --tmux`. Jeśli okno pokazuje puste pole Codexa, watch raz dostarczy oryginalny prompt z TASK.md. Nic nie zostanie wklejone dwukrotnie. Jeśli okna już nie ma albo agent dalej nie jest gotowy, uruchom `agentctl queue retry ZADANIE`. Polecenie zamknie zachowane okno i uruchomi nowe na tym samym worktree.

Wiadomość wysłana do zajętego agenta zostanie przetworzona po zakończeniu bieżącej tury. Po `delivery_confirm_s` ma teraz stan `w kolejce agenta – niepotwierdzone` zamiast `needs-attention`. Hook albo wpis w transkrypcie potwierdzi ją później. Przy pierwszym przebiegu watch po aktualizacji starsze wpisy „Prompt delivery not confirmed” dla takich dostaw wracają do stanu kolejki.

## Claude Code: „SessionStart:startup hook failed – prompt-type hooks are not supported”

Claude Code 2.1.332 odrzuca hooki SessionStart innego typu niż `command`. Ustawienia zadania agentctl zawierają tylko hooki typu `command` (SessionStart, UserPromptSubmit, Notification, Stop, StopFailure), akceptowane przez każdą obsługiwaną wersję Claude Code. Jeśli komunikat się pojawia, odrzucony hook pochodzi z Twoich lub projektowych ustawień Claude (albo z wtyczki). `agentctl new` wskazuje plik w ostrzeżeniu WARNING, np. `~/.claude/settings.json (prompt)`. Zmień ten hook na `"type": "command"` albo go usuń. Niezależnie od tego pierwszy prompt zostanie dostarczony, gdy okno pokaże gotowe, puste pole. Transkrypt sesji potwierdzi go lokalnie i na hostach SSH, nawet gdy żaden hook się nie uruchomi.

## Zewnętrzny watchdog

Jeśli launchd, systemd lub cron pilnuje `agentctl watch`, oceniaj go wyłącznie przez `agentctl watch --health` (z `--json` po szczegóły). Polecenie tylko czyta pliki stanu i niczego nie zmienia. Kody wyjścia:

| Kod | Werdykt | Co robi watchdog |
|---|---|---|
| 0 | `ok` | nic |
| 1 | `degraded`: żyje i publikuje, ale jest przeciążony lub wolny; dane mogą być stare | nic. Nigdy go nie restartuj: sam odkłada opcjonalne etapy (kolejka i starty działają dalej) i powiadamia właściciela (`watch.degraded_alarm_min`). Od 0.27.20 wydawanie z kolejki, dostarczanie promptów i obsługa raportów działają w każdym cyklu: cykl, któremu kończy się czas, zatrzymuje je przy następnej pozycji, a następny cykl wznawia od tego miejsca, więc nigdy nie są wśród pominiętych etapów, a uruchomienie trwające z poprzedniego cyklu dostaje jedno uruchomienie uzupełniające po swoim końcu i nie wstrzymuje następnego cyklu; pomijane lub odkładane są tylko szczegóły snapshotu/tablicy, skany dysku, próbki hostów i dekoracje. Zbieranie statusu ma własny budżet, gdy wiersze zostały już opublikowane: najpierw czyta żywe okna, potem pozostałe zadania od miejsca, w którym zatrzymał się poprzedni przebieg, a zadaniom, do których nie dotarło, zostawia ostatni wiersz, więc w każdym cyklu publikuje świeże wiersze zamiast być pomijane |
| 2 | `unknown`: jeszcze brak snapshotu | nic |
| 3 | `stale`: od pewnego czasu nie publikuje, ale jeszcze nie umarł | czekaj |
| 4 | `dead`: brak publikacji przez `watch.stale_alarm_s` albo `stale` i proces watcha nie istnieje | `agentctl watch --tmux --restart`, potem okres karencji (10 min) i podwajane odczekanie, gdy dalej umiera |

Nie oceniaj wieku danych w snapshocie ani mtime pliku: przeciążony watch zachowuje stare dane i publikuje snapshoty zdegradowane, a zabicie go w trakcie startów robi szkody. Jeśli samo sprawdzenie nie odpowiada (host przeciążony), nic nie rób. Wzorcowy skrypt zgodny z tymi zasadami: [docs/examples/agentctl-watchdog.sh](../examples/agentctl-watchdog.sh); uruchamiaj go co 2 minuty.
