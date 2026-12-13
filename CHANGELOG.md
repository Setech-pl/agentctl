# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/) while it is below 1.0 (minor versions may change behaviour).

## [Unreleased]

## [0.27.17] - 2026-12-13

- LOADBUDGET0330: Overload detection (WATCHOVERLOAD0328) counts only steps that ran out of a budget of at least 2 s. With a short `watch.interval` (e.g. 1 s) the publication sweep and snapshot write get interval-derived budgets of 750/250 ms; a sweep that needed a little longer counted as a stage timeout every tick and the watch held every new local start on an idle host. / Wykrywanie przeciążenia (WATCHOVERLOAD0328) liczy tylko etapy, którym skończył się budżet co najmniej 2 s. Przy krótkim `watch.interval` (np. 1 s) przebieg publikacji i zapis migawki dostają budżety 750/250 ms wynikające z interwału; przebieg trwający niewiele dłużej liczył się w każdym takcie jako przekroczenie czasu etapu i watch wstrzymywał wszystkie nowe lokalne starty na bezczynnym hoście.

- WORKTREEMARK0330: A `git worktree add` that times out (`git.timeout_s`) and leaves its directory behind again reports "git worktree add failed" with its hint. The owner marker of that residue is written into the git directory the start already resolved, instead of asking git a second time; when that second probe also timed out, its "cannot locate git directory" replaced the real cause. / `git worktree add`, który przekroczy czas (`git.timeout_s`) i zostawi katalog, znów zgłasza „git worktree add failed” z podpowiedzią. Znacznik właściciela tej pozostałości trafia do katalogu git ustalonego już przy starcie, bez ponownego pytania gita; gdy to drugie zapytanie też przekraczało czas, jego „cannot locate git directory” zastępowało prawdziwą przyczynę.

- WRITEQIDLE0330 (internal): Waiting for the MCP write loop to settle (`McpWriteLoop.idle()`) waits for the pass running at that moment and every scheduled request, not for the passes its poll keeps starting; on a busy host where one pass of the request folder took longer than the poll interval it never returned, and the full gate hung for hours in the write-loop tests. / WRITEQIDLE0330 (wewnętrzne): Oczekiwanie na uspokojenie pętli zapisów MCP (`McpWriteLoop.idle()`) czeka na przebieg trwający w tej chwili i na wszystkie zaplanowane żądania, a nie na kolejne przebiegi uruchamiane przez odpytywanie; na obciążonej maszynie, gdzie jeden przebieg folderu żądań trwał dłużej niż odstęp odpytywania, nigdy się nie kończyło, a pełna bramka wisiała godzinami w testach pętli zapisów.

- IDENTITYPROBE0330: The process-identity check added for recycled PIDs no longer runs a synchronous probe (`ps` on macOS, up to 2 s) where none is needed: the watch's own start reservations are recognised without one, and a failed probe of its own start waits a minute before the next try instead of running again for every state write lock of an overloaded host. / Sprawdzanie tożsamości procesu dodane dla ponownie użytych PID-ów nie uruchamia już synchronicznej próby (`ps` na macOS, do 2 s), gdy nie jest potrzebna: własne rezerwacje startów watcha są rozpoznawane bez niej, a nieudana próba odczytu własnego startu czeka minutę do kolejnej zamiast powtarzać się przy każdej blokadzie zapisu stanu na przeciążonej maszynie.

- SESSIONMARK0330: Only a window that ended at launch with the agent's own refusal ("No saved session found", "No conversation found with session ID", "session <id> not found" on one line) marks the task's saved session dead. An agent that worked for a while and merely showed such text before its window ended keeps its session, and `resume` takes up its conversation. / Tylko okno, które zakończyło się przy starcie odmową samego agenta („No saved session found”, „No conversation found with session ID”, „session <id> not found” w jednym wierszu), oznacza zapisaną sesję zadania jako martwą. Agent, który pracował już jakiś czas i tylko pokazał taki tekst przed zamknięciem okna, zachowuje sesję, a `resume` podejmuje jego rozmowę.

- WATCHDOG0328: `agentctl watch --health [--json]` prints the one verdict an external watchdog must use — `ok` (exit 0), `degraded` (1, alive: never restart), `unknown` (2), `stale` (3, wait), `dead` (4, the only reason to restart; also a stale watch whose process is gone). Troubleshooting chapter (EN/PL, linked from both READMEs) section "External watchdog" and the reference script `docs/examples/agentctl-watchdog.sh` (restart only on dead, 10 min grace, doubling back-off). / `agentctl watch --health [--json]` podaje jedyny werdykt, którym ma się kierować zewnętrzny watchdog: `ok` (0), `degraded` (1, żyje: nigdy nie restartować), `unknown` (2), `stale` (3, czekać), `dead` (4, jedyny powód restartu; także `stale` bez procesu watcha). Sekcja „Zewnętrzny watchdog” w rozdziale o problemach (EN/PL, link z obu README) i wzorcowy skrypt `docs/examples/agentctl-watchdog.sh` (restart tylko przy dead, 10 min karencji, podwajane odczekanie).

- CODEXVERSION0328: The `tmux -V`, `git --version` and `<agent> --version` checks before a start have a configurable budget, `tool_check_timeout_s` (default 20 s, was a fixed 5 s); a check that times out is tried once more, a real failure is not, and a successful answer is reused by the same watch for 10 minutes. Queue starts run in the background, so the check never holds a watch tick. / Sprawdzenia `tmux -V`, `git --version` i `<agent> --version` przed startem mają konfigurowalny limit `tool_check_timeout_s` (domyślnie 20 s, wcześniej stałe 5 s); sprawdzenie, które przekroczy czas, jest powtarzane raz, prawdziwy błąd nie, a udana odpowiedź jest używana ponownie przez ten sam watch przez 10 minut. Starty z kolejki działają w tle, więc sprawdzenie nie wstrzymuje cyklu watcha.

- CODEXSESSION0328: Resume checks that the recorded Codex or Claude session still exists before using it. A session that is gone (after a reboot) or that the agent refused ("No saved session found", "No conversation found with session ID") is never tried again — not by `resume` and not by the watch's launch retry: the task starts afresh in the same worktree with its original `TASK.md` and a note to inspect `git status`/`git log` and recover uncommitted work first. / Resume sprawdza, czy zapisana sesja Codex lub Claude nadal istnieje, zanim jej użyje. Sesja, która zniknęła (po restarcie systemu) albo której agent odmówił („No saved session found”, „No conversation found with session ID”), nie jest już ponawiana — ani przez `resume`, ani przez automatyczne ponowienie startu w watchu: zadanie startuje od nowa w tym samym worktree z oryginalnym `TASK.md` i notatką, by najpierw sprawdzić `git status`/`git log` i odzyskać niezatwierdzoną pracę.

- TMUXLOSS0328: The loss of the tmux server is a notified event: one `tmux-server-lost` incident (desktop notice when several windows went at once, `events_since`, WALL) names every task window it took, and a dead-watch alarm whose tmux session is gone says the watch went with the server. Resume tells the truth per task: `Resumed`, `Started, agent not confirmed yet`, or `NOT resumed <task>: …` (window ended at once, or start failed); one failed task no longer stops the others and `agentctl resume` exits 1 when a task was not resumed. A window listing that fails under load is no longer read as "the window ended after the resume". / Utrata serwera tmux jest zgłaszanym zdarzeniem: jeden incydent `tmux-server-lost` (powiadomienie, gdy zniknęło kilka okien naraz, `events_since`, WALL) wymienia wszystkie zabrane okna zadań, a alarm martwego watcha przy nieistniejącej sesji tmux mówi, że watch zniknął razem z serwerem. Resume mówi prawdę dla każdego zadania: `Resumed`, `Started, agent not confirmed yet` albo `NOT resumed <task>: …` (okno od razu się zakończyło albo start się nie udał); jedno nieudane zadanie nie zatrzymuje pozostałych, a `agentctl resume` kończy się kodem 1, gdy któregoś nie wznowiono. Lista okien, która zawiodła pod obciążeniem, nie jest już odczytywana jako „okno zakończyło pracę po wznowieniu”.

- STARTRESIDUE0328: Starts survive a watch killed half way. Every new worktree gets a checkout receipt (its ownership marker, before only on a separate volume), so the retry of a killed start completes its own interrupted checkout or clears the empty directory Git had just created, instead of failing with "unsafe start residue"; a directory without the receipt is still never touched. State write locks (watch log, host state) record their holder's start time like `start.lock`: a holder PID recycled after a reboot or a killed watch, or a lock older than the boot, no longer blocks writers. Queue entries being started and start reservations carry the starter's identity, so a recycled PID neither keeps an entry "starting" nor holds a slot. / Starty przetrwają zabicie watcha w połowie. Każdy nowy worktree dostaje potwierdzenie checkoutu (znacznik własności, wcześniej tylko na osobnym woluminie), więc ponowienie zabitego startu kończy własny przerwany checkout albo usuwa pusty katalog dopiero utworzony przez Git, zamiast kończyć się błędem „unsafe start residue”; katalogu bez potwierdzenia nadal nic nie rusza. Blokady zapisu stanu (dziennik watcha, stan hosta) zapisują czas startu właściciela jak `start.lock`: PID przydzielony ponownie po restarcie systemu lub zabitym watchu albo blokada starsza niż start systemu nie blokuje już zapisów. Wpisy kolejki w trakcie startu i rezerwacje startów niosą tożsamość procesu, więc ponownie użyty PID nie trzyma wpisu w stanie „starting” ani miejsca.

- WATCHOVERLOAD0328: Under host overload the watch stays visibly alive. A watch log or journal line is one in-place append instead of a read-and-rewrite of the whole log under the write lock that queue starts wait for. Repeated stage timeouts (6 in 2 min) or memory pressure (macOS pressure level, Linux PSI) make the watch overloaded: `usage`, `disk alerts`, `remote host samples`, `host sampling`, `window decorations`, `collisions` and integration GC proposals run less often and back off while they time out, no new local task starts, and a degraded snapshot (`degraded: overload`, `overload`) is republished whenever a publication is late, not only behind status collection. A watch degraded for `watch.degraded_alarm_min` (default 10) minutes, or whose data is older than `watch.stale_alarm_s`, tells the owner once per incident: desktop notice, `watch-degraded` event and a WALL post; `watch-recovered` ends it. / Przy przeciążeniu maszyny watch pozostaje widocznie żywy. Wiersz dziennika watcha lub journala jest jednym dopisaniem w miejscu zamiast odczytu i przepisania całego pliku pod blokadą, na którą czekają starty z kolejki. Powtarzające się przekroczenia czasu etapów (6 w 2 min) albo presja pamięci (poziom presji macOS, PSI Linuksa) oznaczają przeciążenie: etapy dodatkowe działają rzadziej i wydłużają odstęp, gdy dalej przekraczają czas, żadne nowe zadanie lokalne nie startuje, a zdegradowana próbka (`degraded: overload`, `overload`) jest publikowana przy każdej spóźnionej publikacji. Watch zdegradowany przez `watch.degraded_alarm_min` (domyślnie 10) minut albo z danymi starszymi niż `watch.stale_alarm_s` raz na incydent zawiadamia właściciela: powiadomienie, zdarzenie `watch-degraded` i wpis na WALL; `watch-recovered` kończy incydent.

- EFFORTSHOW0329: The model matrix no longer changes a requested effort silently (codex high → medium, medium → low): the head line of the `new`/`queue` preview and the confirm answer show `REQUESTED→APPLIED: effort high → medium (matrix class bugfix)` with the reason (matrix class, banned model, effort cap, Kimi mapping). / Macierz modeli nie zmienia już po cichu żądanego effortu: pierwsza linia podglądu `new`/`queue` i odpowiedź potwierdzenia pokazują `REQUESTED→APPLIED: effort high → medium (matrix class bugfix)` wraz z powodem.

- CAPSTALE0329: A stale plan reading in the capacity line ("Codex: brak aktywnej sesji od 1.0 h (odczyt z 16:07)") no longer freezes with the age it had when the watch snapshot was written: the label is recomputed with the current age on every read. While tasks of that provider are active it says the reading is out of date ("odczyt planu nieaktualny … mimo N aktywnych zadań") instead of claiming no session is active. / Nieaktualny odczyt planu w linii pojemności nie zamarza już z wiekiem z chwili zapisu migawki watch: etykieta jest liczona od nowa przy każdym odczycie. Gdy zadania dostawcy są aktywne, mówi, że odczyt jest nieaktualny, zamiast twierdzić, że nie ma aktywnej sesji.

- PULLSCOPE0329: `pull_ready` without a cohort no longer pulls and acknowledges other chats' reports: a chat (`as: "chat:<name>"` or its mapped MCP client) takes only its own, like `events_since`, and is told how many reports of other chats it left; `all_chats: true` takes every chat's. The `as` argument now also reaches `queue_pause`/`queue_resume` (needed for `own_chat`). / `pull_ready` bez kohorty nie odbiera już i nie potwierdza raportów innych czatów: czat bierze tylko swoje (jak `events_since`) i dostaje liczbę pominiętych raportów innych czatów; `all_chats: true` bierze wszystkie. Argument `as` dociera też do `queue_pause`/`queue_resume`.

- RESIDUE0329: A worktree left by a task's own failed setup no longer blocks the task forever with "unsafe start residue". `git worktree add` now leaves an ownership marker (task and directory identity) in the repository's git directory; on retry, residue that is provably that task's (same directory, no prompt delivered, no agent/git process in it) is moved to the Trash, its registration is set aside, and the task starts again under the same ID. Other residue is kept and the error prints the exact command to clear it. / Worktree pozostawiony przez nieudany setup zadania nie blokuje go już na stałe błędem „unsafe start residue”. `git worktree add` zostawia znacznik własności; przy ponowieniu pozostałość, która na pewno należy do tego zadania, trafia do Kosza i zadanie startuje ponownie pod tym samym ID. Inne pozostałości zostają, a błąd podaje dokładne polecenie.

- PAUSE0329: Pausing and resuming the queue is now an event (`queue-paused` / `queue-resumed` in events_since) naming who did it (cli, board, MCP client) and why; the pause file records it. A pause still in force when watch restarts is announced once by the new watcher, and held entries show who paused the queue. `queue resume --cohort <name>` / `--chat <name>` (MCP `queue_resume` with `cohort` or `own_chat: true`) lets only that cohort or chat start while the rest stays paused; a plain resume still resumes everything. / Wstrzymanie i wznowienie kolejki jest zdarzeniem (`queue-paused` / `queue-resumed`) z informacją, kto (cli, board, klient MCP) i dlaczego. Wstrzymanie trwające po restarcie watch nowy watcher ogłasza raz, a wstrzymane wpisy pokazują, kto wstrzymał kolejkę. `queue resume --cohort <nazwa>` / `--chat <nazwa>` (MCP `queue_resume` z `cohort` lub `own_chat: true`) uruchamia tylko tę kohortę lub czat; zwykłe resume nadal wznawia wszystko.

- LOGIN0329: A host whose provider CLI shows `loggedIn: unknown` (GLM has no login check) is no longer held as "wymagany CLI i logowanie": only a confirmed logged-out CLI holds a start. Hold reasons now say what is wrong (CLI missing, or logged out), and a start on a host with an unknown login says so in its placement reason. / Host, którego CLI dostawcy ma `loggedIn: unknown` (GLM nie ma sprawdzenia logowania), nie jest już wstrzymywany jako „wymagany CLI i logowanie”: start wstrzymuje tylko potwierdzone wylogowanie. Powody wstrzymania mówią, co jest nie tak (brak CLI albo wylogowanie), a start przy nieznanym logowaniu mówi o tym w powodzie rozmieszczenia.

- ROUTE0329: Automatic placement (`host: auto`, or no host with `placement.default: auto`) no longer sends a task to a remote host that cannot get its base: a base that exists only as a local branch of the dispatcher's clone (no `origin/<base>`, no `refs/remotes/<host>/<base>`, no `hosts.<h>.mac_ssh`) keeps the task local. The queue/new preview warns about the skipped host, and for an explicit remote host says the start will fail and prints the fix. / Automatyczne rozmieszczanie nie wysyła już zadania na host zdalny, który nie może pobrać bazy: baza istniejąca tylko jako lokalna gałąź klonu dyspozytora (bez `origin/<baza>`, `refs/remotes/<host>/<baza>` i `hosts.<h>.mac_ssh`) zostawia zadanie lokalnie. Podgląd queue/new ostrzega o pominiętym hoście, a przy jawnym hoście zdalnym mówi, że start się nie uda, i podaje poprawkę.

## [0.27.16] - 2026-12-11

- BOARDHANG0325-SOAK (internal tests): The board soak test lets the app finish its pending event-loop turns before moving virtual time, so a key answered at once is no longer measured against the next 2 s refresh. / BOARDHANG0325-SOAK (testy wewnętrzne): Test długotrwały boardu pozwala aplikacji dokończyć oczekujące tury pętli zdarzeń przed przesunięciem wirtualnego czasu, więc natychmiast obsłużony klawisz nie jest już mierzony do następnego odświeżenia co 2 s.

- QUEUEVOLUME0326: Queue previews show missing worktree volumes even when a project link cannot resolve. Placement reads current worktree settings on every refresh. Link ownership and validation are checked at launch. / Podgląd kolejki pokazuje brak woluminu worktree także wtedy, gdy nie można rozwiązać linku projektu. Wybór hosta czyta bieżące ustawienia worktree przy każdym odświeżeniu. Własność i poprawność linków są sprawdzane przy uruchomieniu.

- FIFOHANDOFF0326: A withdrawn draft cannot be submitted with `send --enter-only`. The FIFO waits for an idle, readable, empty composer before advancing past a withdrawn or unconfirmed delivery. Exact transcript enqueues stay pending until injection or withdrawal. / Wycofanej wklejki nie można zatwierdzić przez `send --enter-only`. Kolejka czeka na bezczynne, czytelne i puste pole przed przejściem dalej po wycofanej lub niepotwierdzonej dostawie. Dokładne wpisy kolejki z transkryptu pozostają oczekujące do wstrzyknięcia lub wycofania.

- SLASHPROOF0326: Claude slash commands require a verified draft, a successful Enter and fresh command output on screen. / Polecenia ukośnikowe Claude wymagają zweryfikowanej wklejki, udanego Enter i nowego wyniku polecenia na ekranie.

- USAGEHOST0321: `agentctl usage` marks a task on another host whose session logs are not readable here as `n/d (host <name>)`, with a line saying its usage was not read from that host (`unreadHost` in `--json`), instead of an unexplained 0 sessions / n/d. / `agentctl usage` oznacza zadanie na innym hoście, którego logów sesji nie da się tu odczytać, jako `n/d (host <nazwa>)`, z wierszem, że zużycie nie zostało odczytane z tego hosta (`unreadHost` w `--json`), zamiast niewyjaśnionych 0 sesji / n/d.

- SENDCLEAR0321: `send "/clear"` (and other known Claude slash commands) to a Claude task is confirmed by the screen: after a successful Enter on the verified draft, the screen shows a new Claude banner after reset or a new exact command echo; before, it stayed confirming forever because a slash command fires no hook and writes no transcript line. The FIFO no longer waits forever: an unconfirmed follow-up that left the input holds the next message for `delivery_confirm_s` (one hour for a screen-only queue indication), then the journal records it as unconfirmed and the queue moves on. A message withdrawn after its delivery began is never pasted again and releases the queue as soon as the composer is safely empty. / `send "/clear"` (i inne znane polecenia Claude) do zadania Claude jest potwierdzane ekranem: po udanym Enter na zweryfikowanej wklejce ekran pokazuje nowy nagłówek Claude po resecie albo nowe dokładne echo polecenia; wcześniej zostawało „confirming” bez końca, bo polecenie nie wywołuje hooka ani nie zapisuje linii transkryptu. Kolejka FIFO nie czeka już bez końca: niepotwierdzony follow-up, który zniknął z pola, wstrzymuje następną wiadomość przez `delivery_confirm_s` (godzinę przy wskazaniu kolejki tylko na ekranie), potem dziennik zapisuje go jako niepotwierdzony i kolejka idzie dalej. Wiadomość wycofana po rozpoczęciu dostarczania nigdy nie jest wklejana ponownie i zwalnia kolejkę, gdy pole jest bezpiecznie puste.
- BOARDHANG0325: The board stays responsive on large queues. Queue descriptions resolve only repository paths and placement settings, avoiding repeated task and archive scans for project links. The link owner index is reused within each watch tick. / Board reaguje sprawnie przy dużych kolejkach. Opis kolejki odczytuje tylko ścieżki repozytoriów i ustawienia wyboru hosta, bez wielokrotnego skanowania zadań i archiwum na potrzeby linków projektu. Indeks właścicieli linków jest używany ponownie w ramach jednego cyklu watch.

- BOARDHANG0325-CWD: `agentctl` started from a deleted directory (a removed worktree) no longer crashes with `ENOENT: process.cwd failed … uv_cwd` when the board loads Ink. The CLI moves to the home folder before loading any module and prints one notice line; relative paths are still refused. / `agentctl` uruchomiony w usuniętym katalogu (skasowanym worktree) nie kończy się już błędem `ENOENT: process.cwd failed … uv_cwd` przy ładowaniu Ink przez board. CLI przechodzi do katalogu domowego przed załadowaniem modułów i wypisuje jedną linię informacji; ścieżki względne są nadal odrzucane.

## [0.27.15] - 2026-12-10

- RECORD0323: Record scans track edits to the target of a symlinked TASK.md. / Skan rekordów śledzi zmiany w docelowym pliku dowiązania TASK.md.

- PIDLOCK0323: Recovery detects a holder PID recycled to the contender and compares fresh process identities. macOS probes use a fixed locale and time zone. / Odzyskiwanie wykrywa ponowne przydzielenie PID procesu trzymającego blokadę procesowi, który próbuje ją przejąć, i porównuje aktualne dane procesów. Na macOS używa stałych ustawień języka i strefy czasowej.

- TICKBLOCK0322: Watch reuses path lookups and link ownership records within each tick or maintenance job. Unchanged task headers are reused across scans. This removes repeated filesystem work that stalled snapshot publication on large queues. / Watch korzysta ponownie z rozwiązanych ścieżek i rekordów właścicieli linków w obrębie cyklu lub zadania konserwacji. Kolejne skany wykorzystują niezmienione nagłówki zadań. Usuwa to powtarzające się operacje na dysku, które zatrzymywały publikację migawek przy dużej kolejce.

- TICKBLOCK0322-LOCK / RESIDUE: `start.lock` records the holder’s process start time. Watch can reclaim dead or zombie holders and detect a recycled PID. A queued start interrupted in `git worktree add` can retry on a mounted volume. / `start.lock` zapisuje czas uruchomienia procesu. Watch może przejąć blokadę po zakończeniu procesu lub wykryciu zombie i rozpoznać ponownie przydzielony PID. Start z kolejki przerwany w `git worktree add` można ponowić na zamontowanym woluminie.

- RECOVER0323: Receipt-backed checkout recovery restores missing tracked files while preserving existing files, staged changes and local commits. If the original Git process is still running, the queue retries later. / Odzyskiwanie checkoutu z potwierdzeniem odtwarza brakujące pliki śledzone, zachowując istniejące pliki, zmiany w indeksie i lokalne commity. Jeżeli pierwotny proces Gita wciąż działa, kolejka ponawia próbę później.

- WATCHHOST0316 (internal tests): The hung-SSH test keeps the event loop alive while status collection waits for its budget. / WATCHHOST0316 (testy wewnętrzne): Test zawieszonego SSH utrzymuje pętlę zdarzeń do wyczerpania budżetu zbierania statusu.

- ACTL-0314 (internal tests): The board log failure test uses a regular file as the log’s parent path. / ACTL-0314 (testy wewnętrzne): Test błędu zapisu logu boardu używa zwykłego pliku jako ścieżki nadrzędnej logu.

- WATCHDATE0310: Watch skips out-of-range timestamp entries and still warns about steps with valid timestamps. / Watch pomija wpisy z datami poza zakresem i nadal ostrzega o etapach z prawidłowymi datami.

[Release notes](docs/release-notes/0.27.15.en.md) · [Informacje o wydaniu](docs/release-notes/0.27.15.pl.md).

## [0.27.14] - 2026-12-10

- WATCHPEER0319: One failed pane read leaves earlier data for that task while other tasks on its host can refresh. / Błąd odczytu jednego panelu pozostawia starsze dane tego zadania, a dane pozostałych zadań na hoście mogą zostać odświeżone.

- BOARDDEAD0319: The board gives a stopped watch's stale-publication warning priority over the last skipped stage. / Board pokazuje ostrzeżenie o nieaktualnej publikacji zatrzymanego watcha przed komunikatem o ostatnim pominiętym etapie.

- HOSTGCRECOVER0319: Remote GC measurements resume once the host probe succeeds, even when old task state still marks the host offline. / Pomiary zdalnego GC są wznawiane po udanej próbie połączenia, nawet jeśli zapisany stan zadań nadal wskazuje, że host jest niedostępny.

- WATCHSAMPLE0319: Watch keeps the previous host sample when a remote read fails and marks an unsampled attempt as unconfirmed. Shutdown cancels the sampler's SSH commands. / Watch zachowuje poprzednią próbkę po błędzie odczytu zdalnego i oznacza stan nieodczytanej próby jako niepotwierdzony. Zatrzymanie watch przerywa polecenia SSH próbkowania.

- BOARDIDLE0318: An idle board does near-zero work. A board started while the watch is alive but its data is old shows the watch snapshot with the stale marker instead of running its own full collection (current + archive + tokens); a board action can still ask for one. The board no longer reads package.json or the provider holds on every frame and parses each new watch snapshot once. / Bezczynny board prawie nie zużywa CPU. Board uruchomiony, gdy watch działa, ale jego dane są stare, pokazuje migawkę watch ze znacznikiem nieaktualności zamiast własnego pełnego zbierania (bieżące + archiwum + tokeny); akcja na boardzie nadal może je wywołać. Board nie czyta już package.json ani blokad dostawców przy każdej klatce i parsuje każdą nową migawkę watch jeden raz.

- WATCHSTALL0318: Watch no longer waits for remote hosts before publishing its snapshot. Window listings, screens and report/transcript mirrors of a host are read by a separate sampler, one sample per host at a time and bounded per tick; status collection uses the last sample and marks rows from a sample older than 60 s ("próbka hosta … sprzed N s"). The remote GC measurement runs only for hosts that answered the latest probe, at most every 10 minutes (its cache is valid for 15 minutes). / Watch nie czeka już na hosty zdalne przed publikacją migawki. Listę okien, ekrany oraz kopie raportów i transkryptów hosta odczytuje osobny próbkarz — jedna próbka na host naraz, z limitem czasu w każdym cyklu; zbieranie statusu korzysta z ostatniej próbki i oznacza wiersze z próbki starszej niż 60 s („próbka hosta … sprzed N s”). Pomiar zdalnego GC działa tylko dla hostów, które odpowiedziały na ostatnią próbę, najwyżej co 10 minut (jego cache jest ważny 15 minut).

[Release notes](docs/release-notes/0.27.14.en.md) · [Informacje o wydaniu](docs/release-notes/0.27.14.pl.md).


## [0.27.13] - 2026-12-09

- ACTL-0314 (internal tests): The board log failure fixture runs on Node 22 under WSL. / ACTL-0314 (testy wewnętrzne): Przypadek testowy błędu zapisu logu boardu działa na Node 22 pod WSL.
- SENDREMOTE0309: A Claude (or GLM) follow-up longer than its composer window is delivered again. Claude Code scrolls such a composer (a detached 80x24 remote window, a narrow pane) and draws "─── ↑ N more ───" in its top border; agentctl now reads that frame with Claude rules instead of falling through to the Codex footer rules, records the paste and presses Enter. A field agentctl cannot read is refused in the name of the agent actually checked. `send --enter-only` presses Enter when agentctl pasted the pending message and the field shows exactly that text (also when no image of the paste could be recorded); foreign text, a placeholder or a partial text are still refused. The MCP `enter_only` preview reads a remote pane live instead of the cached sample. The Codex field match tolerates carriage returns, line-end whitespace and re-wraps at another width; interior spacing and every other byte stay exact. / Wiadomość do Claude (lub GLM) dłuższa niż okno composera znów jest dostarczana. Claude Code przewija taki composer (odłączone okno 80x24 na hoście zdalnym, wąski panel) i rysuje „─── ↑ N more ───” w górnej ramce; agentctl czyta tę ramkę regułami Claude zamiast reguł stopki Codexa, zapisuje wklejkę i wciska Enter. Pole, którego nie da się odczytać, jest odrzucane w imieniu faktycznie sprawdzanego agenta. `send --enter-only` wciska Enter, gdy agentctl wkleił oczekującą wiadomość, a pole pokazuje dokładnie ten tekst (także gdy obrazu wklejki nie udało się zapisać); obcy tekst, placeholder lub fragment są nadal odrzucane. Podgląd MCP `enter_only` czyta panel zdalny na żywo zamiast zapamiętanej próbki. Dopasowanie pola Codexa toleruje znaki CR, białe znaki na końcu linii i ponowne zawinięcie przy innej szerokości; odstępy wewnątrz tekstu i każdy inny bajt muszą się zgadzać.
- UPDATEVERDICT02713: Post-update health uses the candidate's shared watch restart verdict when available. / Kontrola po aktualizacji korzysta ze wspólnej decyzji kandydata o restarcie watcha, gdy jest dostępna.
- UPDATETAG02713: Clone updates resolve origin tags without fetching into local tags. / Aktualizacja klonu rozpoznaje tagi origin bez zapisywania w lokalnych tagach.
- UPDATEREF0304: Clone updates prune and fetch origin, print the resolved commit SHA and install that commit. A positional ref is an alias for `--ref`. / Aktualizacja klonu pobiera origin z usuwaniem nieaktualnych referencji, wypisuje SHA i instaluje wskazany commit. Referencję można podać pozycyjnie lub przez `--ref`.
- UPDATEHEALTH0304: The health window starts after restart. Advancing watch ticks can extend it from three to at most five minutes. A stalled or unhealthy candidate triggers rollback. / Okno kontroli zdrowia zaczyna się po restarcie. Postęp watch może wydłużyć je z trzech do najwyżej pięciu minut. Zastój lub błąd kandydata uruchamia wycofanie.
- UPDATEBACKUP0304: Clone updates retain the three newest marked backups and protect `.previous`. Dry run lists older backups eligible for removal. / Aktualizacja klonu zachowuje trzy najnowsze oznaczone kopie i chroni `.previous`. Tryb próbny wypisuje starsze kopie kwalifikujące się do usunięcia.
- WATCHHEALTH0305: One `watchHealth()` verdict (ok / degraded / stale / dead) now serves the watchdog, doctor, board, status line, MCP status/doctor, the dead-watch alarm and the upgrade health check, with separate data age (`at`, not advanced by a degraded publication), publication age and the skipped-stage list. Stall detection and step budgets use a monotonic clock; a sleep of the machine (Thermal Emergency Sleep included) is no longer read as a 10-minute event-loop stall (no exit 75, no restart), is not counted in the ages, and is logged once as "resumed after sleep N s". The watchdog restarts only a dead watch or one whose heartbeat stopped on the monotonic clock, never a slow one whose heartbeat advances. Regression: tests/watchhealth0305-sleep.test.ts (fails on v0.27.10) and tests/watchhealth0305.test.ts, catalog WATCHHEALTH0305. / Jedna ocena `watchHealth()` (ok / degraded / stale / dead) obsługuje teraz watchdoga, doctor, tablicę, linię statusu, status i doctor MCP, alarm martwego watcha i kontrolę zdrowia po aktualizacji, z osobnym wiekiem danych (`at`, niezmienianym przez zdegradowaną publikację), wiekiem publikacji i listą pominiętych etapów. Wykrywanie zawieszeń i budżety etapów używają zegara monotonicznego; uśpienie maszyny (także Thermal Emergency Sleep) nie jest już odczytywane jako 10-minutowe zawieszenie pętli zdarzeń (bez exit 75 i restartu), nie liczy się do wieku i jest zapisywane raz jako „resumed after sleep N s”. Watchdog restartuje tylko martwy watch albo taki, którego heartbeat stanął na zegarze monotonicznym, nigdy wolny watch z postępującym heartbeatem.

## [0.27.12] - 2026-12-08

Stabilization of watch, board and MCP writes: cached watch inputs (HOTSCAN0295), board rows from the watch snapshot (BOARDSNAP0297), MCP writes on their own ordered, crash-safe loop (WRITEQ0298, WRITEQ0298B), swallowed Enter retry (SENDENTER0300), separate SSH reachability ping (SSHPROBE0299), deterministic gate tests and `agentctl-update --dry-run` without commands (GATEFIX0296, UPDATEDRY0296, USAGETEST0301). / Stabilizacja watch, boardu i zapisów MCP: buforowane dane watch (HOTSCAN0295), wiersze boardu z migawki watch (BOARDSNAP0297), zapisy MCP we własnej, uporządkowanej i odpornej na awarie pętli (WRITEQ0298, WRITEQ0298B), ponawianie połkniętego Enter (SENDENTER0300), osobny ping dostępności SSH (SSHPROBE0299), deterministyczne testy bramek i `agentctl-update --dry-run` bez uruchamiania poleceń (GATEFIX0296, UPDATEDRY0296, USAGETEST0301).

[Release notes](docs/release-notes/0.27.12.en.md) · [Informacje o wydaniu](docs/release-notes/0.27.12.pl.md).

- PRODSHAPE0303: On Linux the watch task index no longer asks Node for a recursive `fs.watch` (emulated there by a synchronous walk of the whole state tree, 17–55 s of a blocked first tick). It watches the state folder and each task folder one level deep; a TASK.md change still marks only its task. macOS and Windows keep the native recursive watch. / Na Linuksie indeks zadań watch nie prosi już Node o rekurencyjne `fs.watch` (emulowane tam synchronicznym przejściem całego drzewa stanu, 17–55 s zablokowanego pierwszego cyklu). Obserwuje folder stanu i każdy folder zadania o jeden poziom; zmiana TASK.md nadal oznacza tylko swoje zadanie. macOS i Windows zachowują natywne rekurencyjne obserwowanie.

- REL02712-LIVE: The live delivery checks (hotfix-0173, nc-workflow, p15-send) follow the SENDENTER0300 contract: watch retries Enter only for the byte-exact paste (7 Enters at most, never a second paste), then needs-attention names `send --enter-only`; a retried Enter must be confirmed by the hook. / Testy live dostarczania sprawdzają kontrakt SENDENTER0300: watch ponawia Enter tylko dla dokładnie tej wklejki (najwyżej 7 Enter, bez drugiego wklejenia), potem needs-attention wskazuje `send --enter-only`; ponowiony Enter musi potwierdzić hook.

- INT02712: The integration keeps two test-only adjustments: the prodshape canary record types its effort as a literal, and the board soak allows one WALL badge frame per refresh now that agent events no longer force a second refresh (BOARDSNAP0297). / Integracja zawiera dwie poprawki wyłącznie w testach: rekord canary prodshape ma typ literału dla effort, a soak boardu dopuszcza jedną klatkę plakietki WALL na odświeżenie, bo zdarzenia agentów nie wymuszają już drugiego odświeżenia (BOARDSNAP0297).

- WRITEQ0298B FIFO: Deferred MCP writes reserve every task and queue entry in the confirmed scope, including prefixes, cohort cancellation and queue replacement. / Odroczone zapisy MCP zachowują kolejność dla wszystkich zadań i wpisów kolejki z potwierdzonego zakresu, także przy skrótach ID, anulowaniu kohorty i podmianie w kolejce.
- WRITEQ0298B audit: Concurrent confirms and the watcher append complete audit records without overwriting each other. / Równoległe potwierdzenia i watch dopisują pełne wpisy audytu bez nadpisywania.
- WRITEQ0298B recovery: Watch publishes missing final events after a restart. An interrupted write with an unknown outcome is reported as failed and requires a fresh preview. / Po restarcie watch publikuje brakujące zdarzenia końcowe. Przerwany zapis o nieznanym wyniku zgłasza jako błąd i wymaga nowego podglądu.
- WRITEQ0298B heartbeat: Watch refreshes the heartbeat even when a snapshot read is waiting on storage. / Watch odświeża heartbeat także wtedy, gdy odczyt migawki czeka na dysk.
- SENDENTER0300: A follow-up whose Enter a busy, redrawing or loaded TUI swallowed no longer stays in the input field until someone attaches. Watch retries Enter for the same delivery while two captures in a row show the field byte for byte as agentctl's paste: at most 7 Enters in all, with 5–40 s backoff, never a second paste and no Enter on a changed field. A message that left the field is no longer reported as "nie dostarczono – tekst w polu wpisywania". After the last Enter one needs-attention names `agentctl send --enter-only TASK`. / Wiadomość, której Enter połknęło zajęte, przerysowujące się lub przeciążone TUI, nie zostaje już w polu wpisywania do czasu podłączenia się człowieka. Watch ponawia Enter dla tej samej dostawy, gdy dwa kolejne capture pokazują pole bajt w bajt jako wklejkę agentctl: najwyżej 7 Enter łącznie, z przerwami 5–40 s, bez ponownego wklejania i bez Enter w zmienionym polu. Wiadomość, która opuściła pole, nie jest już opisywana jako „nie dostarczono – tekst w polu wpisywania”. Po ostatnim Enter jedno needs-attention podaje `agentctl send --enter-only TASK`.

- WRITEQ0298: Watch applies accepted MCP writes (close, gc, queue_rm, send, …) on its own loop, woken by the request folder and a 1 s poll, so a slow status collection or maintenance step no longer holds them for minutes. Requests about one task, cohort, queue line or GC keep their confirm order; others run in parallel. A restart applies pending requests and never repeats an interrupted one. The heartbeat is refreshed every second, and while status collection runs past the interval, watch republishes the snapshot as degraded with its data age. / Watch wykonuje przyjęte zapisy MCP (close, gc, queue_rm, send, …) we własnej pętli, budzonej przez katalog zleceń i odpytywanie co 1 s, więc wolne zbieranie statusu ani etap konserwacji nie wstrzymują ich już na minuty. Zlecenia dotyczące jednego zadania, kohorty, linii kolejki lub GC zachowują kolejność potwierdzeń; pozostałe wykonują się równolegle. Restart wykonuje oczekujące zlecenia i nigdy nie powtarza przerwanego. Heartbeat odświeża się co sekundę, a gdy zbieranie statusu trwa dłużej niż interwał, watch ponownie publikuje migawkę jako zdegradowaną z wiekiem danych.

- HOTSCAN0295: Watch reuses settled pane classifications and unchanged report and usage readings across ticks. Capacity folds events from the last seven days. / Watch zachowuje klasyfikację ustabilizowanych paneli oraz niezmienione odczyty raportów i zużycia między przebiegami. Pojemność uwzględnia zdarzenia z ostatnich siedmiu dni.
- BOARDSNAP0297: The board renders its rows from the watch snapshot (the file MCP status reads) and no longer runs its own status collection, archive scan or per-row Git probes while the snapshot is fresh. Agent events only mark the board dirty, so an event storm adds no reloads beyond the paced cadence; Git progress loads for the selected row only and again only when its Git files change; tokens and plans come from the watch usage snapshot. A stale snapshot keeps its stale line and gets one collection at start, then at most one per board action every 30 s. / Board rysuje wiersze z migawki watch (pliku czytanego przez MCP status) i przy świeżej migawce nie zbiera już sam stanu, nie skanuje archiwum ani nie pyta Gita o każdy wiersz. Zdarzenia agentów tylko oznaczają board do odświeżenia, więc burza zdarzeń nie dodaje przeładowań ponad zwykły rytm; postęp Git wczytuje się tylko dla zaznaczonego wiersza i ponownie dopiero po zmianie jego plików Git; tokeny i plany pochodzą z migawki zużycia watch. Przy starej migawce zostaje linia ostrzeżenia, a board zbiera stan raz na starcie, potem najwyżej raz na akcję na boardzie co 30 s.
- SSHPROBE0299: SSH reachability uses a separate ping and confirms outages after two failed checks by default (`reachability_failures` per host). A working direct connection lets agentctl replace a stalled SSH socket without repeating writes. Capability samples are cached for 60 seconds and marked stale after a timeout or expiry. / Dostępność SSH sprawdza osobny ping, a domyślnie awarię potwierdzają dwie nieudane próby (`reachability_failures` dla hosta). Działające połączenie bezpośrednie pozwala wymienić zawieszone gniazdo SSH bez ponawiania zapisów. Próbki możliwości hosta są ważne przez 60 sekund, a po przekroczeniu limitu czasu lub wygaśnięciu mają oznaczenie `capabilities stale`.
- The usage snapshot regression expires its simulated response budget when the fake tmux blocks, so slow test I/O cannot trigger a spurious queue fallback. / Test regresji migawki zużycia wyczerpuje symulowany budżet odpowiedzi, gdy atrapa tmux się blokuje, więc wolne operacje wejścia i wyjścia w teście nie wywołują błędnie odczytu kolejki.
- GATEFIX0296C-CANDIDATE: The live report-candidate check waits for a complete snapshot before reading MCP status. / Test kandydata raportu czeka na pełną migawkę przed odczytem statusu MCP.

- GATEFIX0296C-CANARY: Prodshape uses its fake panes in process and checks the live inventory across GC archiving. / Prodshape korzysta z atrap paneli w procesie i sprawdza bieżący stan przed archiwizacją GC i po niej.

- GATEFIX0296C-PHONE: Live phone waits for mock ntfy readiness, watcher observations and retry delivery. / Test telefonu czeka na gotowość atrapy ntfy, obserwację watch i ponowne dostarczenie.

- GATEFIX0296C-PRODSHAPE: Prodshape aligns the publication cycle budget with its existing 15 s tick SLA. / Prodshape dopasowuje budżet publikacji do dotychczasowego limitu 15 s na cykl.

- GATEFIX0296C-SOAK: Board soak sends each watch burst and waits for each help frame on virtual time. / Test tablicy dostarcza serie zdarzeń i czeka na klatki pomocy w czasie wirtualnym.

- GATEFIX0296C-P19: P19 setup holds both repository steps open until the MCP reads reply. / P19 wstrzymuje konfigurację obu repozytoriów do czasu odpowiedzi MCP.

- GATEFIX0296C-MCP: FIELD0253-BG and P83 hold their MCP budget clock through preview and confirm. / FIELD0253-BG i P83 wstrzymują zegar budżetu MCP podczas podglądu i potwierdzania.

- GATEFIX0296-P19: The p19-stdio test checks the final status on the first snapshot from a complete status collection; a watch cycle that skipped the collection under load no longer fails it. / Test p19-stdio sprawdza końcowy status na pierwszym snapshocie z pełnego zbierania statusu; cykl watch, który pod obciążeniem pominął ten etap, już go nie wywraca.

- GATEFIX0296-BOARD: `tests/board-render.test.ts` waits for rendered frames instead of 4–10 s wall-clock deadlines and sleeps; every key waits for the frame of the previous one, because Ink merges printable keys written together and holds a lone Esc. / `tests/board-render.test.ts` czeka na wyrenderowane klatki zamiast terminów 4–10 s i uśpień; każdy klawisz czeka na klatkę poprzedniego, bo Ink łączy drukowalne klawisze wysłane razem i wstrzymuje samotny Esc.

- GATEFIX0296-P85: The P85 MCP doctor test asserts the work done (no worktree walk, full answer under a held budget clock) instead of a 2 s wall-clock limit that failed on a loaded host. / Test P85 (MCP doctor) sprawdza wykonaną pracę (brak przechodzenia worktree, pełna odpowiedź przy zatrzymanym zegarze budżetu) zamiast limitu 2 s czasu zegarowego, który zawodził na obciążonym hoście.

- UPDATEDRY0296: `agentctl-update --dry-run` again runs no command: the RETAIN0291 branch lookup (`git rev-parse refs/remotes/origin/<ref>`) is printed with a note instead of being executed. / `agentctl-update --dry-run` znów nie uruchamia żadnego polecenia: wyszukiwanie gałęzi RETAIN0291 (`git rev-parse refs/remotes/origin/<ref>`) jest tylko wypisywane z adnotacją, a nie wykonywane.

- GATEFIX0296-QUARANTINE: The regression catalog has a reviewed known-failure list (`QUARANTINE`: test, reason, owner, reviewer, added, expiry at most 30 days later). Every gate tier and `npm run regression` print `QUARANTINED` for each entry; only a failure of exactly that test passes, and an expired or incomplete entry fails every tier. No test is quarantined. / Katalog regresji ma przeglądaną listę znanych błędów (`QUARANTINE`: test, powód, właściciel, recenzent, data dodania, wygaśnięcie najwyżej 30 dni później). Każdy poziom bramki i `npm run regression` wypisują `QUARANTINED` dla każdego wpisu; przechodzi tylko błąd dokładnie tego testu, a wpis wygasły lub niekompletny oblewa każdy poziom. Żaden test nie jest w kwarantannie.

- GATEFIX0296-P19: The P19 stdio test holds the setup until every read and a repeated confirm have answered during it, instead of asserting 5 s/2 s wall-clock budgets and a 25 s loop deadline. / Test P19 przez stdio wstrzymuje setup, aż każdy odczyt i powtórne potwierdzenie odpowiedzą w jego trakcie, zamiast sprawdzać budżety 5 s/2 s czasu rzeczywistego i 25 s limit pętli.

- GATEFIX0296-SOAK: The board soak test waits for refresh, re-arm and render instead of racing 200 000 event-loop turns; virtual time moves only to deadlines due within the wait window. / Test wytrzymałościowy tablicy czeka na odświeżenie, ponowne uzbrojenie i rysowanie zamiast ścigać się z 200 000 obrotów pętli zdarzeń; czas wirtualny przesuwa się tylko do terminów w oknie oczekiwania.

- GATEFIX0296-BUDGET: `field0253-gc`, `fix0227-d6` and the phone MCP test inject a held response-budget clock, so the 8 s wall budget never decides them on a loaded host; the journal and receipts do. / `field0253-gc`, `fix0227-d6` i test MCP trybu telefonu wstrzykują wstrzymany zegar budżetu odpowiedzi, więc 8 s budżet czasu rzeczywistego nie rozstrzyga ich na obciążonym hoście; rozstrzygają dziennik i potwierdzenia.

- GATEFIX0296-UPDATE: The `agentctl-update` test fixture's fake git knows which branches origin has, so the UPDATEREF0291 lookup no longer turns `origin/main` into `origin/origin/main`; a new UPDATEREF0291 scenario covers the branch resolution. / Atrapa gita w testach `agentctl-update` zna gałęzie origin, więc wyszukiwanie UPDATEREF0291 nie zamienia już `origin/main` na `origin/origin/main`; nowy scenariusz UPDATEREF0291 sprawdza rozwiązywanie gałęzi.

- GATEFIX0296-PROOF: The SNAPSTARVE0288B regression proof is taken on 51113f8, the last commit before the fix, where it fails; the stale `PASSES` record on v0.27.10 (which had no publication cycle) is replaced. / Dowód regresji SNAPSTARVE0288B jest liczony na 51113f8, ostatnim commicie przed poprawką, gdzie scenariusz się wywraca; nieaktualny wpis `PASSES` na v0.27.10 (bez cyklu publikacji) został zastąpiony.

- GATEFIX0296-DOCS: `docs/configuration.md` and its Polish version describe `watch.archive_after_h` (RETAIN0291), so the configuration documentation check passes again. / `docs/configuration.md` i wersja polska opisują `watch.archive_after_h` (RETAIN0291), więc kontrola dokumentacji konfiguracji znów przechodzi.

- TMUXSNAP0294: The tmux status bar reads task counts from the watch snapshot and shows `stale` when the snapshot is missing or more than two minutes old. / Pasek statusu tmux czyta liczniki zadań z migawki watch i pokazuje `stale`, gdy migawki brakuje lub ma ponad dwie minuty.

- GITCACHE0294: Status batches local Git checks for open reports and reuses their results until the report changes. It skips Git checks for closed, cancelled, archived and already-pulled reports. / Status grupuje lokalne kontrole Git otwartych raportów i zachowuje wyniki do zmiany raportu. Pomija kontrole Git raportów zamkniętych, anulowanych, zarchiwizowanych i już pobranych zadań.

- BOARDCPU0292: The board waits at least four times as long as its last refresh took (a 1.6 s refresh no longer repeats every 2 s) and refreshes every 30 s after five minutes without a key; the next key refreshes at once. Task windows start their agent at nice 10, so watch, the board and the owner's own work keep the CPU first. / Board czeka co najmniej czterokrotność czasu ostatniego odświeżenia (odświeżenie trwające 1,6 s nie powtarza się już co 2 s), a po pięciu minutach bez klawisza odświeża co 30 s; następny klawisz odświeża od razu. Okna zadań uruchamiają agenta z nice 10, więc watch, board i praca właściciela mają pierwszeństwo do procesora.

- RETAIN0291: Watch reads only the state folder; once an hour it moves tasks closed or cancelled more than `watch.archive_after_h` hours ago (default 24, 0 = off) to the archive folder, which watch never scans. Reports, worktrees and history stay; `agentctl archive` also moves cancelled tasks. / Watch czyta tylko katalog stanu; raz na godzinę przenosi zadania zamknięte lub anulowane dawniej niż `watch.archive_after_h` godzin (domyślnie 24, 0 = wyłączone) do archiwum, którego watch nie przegląda. Raporty, worktree i historia zostają; `agentctl archive` przenosi też anulowane zadania.

- UPDATEREF0291: `agentctl-update --ref <branch>` deploys the fetched `origin/<branch>`, not a stale local branch of the same name. / `agentctl-update --ref <gałąź>` wdraża pobraną `origin/<gałąź>`, a nie starą lokalną gałąź o tej samej nazwie.
- SNAPSTARVE0288B: Watch gives the snapshot publication cycle the full step budget when the retained complete snapshot is older than `max(3 × interval, 10 s)`, so a sweep longer than `interval * 750` ms no longer starves the snapshot (status stuck on old rows or "No tasks"). / Watch daje cyklowi publikacji migawki pełny budżet etapu, gdy zachowana pełna migawka jest starsza niż `max(3 × interwał, 10 s)`, więc odczyt dłuższy niż `interval * 750` ms nie głodzi już migawki (status nie utyka na starych wierszach ani „No tasks”).

- STATUSJSON0288: Watch gives the first status sweep of a new state directory the full step budget instead of `interval * 750` ms, so MCP `status format=json` lists tasks right after start even under load; the short budget applies only while a complete snapshot exists to retain. / Watch daje pierwszemu odczytowi stanu w nowym katalogu stanu pełny budżet etapu zamiast `interval * 750` ms, więc MCP `status format=json` pokazuje zadania zaraz po starcie także pod obciążeniem; krótki budżet obowiązuje tylko, gdy istnieje pełna migawka do zachowania.

- CONSULTBODY0287: CONSULT freezes the owner brief ahead of context references, shows its size and first line, and warns about empty context. / CONSULT zamraża opis właściciela przed referencjami kontekstu, pokazuje jego rozmiar i pierwszy wiersz oraz ostrzega o pustym kontekście.

- CONSULTPIN0287: CONSULT pins explicit panel and synthesis models, rejects banned models, and previews effective models, efforts and effort changes. / CONSULT przypina jawnie wybrane modele panelu i syntezy, odrzuca zablokowane modele i pokazuje faktyczne modele, poziomy wysiłku oraz ich zmiany.

- P19START0287: The P19 stdio fixture waits for the watcher's live queue heartbeat before timing the MCP confirm. / Test P19 przez stdio czeka na sygnał gotowości kolejki watch przed pomiarem potwierdzenia MCP.

- WATCHSTALL0286: Watch publishes degraded snapshots while maintenance is slow. Disk and GC scans run in bounded subprocesses, automatic GC observes `disk.auto_gc.report_every` before planning, and two stall restarts within 30 minutes activate safe mode. / Watch publikuje migawki z oznaczeniem braków mimo wolnych prac w tle. Pomiary dysku i GC działają w procesach z limitem czasu, automatyczne GC sprawdza `disk.auto_gc.report_every` przed planowaniem, a dwa restarty po zawieszeniu w ciągu 30 minut włączają tryb awaryjny.

- Live release checks follow the 0.27.4 config-rejection wording and replay deferred report acknowledgements through watch before asserting them. / Testy live wydania sprawdzają nowy komunikat o odrzuconej konfiguracji i przed asercją odtwarzają przez watch odroczone potwierdzenia raportów.

- Report reads measure the 100 ms local WALL publication window on the MCP request clock; tests freeze that clock instead of depending on fsync latency (WSL) or suite load. / Odczyt raportu mierzy 100 ms okno lokalnej publikacji WALL zegarem żądania MCP; testy zamrażają ten zegar zamiast zależeć od opóźnienia fsync (WSL) lub obciążenia.

- REL0274-EVENTS-IO: Events count ready reports from the already indexed task headers instead of reopening every TASK.md. / Zdarzenia liczą gotowe raporty z już zindeksowanych nagłówków zadań zamiast ponownie otwierać każdy TASK.md.

- Watch treats a vanished agentctl tmux session as empty on tmux 3.4 ("can't find window", "no current target") instead of failing status collection every tick; also for remote host GC. / Watch traktuje zniknięcie sesji tmux agentctl w tmux 3.4 ("can't find window", "no current target") jako pustą listę zamiast błędu odczytu stanu w każdym przebiegu; dotyczy też GC hostów zdalnych.
- Watch again flags a configured report candidate (a `report:` pattern match) for open tasks such as needs-input, without a discovery walk for every row. / Watch ponownie oznacza kandydata raportu ze wzorca `report:` dla otwartych zadań, np. needs-input, bez przeszukiwania katalogów dla każdego wiersza.
- MCP status serves a complete watch snapshot up to 60 s old (like limits and queue_list), with its age, instead of the slow fallback when a loaded watch cycle exceeds two intervals. / MCP status zwraca pełny snapshot watch do 60 s (jak limits i queue_list) wraz z jego wiekiem zamiast wolnego odczytu zastępczego, gdy obciążony cykl watch przekracza dwa interwały.
- MCP limits and queue_list stay on the fresh watch snapshot when a provider hold or reservation changes after the tick; the parts that depend on them are derived again from the snapshot. / MCP limits i queue_list korzystają ze świeżego snapshotu watch także po zmianie blokady dostawcy lub rezerwacji po przebiegu; zależne od nich części są wyliczane ponownie ze snapshotu.
- An unreachable remote host's state file is written only when its state changes, not on every window inventory. / Plik stanu nieosiągalnego hosta zdalnego jest zapisywany tylko przy zmianie stanu, a nie przy każdym odczycie okien.
- Watch state writes and log appends fsync off the event loop, so a long admission round no longer stalls status and delivery under I/O pressure. / Zapisy stanu i dziennika watch wykonują fsync poza pętlą zdarzeń, więc długie przyjmowanie kolejki nie wstrzymuje już statusu i dostarczania przy obciążonym dysku.
- The release gate reads `npm pack --json` from npm 12, which keys the result by package name. / Bramka wydania odczytuje `npm pack --json` z npm 12, który zwraca obiekt według nazwy pakietu.
- `npm run gate` full/release run on Linux: Node 22.14.0 is provisioned for the host platform (verified against SHASUMS256) and Node 26 is the gate's own Node outside macOS, where Homebrew is not required. / `npm run gate` full/release działa na Linuksie: Node 22.14.0 jest pobierany dla platformy hosta (z weryfikacją SHASUMS256), a poza macOS Node 26 to Node uruchamiający bramkę, bez Homebrew.
- `npm run gate` falls back to the newest reachable release tag, with a warning, when the default base tag `agentctl-0181-rc1` is missing in the clone. / `npm run gate` przy braku domyślnego tagu bazowego `agentctl-0181-rc1` używa najnowszego osiągalnego tagu wydania i wypisuje ostrzeżenie.
- Live test harness runs on Linux hosts whose /usr/bin holds a real claude or codex: the sandbox PATH uses a masked copy of the system directories instead of refusing. / Środowisko testów live działa na Linuksie z prawdziwym claude lub codex w /usr/bin: PATH piaskownicy używa kopii katalogów systemowych bez agentów zamiast odmowy.
- Cached file reads no longer trust a file changed within the last 100 ms. On Linux a same-size rewrite in one clock tick could reuse the inode, so a queue entry kept its old status. / Odczyty z pamięci podręcznej nie ufają plikom zmienionym w ostatnich 100 ms. Na Linuksie zapis tej samej długości w jednym takcie zegara mógł dostać ten sam i-węzeł, przez co wpis kolejki zachowywał stary status.
- Watch preserves the last complete snapshot when its task inventory cannot be read. / Watch zachowuje ostatni pełny snapshot, gdy odczyt katalogu zadań kończy się błędem.
- Watch checks unchanged queue entries by file version and continues reading task headers while one file is delayed. Writing watch progress no longer rechecks every active task. / Watch sprawdza niezmienione wpisy kolejki po wersji pliku i czyta kolejne nagłówki podczas opóźnionego odczytu. Zapis postępu nie powoduje ponownego sprawdzania aktywnych zadań.
- Watch publishes complete rows before launching maintenance and shares its task inventory with usage sampling. The first tick still includes loading the initial inventory. / Watch publikuje pełne wiersze przed pracami pomocniczymi i używa wspólnego indeksu do odczytu zużycia. Pierwszy przebieg obejmuje początkowy odczyt indeksu.
- Confirmed GC revalidates task headers asynchronously and keeps cohort summaries in the event stream. Trash purge carries measured results by volume. / Potwierdzone GC sprawdza nagłówki asynchronicznie i zachowuje podsumowania kohort w zdarzeniach. Opróżnianie kosza zwraca pomiary według woluminu.

- Watch refreshes its index after a confirmed cancellation. Cached doctor and GC previews reuse asynchronous task inventories. / Watch odświeża indeks po potwierdzonym anulowaniu. Podglądy GC i skrócony doctor współdzielą asynchroniczny odczyt zadań.

- Watch reuses indexed headers for launch and status, checks plan readings separately from token accounting, and runs admission independently of status. Legacy launches wait for a named resume without a duplicate window-loss alert. / Watch współdzieli indeks nagłówków, oddziela odczyt limitów od zliczania tokenów i uruchamia kolejkę niezależnie od odczytu stanu. Przerwane starty starszej wersji czekają na jawne wznowienie bez powielonego alertu o oknie.
- MCP continues large responses by encoding one bounded fragment at a time. / MCP koduje każdą kolejną część dużej odpowiedzi osobno, zgodnie z limitem.
- Journal writes append asynchronously and preserve the state of previous complete lines. / Dziennik dopisuje zdarzenia asynchronicznie i zachowuje wcześniejsze pełne wpisy.
- Watch batches hold events and keeps diagnostic heartbeat writes off stage boundaries. / Watch zapisuje zdarzenia wstrzymania grupowo i ogranicza zapisy diagnostyczne między etapami.
- Integration GC removes a worktree under its own Git timeout. Prompt delivery keeps the pending prompt queued when the admission deadline is close. / GC po integracji usuwa worktree z limitem Git. Dostarczanie odkłada wiadomość, gdy zbliża się koniec czasu operacji.
- Admission locks retain the legacy PID format during upgrades and downgrades. / Blokady startu zachowują format PID podczas aktualizacji i powrotu do starszej wersji.
- Accepted starts run slow validation outside the admission lock, and lock waiters can wait for the full short holder budget. / Przyjęte starty wykonują wolne sprawdzenia poza blokadą, a operacje mogą przeczekać pełny limit krótkiego uchwytu.
- Watch shares task and disk inventories across stages and retains the last complete rows and their original timestamp after a collection failure. / Watch współdzieli odczyty zadań i dysków, a po błędzie zachowuje ostatnie pełne wiersze z ich oryginalną datą.
- A setup retry checks all reused checkouts with one bounded process census. / Ponowienie setupu sprawdza wszystkie używane worktree jednym odczytem procesów z limitem czasu.
- High load raises alerts. Queue admission holds only with `queue.hold_on_load: true` and an explicit `capacity.load_threshold`. / Wysokie obciążenie zgłasza alert. Kolejka wstrzymuje starty po ustawieniu `queue.hold_on_load: true` i jawnego `capacity.load_threshold`.
- Launch retries run outside the watch tick with bounded commands. Legacy interrupted launches wait for a named resume. / Watch ponawia start w tle z limitami czasu, a stare przerwane starty czekają na jawne wznowienie zadania.
- Watch rejects old MCP limit writes. Quit and reopen Claude with ⌘Q after updating. `agentctl config downgrade-check --to 0.26.x` checks manual rollback compatibility and prunes expired overrides. / Watch blokuje zmiany limitów ze starego MCP. Po aktualizacji zamknij Claude przez ⌘Q. Polecenie sprawdza konfigurację przed ręcznym powrotem i usuwa wygasłe limity czasowe.

- Stable clone upgrades verify the installed version, watch progress, queue admission, MCP reads and the board. A failed check restores the previous runtime and configuration by default and posts an owner WALL info.

- `agentctl canary --from <home> --minutes 30` replays a sanitized state inventory in a private fake-provider sandbox.

- Release includes a production-shape gate with a fake-agent watcher under CPU and filesystem contention, an admission deadline, MCP read budgets, and queue/close/GC confirmation checks. Disk and provider limits are visible in the board header.
- A missed nominal watch interval keeps full queue and limit data available from a recent complete snapshot.
- Local GC leaves Git’s uncommitted-file protection in force for explicitly selected worktrees. / Lokalne GC zachowuje ochronę niezatwierdzonych plików Git również dla worktree wskazanych jawnie.
- Watch checks idle delivery queues without taking the shared start lock. / Watch sprawdza puste kolejki wiadomości bez zajmowania wspólnej blokady startu.

- Release gate results seal the candidate SHA and source/fixture contents at every step, and fail if those inputs change.

- **WALL agentctl-102 (W102-VOLUME):** Admission checks each worktree volume and a configurable 5 GiB floor for state, and queue previews name the worktree volumes.

- **WALL agentctl-110 (W110-A–I):** Promote stalled watch stages and restart a wedged watcher, verify missing tmux windows, recognize complete idle reports, explain terminal dependencies and ambiguous verdicts, and retry provider version-check failures. Report outputs accept deferred cells and namespaced extensions. Chat quotas can be cleared, and expired plan percentages are excluded.

- Early task exits keep the CLI exit code, pane tail and log path. Watch retries once in the original worktree. Dead tasks can be resumed under the same ID and waiting dependencies show the cause. / Po wczesnym zakończeniu zadania zostają kod wyjścia, końcówka ekranu i ścieżka logu. Watch ponawia start w tym samym worktree. Martwe zadanie można wznowić pod tym samym ID, a zadania zależne pokazują przyczynę oczekiwania.
- Exact task IDs take precedence across CLI and MCP, including closed tasks and queue entries. `task_spec` also returns queued-only specifications. / Dokładny identyfikator ma pierwszeństwo w CLI i MCP, także dla zamkniętych zadań i wpisów w kolejce. `task_spec` pokazuje też specyfikacje zadań czekających w kolejce.
- Status, events, capacity, limits and the board share task accounting. Expired readings display their age. Named chats see their effective quota and global headroom. / Status, zdarzenia, pojemność, limity i tablica liczą zadania wspólnie. Nieaktualne odczyty pokazują swój wiek. Nazwany czat widzi własną kwotę i wolne miejsca globalne.
- Watch records one hold event for a waiting order. Owner reservations appear in status and capacity and can expire at a chosen time. / Watch zapisuje jedno zdarzenie wstrzymania dla czekającego zlecenia. Rezerwacje właściciela widać w statusie i pojemności, można też ustawić ich czas wygaśnięcia.
- Named chats get scoped events and one count of other chats’ events. GC records show a one-line result. GC accepts space- and comma-separated keep IDs and lists clean dead worktrees with no commits. / Nazwane czaty widzą swoje zdarzenia i jedną liczbę zdarzeń innych czatów. GC zapisuje wynik w jednym wierszu. Listę `--keep` można rozdzielić spacjami lub przecinkami, a podgląd obejmuje czyste worktree martwych zadań bez commitów.

- Limit changes requested by MCP need the owner's approval by default. The board and CLI manage decisions, scheduled profiles and temporary limits, and WALL publishes the resulting ceilings. / Zmiany limitów z MCP domyślnie wymagają zgody właściciela. Tablica i CLI obsługują decyzje, harmonogram profili i limity czasowe, a WALL publikuje wynikowe pułapy.
- Chat quotas can use percentages of each provider's global limit with absolute overrides. / Kwoty czatów mogą używać udziałów procentowych w globalnych limitach, z opcjonalnymi sztywnymi pułapami.

- READY0263-COMPOSER: Codex 0.167+ starts recognise the ready composer when the footer shows a service tier (`GPT-6.2-Sol medium Fast · <dir>`), also with ANSI codes, CRLF or padding in the capture. / Start Codexa 0.167+ rozpoznaje gotowe pole wpisywania, gdy stopka pokazuje poziom usługi, także z kodami ANSI, CRLF i pustymi wierszami w zrzucie.
- READY0263-RECAPTURE: The readiness wait takes one more capture after its deadline and its timeout scales with load1/cores up to 180 s (`providers_config.<p>.ready_timeout_s`, default 60). / Oczekiwanie na gotowość wykonuje jeszcze jeden zrzut po upływie limitu, a limit rośnie z load1/rdzenie do 180 s.
- READY0263-RETRY: A readiness timeout of a queued start waits once more in the same window; only a second timeout sets needs-attention. / Start z kolejki po przekroczeniu limitu gotowości czeka jeszcze raz w tym samym oknie; dopiero drugie przekroczenie ustawia needs-attention.
- READY0263-QUEUED: A follow-up sent to a busy agent stays "queued – unconfirmed" after `delivery_confirm_s` until a hook or transcript confirms it, instead of needs-attention. / Wiadomość wysłana do zajętego agenta pozostaje „w kolejce agenta – niepotwierdzone” do potwierdzenia przez hook lub transkrypt, zamiast needs-attention.
- AUTOGC0266-SCALE: One automatic GC run shares one task inventory, one link/symlink index and one read of the reports, checks candidates lazily, yields to the event loop and stops at `disk.auto_gc.max_run_s` (default 300). / Jeden przebieg automatycznego GC korzysta z jednego spisu zadań, jednego indeksu linków i dowiązań oraz jednego odczytu raportów, sprawdza pozycje leniwie, oddaje pętlę zdarzeń i kończy po `max_run_s` (domyślnie 300).
- AUTOGC0266-IGNORED: Automatic GC keeps worktrees with git-ignored files outside `disk.auto_gc.ignored_ok` (default `node_modules`, `.cache/vite`, `dist`, `coverage`, `.turbo`) and worktrees whose ignored files a report names. / Automatyczne GC zostawia worktree z plikami ignorowanymi spoza `ignored_ok` oraz takie, których ignorowane pliki wskazuje raport.
- AUTOGC0266-QUEUE: Automatic GC keeps what queued, starting and needs-attention tasks need (`review_of`, `after`, `base: "@TASK"`, the task's own worktree and paths in the spec or prompt) and rechecks the queue under the start lock before it takes the path claim. / Automatyczne GC chroni to, czego potrzebują zadania w kolejce, w trakcie startu i wymagające uwagi, i sprawdza kolejkę ponownie pod blokadą startu.
- AUTOGC0266-CLI: Only watch runs automatic GC; a CLI or MCP disk hold leaves a request for watch, and Ctrl-C on watch finishes the current item only. / Automatyczne GC uruchamia tylko watch; start z CLI lub MCP zostawia mu zlecenie, a Ctrl-C kończy tylko bieżącą pozycję.
- AUTOGC0266-RELOAD: A config reload stops a run only when `disk.auto_gc` changed; path claims carry timestamps and the process start time; the journal records run duration and bytes freed (statfs). / Przeładowanie konfiguracji przerywa przebieg tylko po zmianie `disk.auto_gc`; zajęcia ścieżek mają znaczniki czasu; dziennik zapisuje czas przebiegu i odzysk według statfs.
- CLAUDEHOOK0266: Claude Code 2.1.332 rejects prompt-type SessionStart hooks; agentctl's task hooks stay command-type (accepted by 2.1.323 and 2.1.332), a start warns about non-command SessionStart hooks in user/project settings, and the first prompt is confirmed by its transcript (identified by the attempt marker) also when no hook runs, locally and on SSH hosts. / Claude Code 2.1.332 odrzuca hooki SessionStart typu prompt; hooki zadań agentctl pozostają typu command, start ostrzega o obcych hookach SessionStart innego typu, a pierwszy prompt potwierdza transkrypt także bez hooków, lokalnie i na hostach SSH.

- Watch proposes confirmation-bound GC after local integration, routing one WALL message to each affected task-owning chat. / Po lokalnej integracji watch proponuje GC wymagające potwierdzenia i wysyła jedną wiadomość WALL do każdego czatu, którego zadania obejmuje plan.
- `merge_base_check` warns, waits for the author, or creates a local merge candidate against the current `main`/`master`. / `merge_base_check` ostrzega, czeka na aktualizację gałęzi autora lub tworzy lokalny merge do przeglądu względem aktualnej gałęzi `main` albo `master`.
- `review: {mode: readonly-on-author}` shares a stopped author's local worktree with task-scoped Git hooks and a separate evidence directory. / Przegląd tylko do odczytu korzysta z lokalnego worktree zatrzymanego autora, z hookami Git zadania i osobnym katalogiem dowodów.
- `setup.from_task` (`link-from`) can clone matching dependencies from a task worktree and skip `npm ci`. / `setup.from_task` (`link-from`) klonuje zgodne zależności z worktree zadania i pomija `npm ci`.
- FLOW-CLOSE: Close records a task whose tmux window disappeared and accepts the exact ID of an already closed task. / Polecenie close zamyka zadanie po zniknięciu okna tmux i rozpoznaje dokładny identyfikator zamkniętego zadania.

- FIELD0253-BACKGROUND: Codex accepts queued follow-ups at a confirmed empty prompt while background terminals run. / Codex przyjmuje wiadomości z kolejki, gdy ma potwierdzone puste pole tekstowe, także przy działających terminalach w tle.

- FIELD0253-ADMISSION: Watch admits queued tasks during slow status sweeps and recovers the completed snapshot. / Watch uruchamia zadania z kolejki podczas wolnego odczytu stanu i wykorzystuje ukończony snapshot.

- FIELD0253 was prepared for 0.25.3. / Poprawki FIELD0253 przygotowano do wydania 0.25.3.

- ROWSEL0252 was prepared for 0.25.2. / Poprawkę ROWSEL0252 przygotowano do wydania 0.25.2.

- NOTIFY0251 was prepared for 0.25.1. / Poprawkę NOTIFY0251 przygotowano do wydania 0.25.1.
- NOTIFY0251-SOCKET: Isolated tmux gates fit 67-byte task cache paths. / Izolowane bramki tmux działają ze ścieżką cache zadania o długości 67 bajtów.

- QUOTA0250 was prepared for 0.25.0. / Kwoty QUOTA0250 przygotowano do wydania 0.25.0.

- SNAP0247 was prepared for 0.23.3. / Poprawka SNAP0247 została przygotowana do wydania 0.23.3.
- DISK0248 was prepared for 0.24.0. / Zmiany DISK0248 zostały przygotowane do wydania 0.24.0.

## [0.27.11] - not released separately / niewydane osobno

[Release notes](docs/release-notes/0.27.11.en.md) · [Informacje o wydaniu](docs/release-notes/0.27.11.pl.md).

## [0.27.10] - 2026-12-04

New optional provider agy (Google Antigravity CLI) with Gemini 4 Hydrogen, and model matrix UX / Nowy opcjonalny dostawca agy (Google Antigravity CLI) z Gemini 4 Hydrogen oraz czytelniejsza macierz modeli.

- AGY0284: new optional provider `agy` (Google Antigravity CLI, tested 1.5.24). Task windows start `agy --mode=accept-edits --model gemini-4-hydrogen-<effort> --add-dir <report folder>` (the effort is part of the model ID; `--dangerously-skip-permissions`, `--mode=auto`, `-p`, `--settings` and `agy update` are refused) with `AGY_CLI_DISABLE_AUTO_UPDATE=1`; screens (ready, working, trust, shell approval, queued busy prompt, interrupt) come from real captures in `tests/fixtures/agy/`. Matrix column `agy` (enforced like codex): report/simple/smoke/gate `gemini-4-hydrogen/medium`, the other classes high, xhigh only with `effort_pin`; Gemini 4 Neon cells (feature/review medium, hard/escalate high) are off until `providers_config.agy.models.neon: true` and doctor sees Neon in `agy models`. A model the CLI does not list is a preview error, never a fallback. `limits.agy` defaults to 2, local host only; `usage.queue_hold.agy`, `usage.agy_dir`, `providers_config.agy` (peak, peak_policy, ready_timeout_s, enforce_matrix, banned_models, prompt_preamble, models). Doctor checks install, version, sign-in and the listed models; the plan comes from `agy usage --json` (weekly window); tokens from agy `transcript.jsonl`; resume uses `--conversation=<id>` bound from agy's own process log; follow-ups are confirmed by agy's transcript; agy's scrolled long-paste composer (`> ↑ N more lines`) is recognised. / Nowy opcjonalny dostawca `agy` (Google Antigravity CLI, testowane 1.5.24): okna `agy --mode=accept-edits --model gemini-4-hydrogen-<effort>` z blokadą samoaktualizacji, ekrany z prawdziwych przechwyceń, kolumna macierzy `agy` (egzekwowana jak codex, xhigh tylko z `effort_pin`), komórki Gemini 4 Neon wyłączone do `providers_config.agy.models.neon: true` i potwierdzenia przez doctor, model spoza `agy models` to błąd podglądu bez fallbacku; `limits.agy` domyślnie 2, tylko host lokalny; plan z `agy usage --json`, tokeny z `transcript.jsonl`, wznowienie przez `--conversation=<id>`.

- MATRIXUX02710 (WALL agentctl-713/-714): class aliases `architecture`, `migration`, `audit` → `escalate`; the task-name words ARCH, ARCHITECTURE, AUDIT, MIGRATION, MIGRATE, ESCALATE infer `escalate` (before feature), and that inferred explicit class may run its restricted cell; a matrix rewrite of a model that is another class's cell names it in the preview (`gpt-6.2-astra/high is the cell of class escalate: use class: escalate or model_pin: true`); new `agentctl equivalents` and MCP `equivalents` (`{dispatch, translation}`) and capacity `models` show the MODEL-MATRIX v1.9 dispatch cells instead of gpt-6.1-sol. / Aliasy klas `architecture`, `migration`, `audit` → `escalate`; słowa ARCH, AUDIT, MIGRATION… w nazwie zadania dają `escalate`; podgląd przepisania wskazuje klasę, której komórką jest zamówiony model; `agentctl equivalents`, MCP `equivalents` i capacity pokazują komórki v1.9.

- Test REL0272-QUEUE-IO moves the mocked change time a second past the racy window; exactly the window failed about half the runs on macOS (also on v0.27.9). / Test REL0272-QUEUE-IO przesuwa udawany czas zmiany o sekundę poza okno wyścigu; dokładnie o okno padał w połowie przebiegów na macOS (także na v0.27.9).

## [0.27.9] - 2026-12-03

Field fixes from the production WALL (agentctl-662 VS65, -692/-698 NC, -708 HEMS) and the 03.12 incident, plus less WALL noise / Poprawki z produkcyjnego WALL i incydentu z 03.12 oraz mniej szumu na WALL.

- REMOTEENV0279 (agentctl-692): provider homes of the Mac (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `KIMI_CODE_HOME`) are no longer forwarded to remote hosts; the host uses `hosts.<h>.env` or the CLI default, and `doctor` warns about a host env pointing at a Mac path. / Katalogi domowe dostawców z Maca nie są już przekazywane na hosty zdalne; host używa `hosts.<h>.env` lub domyślnej wartości CLI, a `doctor` ostrzega o env hosta ze ścieżką Maca.
- REMOTESTART0279 (agentctl-692): a failed remote start cleans up (before TASK.md) or hands over (after) its remote worktree and closes its kept window, so a retry or a replacement with another agent and the same task id starts; the start-failure screen falls back to the last screen of the readiness wait. / Nieudany start zdalny sprząta (przed TASK.md) lub przekazuje (po) swój worktree na hoście i zamyka zachowane okno, więc ponowienie lub zastąpienie innym agentem z tym samym id działa; ekran nieudanego startu ma zapas w postaci ostatniego ekranu oczekiwania na gotowość.
- REMOTEREPORT0279 (agentctl-698): a host task is told its host report path explicitly (Mac paths, also `~/…`, in the prompt are rewritten); watch also finds the report under `<work_dir>/reports/<TASK>/` or the spec `~/…` path on the host, mirrors it, and the task leaves `working` (freeing a perf reservation). / Zadanie na hoście dostaje jawnie ścieżkę raportu na hoście (ścieżki Maca w prompcie, także `~/…`, są zamieniane); watch znajduje raport także w `<work_dir>/reports/<TASK>/` lub w ścieżce `~/…` speca, kopiuje go, a zadanie opuszcza `working` (zwalniając rezerwację perf).
- PERF0279 (agentctl-698, prod 03.12): status, board and hosts show who holds a perf reservation, since when and in what state; a holder waiting for the owner longer than `perf.holder_wait_max` (default 15m) is said once (notification + WALL note); spec `perf: {exclusive: false}` shares the host; report, close, cancel or a dead window free it. / status, board i hosts pokazują posiadacza rezerwacji perf, od kiedy i w jakim stanie; posiadacz czekający na właściciela dłużej niż `perf.holder_wait_max` jest zgłaszany raz (powiadomienie + notatka WALL); spec `perf: {exclusive: false}` dzieli host; raport, zamknięcie, anulowanie lub martwe okno zwalniają rezerwację.
- REMOTEPEEK0279 (prod 03.12): `peek` and `send` work for tasks on remote hosts: a live per-host lookup replaces a stale or cached listing, the recorded window ID settles a leftover window of the same name, and errors name the host session; a remote readiness failure saves `start-failure-screen.txt`. / `peek` i `send` działają dla zadań na hostach zdalnych: odczyt okien hosta na bieżąco zastępuje nieaktualną listę, zapisane ID okna rozstrzyga pozostałość o tej samej nazwie, a błąd podaje sesję hosta; nieudana gotowość zdalna zapisuje `start-failure-screen.txt`.
- QUEUEHOLD0279 (prod incident 03.12): queue holds are re-evaluated every tick and clear by themselves when the cause is gone (an expired perf wait starts within one tick once the host is free); `queue retry` (CLI and MCP) accepts a held queued task and clears its hold, `queue up` clears it too, and hold messages name a command that works. / Wstrzymania kolejki są sprawdzane w każdym ticku i znikają same, gdy przyczyna ustąpi (przeterminowane oczekiwanie perf startuje w jednym ticku, gdy host jest wolny); `queue retry` (CLI i MCP) przyjmuje wstrzymane zadanie z kolejki i zdejmuje wstrzymanie, `queue up` także, a komunikaty podają działające polecenie.
- WATCHHOST0279 (agentctl-698): after `watch --restart` status collection and host sampling were skipped for > 30 min: remote mirrors were read one task after another inside status collection and a hung host probe kept the sampling guard. Remote mirrors now run together within a budget (captures wait at most 2 s), host sampling is its own bounded watch stage, and remote GC planning runs apart. / Po `watch --restart` etapy statusu i próbkowania hostów były pomijane > 30 min; kopie zdalne są teraz czytane równolegle w budżecie, próbkowanie hostów to osobny etap z limitem, a planowanie zdalnego GC działa osobno.
- WATCHDEAD0279 (prod 03.12): dead-watch alarm per instance. A watch snapshot older than `watch.stale_alarm_s` (default 300 s) puts one top line with the exact restart command (`cd ~ && agentctl watch --tmux --restart`, with `AGENTCTL_HOME=…` for a dev instance) in `status`, `events_since`, the board and `doctor`, and sends one desktop + ntfy notification (`watch-dead`) per incident. / Alarm martwego watcha dla każdej instancji: górna linia z dokładnym poleceniem restartu i jedno powiadomienie na incydent.
- WATCHCWD0279 (prod 03.12): watch, its supervised workers, the auto-restart after exit 75 and the watch/board tmux windows work in AGENTCTL_HOME; every tick pins it again, so queued starts never fail on "current directory no longer exists (removed by gc?)". `doctor` warns when a running watch works in a removed directory. / Watch pracuje w AGENTCTL_HOME; doctor ostrzega o usuniętym katalogu działającego watcha.
- GCINSTANCE0279 (prod 03.12: the dev instance lost `node_modules/yaml`): gc and auto-gc never remove the working directory or install of a running agentctl process or of a configured instance (AGENTCTL_HOME, `~/.agentctl`, `~/.agentctl-dev`, the stable copy, the running package, new `gc.protect` folders such as the dev `devtest` worktree; a symlinked `node_modules` protects its store entry). `gc --preview` lists them as `protected: instance (<path>)`. / GC nigdy nie usuwa katalogów instancji; podgląd pokazuje `protected: instance`.
- WALLNOISE0279: "Watch wznowił pętlę etapów", "Watch wznowiony" and "Automatyczne GC — plan" no longer flood WALL: a note is posted only when the incident or plan is new or changes materially (other stages; other candidates, blockers or stop reason, or the estimate moving by about a quarter) or once a day; otherwise it is a journal event only. / WALL bez szumu: notatka tylko przy nowym lub istotnie zmienionym incydencie/planie.
- PLANWAIT0279 (agentctl-662, VS65): tasks waiting on an exhausted provider plan show the provider, the reason, the reset time and the waiting tasks (limited windows and queued tasks) on top of `status` (CLI, MCP) and the board; after the reset watch continues the limited windows and starts the queue by itself (the line says how to continue when `limited.auto_resume` is off). / Zadania czekające na wyczerpany plan pokazują powód i czas resetu; po resecie startują same.
- VANISHED0279 (agentctl-662; prod 03.12: three windows vanished at 14:13 under Mac load 50–127): a task whose window alone vanished while the tmux session lives (a denied command, `SessionEnd: other`) is `dead` with a one-line hint `wznów: agentctl resume <task>` and the SessionEnd reason; the `tmux-lost` event logs the Mac load at the moment of loss. A server loss stays `needs-attention`. / Zniknięte okno: stan dead, wskazówka resume i obciążenie Maca w zdarzeniu.
- MODELPIN0279 (agentctl-662, VS65): a spec may say why `model_pin: true` keeps a model outside the matrix with `pin_reason: <one line>` (it was refused as an unknown key); the preview shows the reason; `pin_reason` without `model_pin: true` is refused and a banned model is still replaced. / `pin_reason` przy `model_pin: true`; podgląd pokazuje powód, zakazane modele nadal są odrzucane.
- READONLY0279 (docs): `agentctl spec example` and `docs/examples/spec.md` show a read-only task in a detached worktree (`read_only: true`, a repo without `branch:`); `agentctl queue --help` has a matching example. / Przykład zadania tylko do odczytu w odłączonym worktree.
- STATUSFIT0279: MCP `status` read from the watch snapshot no longer lists a task closed, cancelled, hidden or archived after the snapshot as open; the default `status` text and `list_reports` (compact JSON lines) fit 8 KiB and name what they leave out; `detail: true` (and `offset`/`limit` for status) lists everything. / Status nie pokazuje zadań zamkniętych po próbce; domyślny status i list_reports mieszczą się w 8 KiB.

## [0.27.8] - 2026-12-03

No more false Codex speed holds, a context budget for every task, and remote-host fixes / Koniec fałszywych blokad szybkości Codexa, budżet kontekstu każdego zadania i poprawki hostów zdalnych.

- SPEED0278-FOOTER: The Codex speed guard reads the speed only from the real footer row (`<model id> <effort> · <speed>`) and the session log `service_tier`; an echoed prompt preamble, agent text ("speed ultrafast") or a `codex/…` branch no longer sets a false hold that stopped every Codex start on the host. Holds written by 0.27.7 are ignored; the default Codex preamble no longer names speed words. / SPEED0278-FOOTER: Strażnik szybkości Codexa odczytuje szybkość tylko z prawdziwego wiersza stopki (`<model> <effort> · <szybkość>`) i z `service_tier` logu sesji; preambuła promptu na ekranie, tekst agenta ("speed ultrafast") ani gałąź `codex/…` nie zakładają już fałszywej blokady wszystkich startów Codexa na hoście. Blokady zapisane przez 0.27.7 są ignorowane; domyślna preambuła Codexa nie zawiera już słów szybkości.
- CTX0278-AUDIT: `agentctl ctx audit [--repo R | --task T] [--json]` and MCP `ctx_audit` list always-loaded files (CLAUDE.md with `@` imports, parent CLAUDE.md, AGENTS.md) and must-read docs from "read/przeczytaj … before/przed" rules with KB and estimated tokens; warnings above 12 KB always-loaded, 20 KB must-read, 30 KB per doc. / `agentctl ctx audit` i MCP `ctx_audit` pokazują pliki zawsze ładowane i obowiązkowe lektury z KB i szacunkiem tokenów; ostrzeżenia powyżej 12/20/30 KB.
- CTX0278-PREVIEW: The `new`/`queue` preview shows `context budget: always X KB, must-read Y KB` with its warnings and the spec's own prompt size next to what the configuration adds. / Podgląd `new`/`queue` pokazuje `context budget: …` z ostrzeżeniami oraz rozmiar promptu samego speca obok dodatków z konfiguracji.
- METRICS0278: Per-task metrics from session files (turns, mean/max context, cache-read share, tool results > 2k tokens) in `status --detail`, a `stats` CONTEXT column and the `pull`/`get_report` report header. / Metryki zadania z plików sesji (tury, średni/maks. kontekst, udział cache, wyniki narzędzi > 2k tokenów) w `status --detail`, kolumnie CONTEXT `stats` i nagłówku raportu `pull`/`get_report`.
- CTX0278-PREAMBLE: `cohorts.<name>.preamble` / `.report_template` and `wall.chats.<chat>.preamble` add standing text to every task prompt of the cohort or chat. / `cohorts.<name>.preamble` / `.report_template` i `wall.chats.<chat>.preamble` dodają stały tekst do każdego promptu zadania kohorty lub czatu.
- SEND0278-CTX: `send` warns when a message above 1 KB goes into a session with more than 150k tokens of context (still delivered; short corrections pass). / `send` ostrzega przy wiadomości powyżej 1 KB do sesji z kontekstem ponad 150k tokenów (nadal dostarczana; krótkie poprawki bez ostrzeżenia).
- DIALOG0278-BENIGN: Watch answers known benign CLI dialogs (Claude "Teach auto mode about your environment?" → 3. Don't show again) and logs them instead of leaving the task in needs-input. / Watch odpowiada na znane nieszkodliwe dialogi CLI (Claude "Teach auto mode…" → 3. Don't show again) i loguje to, zamiast zostawiać zadanie w needs-input.
- REMOTE0278-LOST / REMOTE0278-RESUME / HOSTCLI0278-VERSION / WORKTREE0278-ERROR: Remote hosts: a vanished remote window is `dead`, not `needs-input` for days; remote `resume` checks worktrees with one SSH call per host (fits the MCP budget); the CLI version probe no longer reports `==auth== claude` for `2.1.332 (Claude Code)`; a failed remote `git worktree add` shows Git's real error line. / Hosty zdalne: zniknięte okno zdalne ma stan `dead`, a nie `needs-input` przez dni; zdalne `resume` sprawdza worktree jednym wywołaniem SSH na host (mieści się w budżecie MCP); sonda wersji CLI nie zwraca już `==auth== claude`; nieudane zdalne `git worktree add` pokazuje prawdziwy błąd Gita.
- DOCTOR0278-COLLAPSE: `doctor` folds the per-task "no report" warnings into one count line; `doctor --verbose` lists them. / `doctor` zwija ostrzeżenia "no report" per zadanie w jeden wiersz z liczbą; `doctor --verbose` je wypisuje.
- UPDATE0278-REF / UPDATE0278-LINKS: `agentctl-update` fails early with "ref … not found on origin – push it first" when the ref is missing after fetch; a failing optional project-link check (`doctor --required-only`) warns instead of rolling the update back. / `agentctl-update` kończy się od razu komunikatem "ref … not found on origin – push it first", gdy po fetch brakuje refa; nieudany opcjonalny test linków projektu (`doctor --required-only`) ostrzega zamiast wycofywać aktualizację.

## [0.27.7] - 2026-12-01

Standard speed for Codex, MODEL-MATRIX v1.9 and the end of the watch restart spam / Szybkość Standard dla Codexa, MODEL-MATRIX v1.9 i koniec spamu restartów watch.

- MATRIX0277-V19, EFFORT0277-PIN (owner decision 29.11 07:46, OpenAI recommendations, MODEL-MATRIX v1.9): Codex report `gpt-6-luna/low`, simple/smoke `gpt-6-luna/medium`, gate `gpt-6.2-sol/low`, visual-compare `gpt-6.1-terra/medium`, feature/bugfix/merge/creative/review `gpt-6.2-sol/medium`, hard/sim/visual/design `gpt-6.2-sol/high`, escalate `gpt-6.2-astra/high`; the gpt-6.2 ban is revoked (`banned_models` defaults to `[]`); effort `low` is accepted; a Codex effort `xhigh`/`max`/`ultra` runs as `high` unless the spec has `effort_pin: true` and `effort_pin_reason` (the preview shows the rewrite). / MATRIX0277-V19, EFFORT0277-PIN (decyzja właściciela 29.11 07:46, rekomendacje OpenAI, MODEL-MATRIX v1.9): Codex report `gpt-6-luna/low`, simple/smoke `gpt-6-luna/medium`, gate `gpt-6.2-sol/low`, visual-compare `gpt-6.1-terra/medium`, feature/bugfix/merge/creative/review `gpt-6.2-sol/medium`, hard/sim/visual/design `gpt-6.2-sol/high`, escalate `gpt-6.2-astra/high`; zakaz gpt-6.2 cofnięty (`banned_models` domyślnie `[]`); effort `low` jest dozwolony; effort Codexa `xhigh`/`max`/`ultra` działa jako `high`, chyba że spec ma `effort_pin: true` i `effort_pin_reason` (podgląd pokazuje zmianę).
- SPEED0277-GUARD (owner decision 29.11 07:46: speed must be Standard): every Codex launch and resume appends `-c service_tier="default" -c features.fast_mode=false -c features.ultrafast_mode=false` after the user flags; the speed of live Codex tasks is read from the footer and the session log, a Fast/Ultrafast reading makes the task needs-attention (`speed fast, expected standard`) and holds Codex starts on that host until a Standard reading; `status` shows `[speed]`, TASK.md/history keep `speed`, `stats` has a SPEED column; new config `providers_config.<p>.allowed_speeds` (codex default `[standard]`) and `agentctl speed [--clear <host>]`. / SPEED0277-GUARD (decyzja właściciela 29.11 07:46: szybkość tylko Standard): każdy start i wznowienie Codexa dopisuje po flagach użytkownika `-c service_tier="default" -c features.fast_mode=false -c features.ultrafast_mode=false`; szybkość działających zadań Codexa jest czytana ze stopki i logu sesji, odczyt Fast/Ultrafast daje needs-attention (`speed fast, expected standard`) i wstrzymuje starty Codexa na tym hoście do odczytu Standard; `status` pokazuje `[speed]`, TASK.md/historia zapisują `speed`, `stats` ma kolumnę SPEED; nowa opcja `providers_config.<p>.allowed_speeds` (codex domyślnie `[standard]`) i `agentctl speed [--clear <host>]`.
- PREAMBLE0277-CODEX (owner decision 29.11 07:46): every Codex task prompt (new, queue, auto-review, resume with the original prompt) starts with "Speed must be Standard. If Fast or Ultrafast is active, stop and report `Werdykt: BLOCKED – speed <mode>`." above the `Model:` header; new config `providers_config.<p>.prompt_preamble` (codex default set, `""` off). / PREAMBLE0277-CODEX (decyzja właściciela 29.11 07:46): każdy prompt zadania Codexa (new, queue, auto-review, resume z oryginalnym promptem) zaczyna się od "Speed must be Standard. If Fast or Ultrafast is active, stop and report `Werdykt: BLOCKED – speed <mode>`." nad nagłówkiem `Model:`; nowa opcja `providers_config.<p>.prompt_preamble` (domyślna dla codex, `""` wyłącza).
- WATCHSTALL0278 (prod 0.27.6, 29.11–01.12): a consultation that failed on every tick (for example a `post_to` channel that is gone) kept stage `consultations` from completing, so watch restarted its stage loop every ~10 min and posted the WALL info "Watch wznowił pętlę etapów" at every restart. A consultation waiting for a repair now finishes the stage and is recorded once (`CONSULT held: …`); the restart notice goes out once per stall incident (state in `watch-stall-incident.json`), not at every restart. / WATCHSTALL0278 (prod 0.27.6, 29.11–01.12): konsultacja, która zawodziła w każdym cyklu (np. nieistniejący kanał `post_to`), nie pozwalała zakończyć etapu `consultations`, więc watch co ~10 min wznawiał pętlę etapów i przy każdym restarcie publikował na WALL „Watch wznowił pętlę etapów”. Konsultacja czekająca na naprawę kończy teraz etap i jest zapisywana raz (`CONSULT held: …`); informacja o restarcie idzie raz na incydent (stan w `watch-stall-incident.json`), a nie przy każdym restarcie.
- LOCALE0278-WORKTREE: `git worktree add` writes its `initializing` lock in the user's language (Polish: `inicjowanie`), so under a Polish locale agentctl did not recognise the lock of an interrupted checkout, never set the registration aside, and the retried start failed with "missing but locked worktree". Git now runs with English messages (`LANGUAGE=en`, the character set unchanged) and recovery also accepts the Polish lock. / LOCALE0278-WORKTREE: `git worktree add` zapisuje blokadę `initializing` w języku użytkownika (po polsku `inicjowanie`), więc przy polskim locale agentctl nie rozpoznawał blokady przerwanego checkoutu, nie odkładał rejestracji i ponowiony start kończył się błędem „missing but locked worktree”. Git działa teraz z komunikatami po angielsku (`LANGUAGE=en`, kodowanie bez zmian), a odzyskiwanie akceptuje też polską blokadę.
- EFFICIENCY0278: `AGENTS.md` gets an "Execution efficiency" section (smallest scope first, filtered logs, targeted tests, no unrequested subagents, stop after two failed attempts, stop at acceptance, concise summaries), with an EN/PL template for dispatched repositories (`docs/en|pl/agents-md-efficiency.md`); the `new`/`queue` preview warns when a task prompt is above 3 KB. / EFFICIENCY0278: `AGENTS.md` dostaje sekcję „Execution efficiency” (najmniejszy zakres, filtrowane logi, celowane testy, bez niezamówionych subagentów, stop po dwóch nieudanych próbach, stop po akceptacji, zwięzłe podsumowania) z szablonem EN/PL dla repozytoriów zleceń (`docs/en|pl/agents-md-efficiency.md`); podgląd `new`/`queue` ostrzega, gdy prompt zadania ma ponad 3 KB.

## [0.27.6] - 2026-11-28

The gpt-6.2 line is banned, MODEL-MATRIX v1.8 and a blocking gate wait for agents / Zakaz linii gpt-6.2, MODEL-MATRIX v1.8 i blokujące czekanie na bramkę dla agentów.

- BAN0276-MODELS (owner decision 28.11 20:37: the gpt-6.2 line is banned until revoked): `providers_config.<provider>.banned_models` (model-ID globs; Codex default `["gpt-6.2-*"]`). A banned model from a spec, a default, `resume` or a `move` translation runs the matrix cell of its class instead, even with `model_pin: true`; the preview shows `rewritten: X → Y (banned)`, TASK.md and the history keep `requested` plus `banned_rewritten`, `stats --json` counts them, and every launch refuses a banned model. / BAN0276-MODELS (decyzja właściciela 28.11 20:37: linia gpt-6.2 zakazana do odwołania): `providers_config.<dostawca>.banned_models` (wzorce identyfikatorów; domyślnie dla Codex `["gpt-6.2-*"]`). Zakazany model ze specyfikacji, wartości domyślnej, `resume` lub translacji `move` jest zastępowany komórką macierzy dla klasy, także przy `model_pin: true`; podgląd pokazuje `rewritten: X → Y (banned)`, TASK.md i historia zachowują `requested` oraz `banned_rewritten`, `stats --json` je liczy, a każde uruchomienie odrzuca zakazany model.
- MATRIX0276-V18 (owner decision 28.11 20:37, MODEL-MATRIX v1.8): the Codex column of the dispatch matrix no longer uses the gpt-6.2 line: hard/sim `gpt-6.1-sol/high`, merge `gpt-6.1-sol/medium`, escalate `gpt-6-astra/high`, every other class `gpt-6.1-sol/medium`. / MATRIX0276-V18 (decyzja właściciela 28.11 20:37, MODEL-MATRIX v1.8): kolumna Codex macierzy nie używa już linii gpt-6.2: hard/sim `gpt-6.1-sol/high`, merge `gpt-6.1-sol/medium`, escalate `gpt-6-astra/high`, pozostałe klasy `gpt-6.1-sol/medium`.
- POLL0276-WARN (owner decision 28.11): the preview warns when a prompt polls gates/tests more often than every 5 minutes (`sleep 15` loops, "poll every N s" with N < 300) and suggests one blocking wait of at most 10 minutes per call; new `agentctl gate wait [--timeout 600]` blocks until the gate running in `$AGENTCTL_LIVE_CACHE` ends (or the timeout passes) and prints its result, the log tail and the exit code (0/1/124/2). `npm run gate` keeps a `gate-running.json` marker in its work dir for it. / POLL0276-WARN (decyzja właściciela 28.11): podgląd ostrzega, gdy prompt odpytuje bramki/testy częściej niż co 5 minut (pętle `sleep 15`, "poll every N s" z N < 300), i podpowiada jedno blokujące czekanie do 10 minut na wywołanie; nowe `agentctl gate wait [--timeout 600]` blokuje, aż bramka działająca w `$AGENTCTL_LIVE_CACHE` się skończy (albo minie limit), i wypisuje wynik, koniec logu i kod wyjścia (0/1/124/2). `npm run gate` trzyma dla niego znacznik `gate-running.json` w katalogu roboczym.

## [0.27.5] - 2026-11-28

Native session signals for the screen driver, a fast `usage` read and MODEL-MATRIX v1.7 enforcement / Natywne sygnały sesji dla trybu ekranowego, szybki odczyt `usage` i egzekwowanie MODEL-MATRIX v1.7

- NATIVE0275-CAPTURE (ACTL-0275 A): status and watch settle working and idle Claude/Codex windows from the agents' own files (Claude session registry `~/.claude/sessions` + the transcript pinned by SessionStart/UserPromptSubmit, Codex rollout `~/.codex/sessions`) and reuse their last screen instead of `tmux capture-pane` on every poll; the screen stays the fallback (files disagree or change, hook events, dialogs, limits, launch, 60 s age). 90 synthetic sessions: 90 → 0 captures per steady poll (~0.4 s → ~35 ms on WSL). `watch.native_state: false` restores the old reading; the watch snapshot records `pollMs`. / NATIVE0275-CAPTURE (ACTL-0275 A): status i watch ustalają stan pracujących i bezczynnych okien Claude/Codex z plików agentów (rejestr sesji Claude + transkrypt przypięty przez SessionStart/UserPromptSubmit, rollout Codexa) i używają ostatniego ekranu zamiast `tmux capture-pane` przy każdym odczycie; ekran pozostaje rezerwą. 90 sesji syntetycznych: 90 → 0 zrzutów na odczyt (~0,4 s → ~35 ms na WSL). `watch.native_state: false` przywraca stary odczyt; snapshot watch zapisuje `pollMs`.
- STATUS0275-FSYNC: status no longer rewrites and fsyncs an unchanged idle-observation file for every live window on every collection (≈9 s per poll for 90 windows on WSL). / STATUS0275-FSYNC: odczyt stanu nie zapisuje już i nie synchronizuje niezmienionego pliku obserwacji bezczynności każdego okna przy każdym odczycie (≈9 s na odczyt dla 90 okien na WSL).
- Claude tasks get the `PermissionRequest` hook (structured `needs-input` with tool and input, no screen read) and `SessionEnd` (the reason shows for a gone window); the per-task settings file is validated before the launch. Codex hooks (SessionStart, UserPromptSubmit, PermissionRequest, Stop) can be wired with `providers_config.codex.hooks: true`: one byte-identical command (`agentctl event --from-env --agent codex`, task in `AGENTCTL_TASK`) that Codex runs once you trust it; `doctor` reports its `trustStatus` (read-only `hooks/list`); agentctl never bypasses hook trust; `notify` stays. / Zadania Claude dostają hook `PermissionRequest` (ustrukturyzowane `needs-input` bez czytania ekranu) i `SessionEnd` (powód przy zamkniętym oknie); plik ustawień jest sprawdzany przed startem. Hooki Codexa można włączyć `providers_config.codex.hooks: true`: jedno stałe polecenie, które Codex uruchamia po zaufaniu; `doctor` pokazuje `trustStatus`; agentctl nigdy nie obchodzi zaufania; `notify` zostaje.
- USAGE0275-FAST (ACTL-0275 B): the watch keeps a usage snapshot (plan readings and 35 days of tokens per task, refreshed at most every 2 min by an aggregation that yields to the other stages); MCP and CLI `usage` answer from it with its age, without a status collection or a session-log read (`--fresh` reads now). When the MCP budget runs out, `usage` returns the last snapshot instead of the queue fallback. / USAGE0275-FAST (ACTL-0275 B): watch prowadzi migawkę zużycia (odczyty planów i tokeny zadań z 35 dni, odświeżane najwyżej co 2 min); MCP i CLI `usage` odpowiadają z niej z podaniem wieku, bez odczytu stanu i logów sesji (`--fresh` czyta od razu). Po wyczerpaniu budżetu MCP `usage` zwraca ostatnią migawkę zamiast kolejki.
- MATRIX0275-ENFORCE (owner decision 28.11, MODEL-MATRIX v1.7): `class:` resolves through the dispatch matrix (Codex: `gpt-6.1-sol/medium`; hard/sim `gpt-6.2-sol/high`; merge `gpt-6.2-sol/medium`; escalate `gpt-6-astra/high`; Claude/Kimi/GLM keep the class table) with optional `model_matrix:` cells on top. With `providers_config.<p>.enforce_matrix` (default true for codex only) a spec outside the cell of its class is rewritten to it unless `model_pin: true`; a spec without `class:` gets one from its task name (-REVIEW → review, -FIX-n → bugfix, MERGE-TRAIN/INTEGRATION → merge, PERF → gate, … else feature). The preview shows the inferred class and `rewritten: X → Y (matrix)`; TASK.md, `log` and `stats` keep the original and the effective order. / MATRIX0275-ENFORCE (decyzja właściciela z 28.11, MODEL-MATRIX v1.7): `class:` wybiera model z macierzy (Codex: `gpt-6.1-sol/medium`; hard/sim `gpt-6.2-sol/high`; merge `gpt-6.2-sol/medium`; escalate `gpt-6-astra/high`; Claude/Kimi/GLM bez zmian), którą można nadpisać w `model_matrix:`. Przy `providers_config.<p>.enforce_matrix` (domyślnie tylko codex) spec spoza komórki swojej klasy dostaje model z macierzy, chyba że ma `model_pin: true`; spec bez `class:` dostaje klasę z nazwy zadania (albo feature). Podgląd pokazuje klasę i `rewritten: X → Y (matrix)`; TASK.md, `log` i `stats` zachowują zlecenie pierwotne i faktyczne.

## [0.27.4] - 2026-11-28

Field fixes for automatic GC, board, watch journal and events, merged with 0.27.3 and the 0.26.5 read/close fast path / Poprawki z pracy z automatycznym GC, tablicą, dziennikiem watch i zdarzeniami, połączone z 0.27.3 i szybką ścieżką odczytu i zamykania z 0.26.5. [Release notes (EN)](docs/release-notes/0.27.4.en.md) · [Informacje o wydaniu (PL)](docs/release-notes/0.27.4.pl.md).

- READFAST0269-PREVIEW: Exact-ID MCP close/cancel previews read only target state and explicit move links, bound window observation to 250 ms, return the token first and defer heavy validation to watch. / Podgląd close/cancel dla pełnych ID czyta stan wskazanych zadań i ich powiązania move, ogranicza sprawdzanie okien do 250 ms, zwraca token na początku i zostawia ciężką walidację watch.
- READFAST0269-CLI: Keep CLI pull marking synchronous; only MCP may defer acknowledgement to watch. / CLI zapisuje odbiór raportu przed powrotem; tylko MCP może odroczyć potwierdzenie do watch.
- READFAST0269-HARNESS: Keep long task-owned tmux sockets within the limit using a shorter internal directory and an in-sandbox cleanup alias. / Długie ścieżki socketów tmux mieszczą się w limicie dzięki krótszemu katalogowi i aliasowi sprzątania wewnątrz sandboxa.
- A prompt delivery failure gets one journal entry after watch restarts. Cohort completion notices include the latest task move even while the filesystem notification is pending. / Błąd dostarczenia promptu trafia do dziennika raz po restarcie watch. Powiadomienie o ukończeniu kohorty uwzględnia przeniesienie zadania także przed dotarciem zdarzenia z systemu plików.
- A paused automatic GC plan survives a temporarily unavailable free-space reading. / Wstrzymany plan automatycznego GC pozostaje dostępny, gdy odczyt wolnego miejsca chwilowo nie działa.
- Board, limits and doctor show when the config was rejected and which version remains loaded. MCP tool responses flag an older server than watch. / Tablica, limity i doctor pokazują czas odrzucenia konfiguracji i wersję używaną dalej. Odpowiedzi MCP sygnalizują serwer starszy od watch.
- Events list the unpulled report names within the response budget. Watch refreshes sizes in bounded batches and replays observed transitions after a skipped journal stage or restart. / Zdarzenia podają nazwy nieodebranych raportów w granicach limitu odpowiedzi. Watch odświeża pomiary partiami i odtwarza wykryte zmiany po pominięciu etapu dziennika lub restarcie.
- Automatic GC resumes dry-run inventory after a deadline, repeats unchanged WALL plans after `report_every` (12h by default), and shows cached sizes for skipped categories and pinned tasks. / Automatyczne GC wznawia plan po limicie czasu, powtarza niezmienione plany po `report_every` (domyślnie 12h) oraz pokazuje pomiary pominiętych kategorii i przypiętych zadań.
- Board Down reaches the pulled-report groups, End or G jumps to the final selectable row, and D opens the GC preview. / Na tablicy strzałka w dół dochodzi do grup odebranych raportów, End lub G skacze do ostatniego wiersza, a D otwiera podgląd GC.
- Events count ready reports from task files and status together and name every unpulled report within the response budget (the 0.26.5 cap of ten names no longer applies). / Zdarzenia liczą gotowe raporty z plików zadań i ze stanu razem i podają nazwy wszystkich nieodebranych raportów w granicach limitu odpowiedzi (limit dziesięciu nazw z 0.26.5 już nie obowiązuje).
- Includes 0.27.3, 0.26.5 and the 0.26.3/0.26.4 fixes. / Zawiera 0.27.3, 0.26.5 oraz poprawki 0.26.3/0.26.4.

- Live release checks follow the 0.27.4 config-rejection wording and replay deferred report acknowledgements through watch before asserting them. / Testy live wydania sprawdzają nowy komunikat o odrzuconej konfiguracji i przed asercją odtwarzają przez watch odroczone potwierdzenia raportów.

- Report reads measure the 100 ms local WALL publication window on the MCP request clock; tests freeze that clock instead of depending on fsync latency (WSL) or suite load. / Odczyt raportu mierzy 100 ms okno lokalnej publikacji WALL zegarem żądania MCP; testy zamrażają ten zegar zamiast zależeć od opóźnienia fsync (WSL) lub obciążenia.

- REL0274-EVENTS-IO: Events count ready reports from the already indexed task headers instead of reopening every TASK.md. / Zdarzenia liczą gotowe raporty z już zindeksowanych nagłówków zadań zamiast ponownie otwierać każdy TASK.md.

## [0.27.3] - 2026-11-28

Mac dispatcher with PC workers / Dyspozytor na Macu z hostami PC. [Release notes (EN)](docs/release-notes/0.27.3.en.md) · [Informacje o wydaniu (PL)](docs/release-notes/0.27.3.pl.md).

- Remote host placement: `host: auto` and `placement` chat/cohort rules choose a worker over SSH by fresh health, per-host limits, quotas, disk, load and related worktrees, with failover after `placement.failover_after`. `placement.default` stays `local` unless configured. / Wybór hosta: `host: auto` i reguły `placement` dla czatów i kohort wybierają host po SSH według świeżej próbki stanu, limitów hosta, kwot, dysku, obciążenia i powiązanych worktree, z przełączeniem po `placement.failover_after`. `placement.default` pozostaje `local`, dopóki go nie zmienisz.
- Branch fetch-back: watch fetches a worker's task branch into the Mac clone when it reports and at close; a checked-out or divergent branch keeps its local ref and the worker head stays at `refs/remotes/<host>/<branch>`. / Powrót gałęzi: watch pobiera gałąź zadania z hosta do klonu na Macu po raporcie i przy zamknięciu; gałąź wyciągnięta lub rozbieżna zachowuje lokalną referencję, a głowica hosta zostaje w `refs/remotes/<host>/<branch>`.
- PC availability: `hosts.<name>.availability` (time windows that may cross midnight, busy processes, GPU load, `yield: stop-new` or `pause-all`), `agentctl hosts pause <host> --until …` / `hosts resume` (MCP `hosts_pause`/`hosts_resume`) and the board `H` key reserve a worker for its owner; placement and status show the reason. / Dostępność PC: `hosts.<nazwa>.availability` (okna czasowe, także przez północ, zajęte procesy, obciążenie GPU, `yield: stop-new` lub `pause-all`), `agentctl hosts pause <host> --until …` / `hosts resume` (MCP `hosts_pause`/`hosts_resume`) oraz klawisz `H` na tablicy rezerwują host dla właściciela; wybór hosta i status pokazują powód.
- Perf on a host: `class: perf` reserves a worker exclusively at its scheduled time, transfers a bounded build there and measurement results back. / Perf na hoście: `class: perf` rezerwuje host na wyłączność o zaplanowanej porze, przesyła na niego build z limitem rozmiaru i odsyła wyniki pomiarów.
- REL0273-LEGACY-LOCAL: A config whose `hosts.local` entry has `ssh` (an ordinary SSH host named `local` from older releases) loads again, and an explicit `host: local` still reaches that host; `placement.default` and specs without `host` mean the dispatcher. / Konfiguracja, w której `hosts.local` ma `ssh` (zwykły host SSH o nazwie `local` ze starszych wydań), znów się wczytuje, a jawne `host: local` nadal trafia na ten host; `placement.default` i specyfikacje bez `host` oznaczają dyspozytora.

## [0.27.2] - 2026-11-25

- Production-shape release checks, shadow replay, and stable-update rollback. [Release notes](docs/release-notes/0.27.2.en.md) · [Informacje o wydaniu](docs/release-notes/0.27.2.pl.md).

- Watch treats a vanished agentctl tmux session as empty on tmux 3.4 ("can't find window", "no current target") instead of failing status collection every tick; also for remote host GC. / Watch traktuje zniknięcie sesji tmux agentctl w tmux 3.4 ("can't find window", "no current target") jako pustą listę zamiast błędu odczytu stanu w każdym przebiegu; dotyczy też GC hostów zdalnych.

- Watch again flags a configured report candidate (a `report:` pattern match) for open tasks such as needs-input, without a discovery walk for every row. / Watch ponownie oznacza kandydata raportu ze wzorca `report:` dla otwartych zadań, np. needs-input, bez przeszukiwania katalogów dla każdego wiersza.

- MCP status serves a complete watch snapshot up to 60 s old (like limits and queue_list), with its age, instead of the slow fallback when a loaded watch cycle exceeds two intervals. / MCP status zwraca pełny snapshot watch do 60 s (jak limits i queue_list) wraz z jego wiekiem zamiast wolnego odczytu zastępczego, gdy obciążony cykl watch przekracza dwa interwały.

- MCP limits and queue_list stay on the fresh watch snapshot when a provider hold or reservation changes after the tick; the parts that depend on them are derived again from the snapshot. / MCP limits i queue_list korzystają ze świeżego snapshotu watch także po zmianie blokady dostawcy lub rezerwacji po przebiegu; zależne od nich części są wyliczane ponownie ze snapshotu.

- An unreachable remote host's state file is written only when its state changes, not on every window inventory. / Plik stanu nieosiągalnego hosta zdalnego jest zapisywany tylko przy zmianie stanu, a nie przy każdym odczycie okien.

- Watch state writes and log appends fsync off the event loop, so a long admission round no longer stalls status and delivery under I/O pressure. / Zapisy stanu i dziennika watch wykonują fsync poza pętlą zdarzeń, więc długie przyjmowanie kolejki nie wstrzymuje już statusu i dostarczania przy obciążonym dysku.

- The release gate reads `npm pack --json` from npm 12, which keys the result by package name. / Bramka wydania odczytuje `npm pack --json` z npm 12, który zwraca obiekt według nazwy pakietu.

- `npm run gate` full/release run on Linux: Node 22.14.0 is provisioned for the host platform (verified against SHASUMS256) and Node 26 is the gate's own Node outside macOS, where Homebrew is not required. / `npm run gate` full/release działa na Linuksie: Node 22.14.0 jest pobierany dla platformy hosta (z weryfikacją SHASUMS256), a poza macOS Node 26 to Node uruchamiający bramkę, bez Homebrew.

- `npm run gate` falls back to the newest reachable release tag, with a warning, when the default base tag `agentctl-0181-rc1` is missing in the clone. / `npm run gate` przy braku domyślnego tagu bazowego `agentctl-0181-rc1` używa najnowszego osiągalnego tagu wydania i wypisuje ostrzeżenie.

- Live test harness runs on Linux hosts whose /usr/bin holds a real claude or codex: the sandbox PATH uses a masked copy of the system directories instead of refusing. / Środowisko testów live działa na Linuksie z prawdziwym claude lub codex w /usr/bin: PATH piaskownicy używa kopii katalogów systemowych bez agentów zamiast odmowy.

- Cached file reads no longer trust a file changed within the last 100 ms. On Linux a same-size rewrite in one clock tick could reuse the inode, so a queue entry kept its old status. / Odczyty z pamięci podręcznej nie ufają plikom zmienionym w ostatnich 100 ms. Na Linuksie zapis tej samej długości w jednym takcie zegara mógł dostać ten sam i-węzeł, przez co wpis kolejki zachowywał stary status.

- Watch preserves the last complete snapshot when its task inventory cannot be read. / Watch zachowuje ostatni pełny snapshot, gdy odczyt katalogu zadań kończy się błędem.

- Watch checks unchanged queue entries by file version and continues reading task headers while one file is delayed. Writing watch progress no longer rechecks every active task. / Watch sprawdza niezmienione wpisy kolejki po wersji pliku i czyta kolejne nagłówki podczas opóźnionego odczytu. Zapis postępu nie powoduje ponownego sprawdzania aktywnych zadań.

- Watch publishes complete rows before launching maintenance and shares its task inventory with usage sampling. The first tick still includes loading the initial inventory. / Watch publikuje pełne wiersze przed pracami pomocniczymi i używa wspólnego indeksu do odczytu zużycia. Pierwszy przebieg obejmuje początkowy odczyt indeksu.

- Confirmed GC revalidates task headers asynchronously and keeps cohort summaries in the event stream. Trash purge carries measured results by volume. / Potwierdzone GC sprawdza nagłówki asynchronicznie i zachowuje podsumowania kohort w zdarzeniach. Opróżnianie kosza zwraca pomiary według woluminu.

- Watch refreshes its index after a confirmed cancellation. Cached doctor and GC previews reuse asynchronous task inventories. / Watch odświeża indeks po potwierdzonym anulowaniu. Podglądy GC i skrócony doctor współdzielą asynchroniczny odczyt zadań.

- Watch reuses indexed headers for launch and status, checks plan readings separately from token accounting, and runs admission independently of status. Legacy launches wait for a named resume without a duplicate window-loss alert. / Watch współdzieli indeks nagłówków, oddziela odczyt limitów od zliczania tokenów i uruchamia kolejkę niezależnie od odczytu stanu. Przerwane starty starszej wersji czekają na jawne wznowienie bez powielonego alertu o oknie.

- MCP continues large responses by encoding one bounded fragment at a time. / MCP koduje każdą kolejną część dużej odpowiedzi osobno, zgodnie z limitem.

- Journal writes append asynchronously and preserve the state of previous complete lines. / Dziennik dopisuje zdarzenia asynchronicznie i zachowuje wcześniejsze pełne wpisy.

- Watch batches hold events and keeps diagnostic heartbeat writes off stage boundaries. / Watch zapisuje zdarzenia wstrzymania grupowo i ogranicza zapisy diagnostyczne między etapami.

- Integration GC removes a worktree under its own Git timeout. Prompt delivery keeps the pending prompt queued when the admission deadline is close. / GC po integracji usuwa worktree z limitem Git. Dostarczanie odkłada wiadomość, gdy zbliża się koniec czasu operacji.

- Admission locks retain the legacy PID format during upgrades and downgrades. / Blokady startu zachowują format PID podczas aktualizacji i powrotu do starszej wersji.

- Accepted starts run slow validation outside the admission lock, and lock waiters can wait for the full short holder budget. / Przyjęte starty wykonują wolne sprawdzenia poza blokadą, a operacje mogą przeczekać pełny limit krótkiego uchwytu.

- Watch shares task and disk inventories across stages and retains the last complete rows and their original timestamp after a collection failure. / Watch współdzieli odczyty zadań i dysków, a po błędzie zachowuje ostatnie pełne wiersze z ich oryginalną datą.

- A setup retry checks all reused checkouts with one bounded process census. / Ponowienie setupu sprawdza wszystkie używane worktree jednym odczytem procesów z limitem czasu.

- High load raises alerts. Queue admission holds only with `queue.hold_on_load: true` and an explicit `capacity.load_threshold`. / Wysokie obciążenie zgłasza alert. Kolejka wstrzymuje starty po ustawieniu `queue.hold_on_load: true` i jawnego `capacity.load_threshold`.

- Launch retries run outside the watch tick with bounded commands. Legacy interrupted launches wait for a named resume. / Watch ponawia start w tle z limitami czasu, a stare przerwane starty czekają na jawne wznowienie zadania.

- Watch rejects old MCP limit writes. Quit and reopen Claude with ⌘Q after updating. `agentctl config downgrade-check --to 0.26.x` checks manual rollback compatibility and prunes expired overrides. / Watch blokuje zmiany limitów ze starego MCP. Po aktualizacji zamknij Claude przez ⌘Q. Polecenie sprawdza konfigurację przed ręcznym powrotem i usuwa wygasłe limity czasowe.

- Stable clone upgrades verify the installed version, watch progress, queue admission, MCP reads and the board. A failed check restores the previous runtime and configuration by default and posts an owner WALL info.

- `agentctl canary --from <home> --minutes 30` replays a sanitized state inventory in a private fake-provider sandbox.

- Release includes a production-shape gate with a fake-agent watcher under CPU and filesystem contention, an admission deadline, MCP read budgets, and queue/close/GC confirmation checks. Disk and provider limits are visible in the board header.

- A missed nominal watch interval keeps full queue and limit data available from a recent complete snapshot.

- Local GC leaves Git’s uncommitted-file protection in force for explicitly selected worktrees. / Lokalne GC zachowuje ochronę niezatwierdzonych plików Git również dla worktree wskazanych jawnie.

- Watch checks idle delivery queues without taking the shared start lock. / Watch sprawdza puste kolejki wiadomości bez zajmowania wspólnej blokady startu.

- Release gate results seal the candidate SHA and source/fixture contents at every step, and fail if those inputs change.

- **WALL agentctl-102 (W102-VOLUME):** Admission checks each worktree volume and a configurable 5 GiB floor for state, and queue previews name the worktree volumes.

- **WALL agentctl-110 (W110-A–I):** Promote stalled watch stages and restart a wedged watcher, verify missing tmux windows, recognize complete idle reports, explain terminal dependencies and ambiguous verdicts, and retry provider version-check failures. Report outputs accept deferred cells and namespaced extensions. Chat quotas can be cleared, and expired plan percentages are excluded.

## [0.27.1] - 2026-11-24

Field fixes for launch recovery and operator reads / Poprawki wznowień i widoków operacyjnych. [Release notes (EN)](docs/release-notes/0.27.1.en.md) · [Informacje o wydaniu (PL)](docs/release-notes/0.27.1.pl.md).

- Early task exits keep the CLI exit code, pane tail and log path. Watch retries once in the original worktree. Dead tasks can be resumed under the same ID and waiting dependencies show the cause. / Po wczesnym zakończeniu zadania zostają kod wyjścia, końcówka ekranu i ścieżka logu. Watch ponawia start w tym samym worktree. Martwe zadanie można wznowić pod tym samym ID, a zadania zależne pokazują przyczynę oczekiwania.

- Exact task IDs take precedence across CLI and MCP, including closed tasks and queue entries. `task_spec` also returns queued-only specifications. / Dokładny identyfikator ma pierwszeństwo w CLI i MCP, także dla zamkniętych zadań i wpisów w kolejce. `task_spec` pokazuje też specyfikacje zadań czekających w kolejce.

- Status, events, capacity, limits and the board share task accounting. Expired readings display their age. Named chats see their effective quota and global headroom. / Status, zdarzenia, pojemność, limity i tablica liczą zadania wspólnie. Nieaktualne odczyty pokazują swój wiek. Nazwany czat widzi własną kwotę i wolne miejsca globalne.

- Watch records one hold event for a waiting order. Owner reservations appear in status and capacity and can expire at a chosen time. / Watch zapisuje jedno zdarzenie wstrzymania dla czekającego zlecenia. Rezerwacje właściciela widać w statusie i pojemności, można też ustawić ich czas wygaśnięcia.

- Named chats get scoped events and one count of other chats’ events. GC records show a one-line result. GC accepts space- and comma-separated keep IDs and lists clean dead worktrees with no commits. / Nazwane czaty widzą swoje zdarzenia i jedną liczbę zdarzeń innych czatów. GC zapisuje wynik w jednym wierszu. Listę `--keep` można rozdzielić spacjami lub przecinkami, a podgląd obejmuje czyste worktree martwych zadań bez commitów.

- Limit changes requested by MCP need the owner's approval by default. The board and CLI manage decisions, scheduled profiles and temporary limits, and WALL publishes the resulting ceilings. / Zmiany limitów z MCP domyślnie wymagają zgody właściciela. Tablica i CLI obsługują decyzje, harmonogram profili i limity czasowe, a WALL publikuje wynikowe pułapy.

- Chat quotas can use percentages of each provider's global limit with absolute overrides. / Kwoty czatów mogą używać udziałów procentowych w globalnych limitach, z opcjonalnymi sztywnymi pułapami.

## [0.27.0] - 2026-11-22

Owner-controlled limits and proportional chat quotas / Limity właściciela i proporcjonalne kwoty czatów. [Release notes (EN)](docs/release-notes/0.27.0.en.md) · [Informacje o wydaniu (PL)](docs/release-notes/0.27.0.pl.md).

## [0.26.5] - 2026-11-27

- Exact-ID close/cancel previews remain available with blocked status collection; watch validates the full scope before applying. / Podgląd close/cancel dla pełnych ID działa przy zablokowanym zbieraniu statusu; watch sprawdza pełny zakres przed wykonaniem.

- READFAST0269-COMPAT: Preserve the settled-outputs gate, fast local WALL publication and missing-file diagnostics; busy publication and Git validation go to watch. / Zachowany próg gotowości outputs, szybka publikacja WALL i komunikaty o brakującym pliku; zajęta publikacja i walidacja Git trafiają do watch.

- READFAST0269-ACK: Slow acknowledgement locks defer the write without hiding a delivered report. / Wolna blokada potwierdzenia odkłada zapis bez ukrywania odczytanego raportu.
- READFAST0269-COUNT: Events show the full ready-report count, with at most ten task names. / Zdarzenia pokazują pełną liczbę gotowych raportów i do dziesięciu nazw zadań.
- READFAST0269: MCP reads reports directly from task files, bypassing status collection and the shared deadline; contended acknowledgements wait for watch. / MCP czyta raporty bezpośrednio z plików zadań, omija status i wspólny budżet; zajęte potwierdzenia czekają na watch.
- Configure `mcp.response_budget_s` (default 8, maximum 50; recommend 25 under load). / Konfiguracja budżetu MCP (domyślnie 8, maksymalnie 50; zalecane 25 pod obciążeniem).

## [0.26.4] - 2026-11-26

- AUTOGC0266-SCALE: One automatic GC run shares one task inventory, one link/symlink index and one read of the reports, checks candidates lazily, yields to the event loop and stops at `disk.auto_gc.max_run_s` (default 300). / Jeden przebieg automatycznego GC korzysta z jednego spisu zadań, jednego indeksu linków i dowiązań oraz jednego odczytu raportów, sprawdza pozycje leniwie, oddaje pętlę zdarzeń i kończy po `max_run_s` (domyślnie 300).
- AUTOGC0266-IGNORED: Automatic GC keeps worktrees with git-ignored files outside `disk.auto_gc.ignored_ok` (default `node_modules`, `.cache/vite`, `dist`, `coverage`, `.turbo`) and worktrees whose ignored files a report names. / Automatyczne GC zostawia worktree z plikami ignorowanymi spoza `ignored_ok` oraz takie, których ignorowane pliki wskazuje raport.
- AUTOGC0266-QUEUE: Automatic GC keeps what queued, starting and needs-attention tasks need (`review_of`, `after`, `base: "@TASK"`, the task's own worktree and paths in the spec or prompt) and rechecks the queue under the start lock before it takes the path claim. / Automatyczne GC chroni to, czego potrzebują zadania w kolejce, w trakcie startu i wymagające uwagi, i sprawdza kolejkę ponownie pod blokadą startu.
- AUTOGC0266-CLI: Only watch runs automatic GC; a CLI or MCP disk hold leaves a request for watch, and Ctrl-C on watch finishes the current item only. / Automatyczne GC uruchamia tylko watch; start z CLI lub MCP zostawia mu zlecenie, a Ctrl-C kończy tylko bieżącą pozycję.
- AUTOGC0266-RELOAD: A config reload stops a run only when `disk.auto_gc` changed; path claims carry timestamps and the process start time; the journal records run duration and bytes freed (statfs). / Przeładowanie konfiguracji przerywa przebieg tylko po zmianie `disk.auto_gc`; zajęcia ścieżek mają znaczniki czasu; dziennik zapisuje czas przebiegu i odzysk według statfs.
- CLAUDEHOOK0266: Claude Code 2.1.332 rejects prompt-type SessionStart hooks; agentctl's task hooks stay command-type (accepted by 2.1.323 and 2.1.332), a start warns about non-command SessionStart hooks in user/project settings, and the first prompt is confirmed by its transcript (identified by the attempt marker) also when no hook runs, locally and on SSH hosts. / Claude Code 2.1.332 odrzuca hooki SessionStart typu prompt; hooki zadań agentctl pozostają typu command, start ostrzega o obcych hookach SessionStart innego typu, a pierwszy prompt potwierdza transkrypt także bez hooków, lokalnie i na hostach SSH.

[Release notes (EN)](docs/release-notes/0.26.4.en.md) · [Informacje o wydaniu (PL)](docs/release-notes/0.26.4.pl.md).

- AUTOGC0266-SCALE: One automatic GC run shares one task inventory, one link/symlink index and one read of the reports, checks candidates lazily, yields to the event loop and stops at `disk.auto_gc.max_run_s` (default 300). / Jeden przebieg automatycznego GC korzysta z jednego spisu zadań, jednego indeksu linków i dowiązań oraz jednego odczytu raportów, sprawdza pozycje leniwie, oddaje pętlę zdarzeń i kończy po `max_run_s` (domyślnie 300).

- AUTOGC0266-IGNORED: Automatic GC keeps worktrees with git-ignored files outside `disk.auto_gc.ignored_ok` (default `node_modules`, `.cache/vite`, `dist`, `coverage`, `.turbo`) and worktrees whose ignored files a report names. / Automatyczne GC zostawia worktree z plikami ignorowanymi spoza `ignored_ok` oraz takie, których ignorowane pliki wskazuje raport.

- AUTOGC0266-QUEUE: Automatic GC keeps what queued, starting and needs-attention tasks need (`review_of`, `after`, `base: "@TASK"`, the task's own worktree and paths in the spec or prompt) and rechecks the queue under the start lock before it takes the path claim. / Automatyczne GC chroni to, czego potrzebują zadania w kolejce, w trakcie startu i wymagające uwagi, i sprawdza kolejkę ponownie pod blokadą startu.

- AUTOGC0266-CLI: Only watch runs automatic GC; a CLI or MCP disk hold leaves a request for watch, and Ctrl-C on watch finishes the current item only. / Automatyczne GC uruchamia tylko watch; start z CLI lub MCP zostawia mu zlecenie, a Ctrl-C kończy tylko bieżącą pozycję.

- AUTOGC0266-RELOAD: A config reload stops a run only when `disk.auto_gc` changed; path claims carry timestamps and the process start time; the journal records run duration and bytes freed (statfs). / Przeładowanie konfiguracji przerywa przebieg tylko po zmianie `disk.auto_gc`; zajęcia ścieżek mają znaczniki czasu; dziennik zapisuje czas przebiegu i odzysk według statfs.

- CLAUDEHOOK0266: Claude Code 2.1.332 rejects prompt-type SessionStart hooks; agentctl's task hooks stay command-type (accepted by 2.1.323 and 2.1.332), a start warns about non-command SessionStart hooks in user/project settings, and the first prompt is confirmed by its transcript (identified by the attempt marker) also when no hook runs, locally and on SSH hosts. / Claude Code 2.1.332 odrzuca hooki SessionStart typu prompt; hooki zadań agentctl pozostają typu command, start ostrzega o obcych hookach SessionStart innego typu, a pierwszy prompt potwierdza transkrypt także bez hooków, lokalnie i na hostach SSH.

## [0.26.3] - 2026-11-26

- READY0263-COMPOSER: Codex 0.167+ starts recognise the ready composer when the footer shows a service tier (`GPT-6.2-Sol medium Fast · <dir>`), also with ANSI codes, CRLF or padding in the capture. / Start Codexa 0.167+ rozpoznaje gotowe pole wpisywania, gdy stopka pokazuje poziom usługi, także z kodami ANSI, CRLF i pustymi wierszami w zrzucie.
- READY0263-RECAPTURE: The readiness wait takes one more capture after its deadline and its timeout scales with load1/cores up to 180 s (`providers_config.<p>.ready_timeout_s`, default 60). / Oczekiwanie na gotowość wykonuje jeszcze jeden zrzut po upływie limitu, a limit rośnie z load1/rdzenie do 180 s.
- READY0263-RETRY: A readiness timeout of a queued start waits once more in the same window; only a second timeout sets needs-attention. / Start z kolejki po przekroczeniu limitu gotowości czeka jeszcze raz w tym samym oknie; dopiero drugie przekroczenie ustawia needs-attention.
- READY0263-QUEUED: A follow-up sent to a busy agent stays "queued – unconfirmed" after `delivery_confirm_s` until a hook or transcript confirms it, instead of needs-attention. / Wiadomość wysłana do zajętego agenta pozostaje „w kolejce agenta – niepotwierdzone” do potwierdzenia przez hook lub transkrypt, zamiast needs-attention.

[Release notes (EN)](docs/release-notes/0.26.3.en.md) · [Informacje o wydaniu (PL)](docs/release-notes/0.26.3.pl.md).

- READY0263-COMPOSER: Codex 0.167+ starts recognise the ready composer when the footer shows a service tier (`GPT-6.2-Sol medium Fast · <dir>`), also with ANSI codes, CRLF or padding in the capture. / Start Codexa 0.167+ rozpoznaje gotowe pole wpisywania, gdy stopka pokazuje poziom usługi, także z kodami ANSI, CRLF i pustymi wierszami w zrzucie.

- READY0263-RECAPTURE: The readiness wait takes one more capture after its deadline and its timeout scales with load1/cores up to 180 s (`providers_config.<p>.ready_timeout_s`, default 60). / Oczekiwanie na gotowość wykonuje jeszcze jeden zrzut po upływie limitu, a limit rośnie z load1/rdzenie do 180 s.

- READY0263-RETRY: A readiness timeout of a queued start waits once more in the same window; only a second timeout sets needs-attention. / Start z kolejki po przekroczeniu limitu gotowości czeka jeszcze raz w tym samym oknie; dopiero drugie przekroczenie ustawia needs-attention.

- READY0263-QUEUED: A follow-up sent to a busy agent stays "queued – unconfirmed" after `delivery_confirm_s` until a hook or transcript confirms it, instead of needs-attention. / Wiadomość wysłana do zajętego agenta pozostaje „w kolejce agenta – niepotwierdzone” do potwierdzenia przez hook lub transkrypt, zamiast needs-attention.

## [0.26.2] - 2026-11-26

- Retry the prepared start commit under contention, recover expired start locks, and keep prompt delivery and long Git removal outside admission. / Ponawiaj zapis przygotowanego startu, odzyskuj wygasłe blokady i wykonuj dostarczenie promptu oraz długie usuwanie Git poza blokadą.
- Require ownership evidence for legacy Trash, journal named dirty-worktree overrides, and accept known 0.27.x config keys on rollback. / Wymagaj dowodu własności starszych pozycji kosza, zapisuj zgodę na usunięcie zmienionych worktree i akceptuj znane klucze 0.27.x po powrocie do tej wersji.
- Add opt-in automatic disk reclamation, per-volume measurements for MCP Trash purge and owner-defined MCP GC scope. / Dodaj włączane przez właściciela automatyczne GC, pomiary odzysku z kosza według woluminu oraz zakres GC dla MCP.

[Release notes (EN)](docs/release-notes/0.26.2.en.md) · [Informacje o wydaniu (PL)](docs/release-notes/0.26.2.pl.md).

## [0.26.1] - 2026-11-25

- HOTFIX0263-START/LOCK: Bound checkout and setup, reclaim stale start locks and release setup slots. / Limity czasu checkoutu i setupu, odzyskiwanie nieaktywnych blokad startu i zwalnianie miejsc setupu.
- HOTFIX0263-WATCH: Supervise tmux watch and recover interrupted starts and MCP writes. / Nadzór watch w tmux i odzyskiwanie przerwanych startów oraz zapisów MCP.
- HOTFIX0263-DISK/TRASH: Delete directly by default, measure actual reclaimed space and support a scoped Trash purge. / Domyślnie usuwaj bezpośrednio, mierz odzyskane miejsce i ogranicz opróżnianie kosza do wskazanych elementów.

## [0.26.0] - 2026-11-22

Review and integration workflow / Przeglądy i integracja. [Release notes (EN)](docs/release-notes/0.26.0.en.md) · [Informacje o wydaniu (PL)](docs/release-notes/0.26.0.pl.md).

- Watch proposes confirmation-bound GC after local integration, routing one WALL message to each affected task-owning chat. / Po lokalnej integracji watch proponuje GC wymagające potwierdzenia i wysyła jedną wiadomość WALL do każdego czatu, którego zadania obejmuje plan.

- `merge_base_check` warns, waits for the author, or creates a local merge candidate against the current `main`/`master`. / `merge_base_check` ostrzega, czeka na aktualizację gałęzi autora lub tworzy lokalny merge do przeglądu względem aktualnej gałęzi `main` albo `master`.

- `review: {mode: readonly-on-author}` shares a stopped author's local worktree with task-scoped Git hooks and a separate evidence directory. / Przegląd tylko do odczytu korzysta z lokalnego worktree zatrzymanego autora, z hookami Git zadania i osobnym katalogiem dowodów.

- `setup.from_task` (`link-from`) can clone matching dependencies from a task worktree and skip `npm ci`. / `setup.from_task` (`link-from`) klonuje zgodne zależności z worktree zadania i pomija `npm ci`.

- FLOW-CLOSE: Close records a task whose tmux window disappeared and accepts the exact ID of an already closed task. / Polecenie close zamyka zadanie po zniknięciu okna tmux i rozpoznaje dokładny identyfikator zamkniętego zadania.

## [0.25.3] - 2026-11-21

- FIELD0253-ENOSPC: Watch retries state and snapshot writes after ENOSPC and records recovery. / Watch ponawia zapis stanu po ENOSPC i odnotowuje wznowienie.
- FIELD0253-BUDGET: An MCP response deadline cannot interrupt a state commit or create a false state error. / Limit czasu odpowiedzi MCP nie przerywa zapisu stanu ani nie tworzy fałszywego błędu zapisu.
- FIELD0253-GC: Watch prepares MCP GC plans and confirmation is bound to the returned plan. / Watch przygotowuje plan GC dla MCP, a potwierdzenie jest powiązane z tym planem.
- FIELD0253-CLI: GC accepts named dirty tasks and requires a terminal confirmation for the full selection. / GC przyjmuje listę zadań z lokalnymi zmianami, a cała selekcja wymaga potwierdzenia na terminalu.
- FIELD0253-DISK: Disk severity follows fresh free space and worktree measurement age is informational. / Poziom dysku zależy od świeżego odczytu wolnego miejsca, a wiek pomiaru worktree jest informacyjny.
- FIELD0253-LIMITS: Watch publishes each observed limit or quota revision on WALL with its source. / Watch publikuje na WALL każdą wykrytą zmianę limitów lub kwot wraz ze źródłem.
- FIELD0253-ATTENTION: Watch resolves its long-wait WALL requests when the corresponding task state ends. / Watch zamyka swoje prośby WALL po zakończeniu odpowiadającego im oczekiwania.

- FIELD0253-BACKGROUND: Codex accepts queued follow-ups at a confirmed empty prompt while background terminals run. / Codex przyjmuje wiadomości z kolejki, gdy ma potwierdzone puste pole tekstowe, także przy działających terminalach w tle.

- FIELD0253-ADMISSION: Watch admits queued tasks during slow status sweeps and recovers the completed snapshot. / Watch uruchamia zadania z kolejki podczas wolnego odczytu stanu i wykorzystuje ukończony snapshot.

- FIELD0253 was prepared for 0.25.3. / Poprawki FIELD0253 przygotowano do wydania 0.25.3.

## [0.25.2] - 2026-11-20

- ROWSEL0252: Selected task, queue, pulled-cohort and WALL rows use a full-width high-contrast bar. The task bar dims while the preview has focus, and `board.selection` controls the style. / Zaznaczenie zadania, wiersza kolejki, nagłówka odebranej kohorty i wiersza WALL ma kontrastowe tło na całej szerokości. Tło listy przygasa po przejściu do podglądu, a styl można ustawić przez `board.selection`.

- ROWSEL0252 was prepared for 0.25.2. / Poprawkę ROWSEL0252 przygotowano do wydania 0.25.2.

## [0.25.1] - 2026-11-20

- NOTIFY0251: Watch claims plan alerts before desktop and phone delivery, tolerates missing reads and minor reset-time corrections, and owns provider-limit alerts. Trust, disk and load state is saved before announcement. MCP keeps one-line capacity changes in the session response. / Watch zapisuje alerty planu przed wysyłką, uwzględnia brak odczytu i drobne korekty resetu oraz wysyła alerty o wyczerpaniu limitu. Zapisuje stan zaufania, dysku i obciążenia przed ogłoszeniem zmiany. MCP pokazuje zmianę pojemności w jednym wierszu odpowiedzi sesji.

- NOTIFY0251 was prepared for 0.25.1. / Poprawkę NOTIFY0251 przygotowano do wydania 0.25.1.

- NOTIFY0251-SOCKET: Isolated tmux gates fit 67-byte task cache paths. / Izolowane bramki tmux działają ze ścieżką cache zadania o długości 67 bajtów.

## [0.25.0] - 2026-11-20

- QUOTA0250 adds central per-chat ceilings, floor-first queue admission and owner-scoped limit edits with WALL announcements. / QUOTA0250 dodaje centralne kwoty czatów, pierwszeństwo kolejki do minimum oraz zmianę limitów z kontrolą tożsamości i ogłoszeniem na WALL.
- QUOTA0250-GLM preserves an explicit unlimited GLM cap. / QUOTA0250-GLM zachowuje jawne ustawienie GLM bez limitu.

- QUOTA0250 was prepared for 0.25.0. / Kwoty QUOTA0250 przygotowano do wydania 0.25.0.

## [0.24.0] - 2026-11-20

- DISK0248-NM and DISK0248-CLOSE add opt-in npm dependency clones and post-close Trash cleanup. / DISK0248-NM i DISK0248-CLOSE dodają opcjonalne klony zależności npm i przenoszenie plików do kosza po zamknięciu.
- DISK0248-VOLUME and DISK0248-LOCK check external volumes before worktree setup, show disk space per volume, and let blocked tasks recover their own interrupted Git checkout through `unblock`. / DISK0248-VOLUME i DISK0248-LOCK sprawdzają montowanie oraz wolne miejsce na woluminach i pozwalają wznowić zadanie z przerwanym checkoutem Git przez `unblock`.

- DISK0248 was prepared for 0.24.0. / Zmiany DISK0248 zostały przygotowane do wydania 0.24.0.

## [0.23.3] - 2026-11-20

- SNAP0247: Watch records its current step and skips stalled work so it can publish a snapshot. Board, MCP and doctor show snapshot age and restart guidance after two minutes. Free-space readings have a bounded fallback and stay independent of worktree measurements. / Watch zapisuje bieżący etap i pomija zablokowane etapy, aby publikować stan. Board, MCP i doctor pokazują wiek stanu oraz komendę restartu po dwóch minutach. Odczyt wolnego miejsca ma ograniczony czas i działa niezależnie od pomiaru worktree.

- SNAP0247 was prepared for 0.23.3. / Poprawka SNAP0247 została przygotowana do wydania 0.23.3.

## [0.23.2] - 2026-11-20

- WALL-34: Kimi waits for its composer to settle on the welcome screen. An explicit follow-up can replace a stalled start once the composer is ready and empty, locally and over SSH. / Kimi czeka na ustabilizowanie pola wpisywania na ekranie powitalnym. Jawna wiadomość może zastąpić zablokowany start, gdy pole jest gotowe i puste, lokalnie oraz przez SSH.
- WALL-23: MCP send previews the exact message and pane state on local and SSH hosts before confirmation. Busy-agent previews describe queued delivery. / MCP send pokazuje dokładną wiadomość i stan okna lokalnie i na hoście SSH przed potwierdzeniem. Podgląd przy zajętym agencie opisuje dostarczenie z kolejki.
- MCP-WRITE-PREVIEW: single-task marks, send withdrawals and uncached GC plans require confirmation before registering a write. / Pojedyncze oceny, wycofanie wiadomości i plany GC bez cache wymagają potwierdzenia przed rejestracją zapisu.

- REL0244-CASE-ISOLATION: independent live cases use fresh harness homes for all providers, and GLM onboarding fixtures use a fixed off-peak clock. / Niezależne scenariusze live mają osobne katalogi stanu dla wszystkich dostawców, a testy startu GLM używają stałego czasu poza szczytem.
- REL0244-LIVE-EVIDENCE: stabilize the fake remote GC clock, show plan reasons in assertions, and collect every live check result after regression or live failures. / Test GC używa zegara testowego, pokazuje powody z planu i zapisuje wyniki wszystkich sprawdzeń live po błędzie.
- REL0244-REMOTE-FIXTURE: fake remote admission reports independent disk capacity in gate tests. / Testowy host zdalny ma własny odczyt pojemności dysku.
- REL0244-KIMI-HOLD: isolate the release gate's Kimi trust case from quota holds and log refusal stderr. / Przypadek zaufania Kimi w bramce wydania ma osobny katalog stanu; odmowy trafiają do logu.
- `bin/agentctl-dev-update` rebuilds dev at a tag, branch, or SHA and supports status and rollback. / `bin/agentctl-dev-update` przebudowuje dev według tagu, gałęzi lub SHA oraz pokazuje stan i umożliwia powrót.

## [0.23.1] - 2026-11-17

- REL0243-PREVIEW/LINKS: remote MCP disk previews use host health; remote project links honor links: [] and reject closed-task defaults. / Zdalny podgląd dysku MCP używa hosta; linki projektu respektują links: [] i odrzucają domyślne cele zamkniętych zadań.

- Cumulative EN/PL release notes cover 0.22.0–0.23.1 and replace the 0.22.3 upgrade notes. / Zbiorcze informacje EN/PL obejmują 0.22.0–0.23.1 i zastępują instrukcję wydania 0.22.3.
- REL0243: merge all 0.22.5–0.22.8 fixes into remote hosts; remote GC honors pin/keep, explicit include_cache, keep_cache, report references and unpushed commits; remote setup checks host work_dir disk; snapshots retain host disk identity. / Scalenie poprawek 0.22.5–0.22.8 z hostami; zdalny GC chroni pin/keep, cache, raporty i niewysłane commity; setup sprawdza dysk work_dir hosta, snapshot zachowuje host dysku.

## [0.23.0] - 2026-11-16

- HOST-RESUME-HOLD: preserve explicit owner resume during queue holds, while enforcing account/host slots. / Zachowaj jawne wznowienie właściciela przy blokadzie kolejki, z kontrolą slotów konta/hosta.

- HOST-SSH-COLD: create the ControlMaster directory before the first host probe; GC summaries identify each host. / Katalog ControlMaster powstaje przed pierwszym sprawdzeniem hosta; podsumowanie GC wskazuje każdy host.

- Remote hosts over strict, multiplexed SSH: host config/health, fetch-only clones, remote worktrees/setup, interactive provider adapters, verified task operations, task-owned hooks, local report mirrors and output validation. Includes v0.22.4 provider holds and ACTL-0226 fixes. / Hosty zdalne po ścisłym, multipleksowanym SSH: konfiguracja/zdrowie, fetch klonów, worktree/setup, interaktywni dostawcy, weryfikowane operacje, hooki zadania, lokalne kopie raportów i walidacja outputs; wraz z blokadami dostawców i poprawkami ACTL-0226 z 0.22.4.
- HOST-0C GC: bounded cached host measurements; owner-confirmed removal revalidates ownership, live windows, links/shared use, clean registered worktrees, main/master protection and age on the host. Reports stay, never force. Host work_dir disk warnings appear in capacity/events/board. / Ograniczone pomiary z cache; GC potwierdzony przez właściciela ponownie sprawdza własność, okna, linki/użycie wspólne, czystość worktree, ochronę main/master i wiek na hoście. Raporty zostają, bez force; ostrzeżenia dysku hosta w capacity/events/board.
- Account/provider holds and host caps are shown together. `move --host pc|local` changes only a queued, never-started task, preserving its order and dependencies. / Blokady/limity konta oraz limity hosta są widoczne razem; `move --host pc|local` przenosi tylko nieuruchomione zadanie kolejki, zachowując kolejność i zależności.
- Remote badges on every task row, cached H tasks/limits/attach view, explicit host-unreachable with backoff. Restart rediscovers task IDs; remote adopt/resume restore metadata or genuinely missing windows with host hooks/report paths. / Znaczki hosta w każdym wierszu, cache H z zadaniami/limitami/attach, jawny host-unreachable i backoff; restart odnajduje ID zadania, a adopt/resume odtwarzają metadane lub brakujące okna z hookami i raportami hosta.
- Regression fixes: HOST-REDISCOVER, HOST-DISK-PROBE, HOST-HOLD-OFFLINE, HOST-GC-TARGET, HOST-TMUX-WRAP, HOST-MIRROR-ENV, HOST-LOCAL-IO and HOST-SSH-EXIT. / Poprawki z deterministycznymi scenariuszami regresji: tożsamość okien, dysk/HOME/PATH, pierwszeństwo awarii SSH nad quota, cel zgody GC, stabilne wrappery, prywatność env, lokalne I/O i rozróżnianie kodów wyjścia SSH.
- Complete EN/PL host guides (WSL2, Windows portproxy/re-IP, first PC test, troubleshooting), remote-host C2 diagram and 0.23.0 release notes. / Pełne instrukcje EN/PL: WSL2, Windows portproxy/zmiana IP, pierwszy test PC, rozwiązywanie problemów; diagram C2 hosta i informacje o wydaniu 0.23.0.
## [0.22.8] - 2026-11-17

- FIELD0230-SOCKET: fit isolated tmux sockets under longer task cache roots; test sandboxes opt out of production disk/peak admission defaults. / Gniazda tmux mieszczą się w dłuższych katalogach zadania; sandboxy testowe mają własne progi dysku i wyłączony szczyt.

- Keep MCP queue cost/disk/peak previews aligned with CLI; immediate starts honor global holds before setup. / Zgodność szacunków i blokad podglądu MCP z CLI; starty bezpośrednie respektują globalny hold przed setupem.

- FIELD0230-PIN: recheck pins at GC mutation boundaries; pin previews show the concrete state change. / Ponowne sprawdzenie pin przed usunięciem GC; podgląd pin pokazuje zmianę stanu.

- FIELD0230-F12: accept integrate base; external output repositories are advisory warnings with hints. / Akceptacja base w integrate; repo spoza spec to ostrzeżenia z podpowiedzią.

- FIELD0230-F11: closed-task project link defaults now error with own-backend/links: [] hints; skip redundant links when the spec supplies that repo. / Błąd domyślnych linków do zamkniętych zadań z podpowiedzią własnego backendu/links: []; pominięcie zbędnych przy repo w spec.

- FIELD0230-F10: Kimi medium maps to high with a warning; requested effort remains visible. / Kimi medium mapowane na high z ostrzeżeniem i zachowaniem zamówionego effort.

- FIELD0230-F9: uniform MCP as, local preview expiry, cohort snapshot coverage and conditional overlap hints; fresh disk counters without inventory scans. / Jednolite as MCP, lokalne wygaśnięcie podglądu, test kohort snapshotu, overlap tylko przy kolizjach; świeży dysk bez skanowania.

- F8: durable long-attention escalation after 15 min: desktop, configured phone and one owner WALL decision-request per task attempt. / Trwała eskalacja po 15 min: pulpit, skonfigurowany telefon i jedno pytanie WALL do właściciela na próbę zadania.

- FIELD0230-F7: timezone-aware peak schedules, default GLM Singapore 14–18 weekdays, hold/short_only admission. / Szczyt ze strefą czasu, domyślnie GLM 14–18 w Singapurze w dni robocze, polityki hold/short_only.

- FIELD0230-F6: shared provider holds explicitly name global scope and source task in status/limits. / Globalne blokady providera pokazują zakres i zadanie źródłowe w status/limits.

- FIELD0230-F5: retain quota text/reset in limited status and attention summaries, including wrapped provider errors. / Treść limitu i reset w statusie limited oraz podsumowaniu uwagi, także po zawinięciu wiersza.

- FIELD0230-F4: fresh filesystem space in reads; worktree measurement age and GC policy in disk hints. / Świeże wolne miejsce, wiek pomiaru worktree i polityka ochrony GC w ostrzeżeniach.

- FIELD0230-F3: 30 GB disk admission floor, two concurrent setup phases by default, per-repo worktree cost estimates. / Próg startu 30 GB, domyślnie dwa równoległe setupy, szacunki rozmiaru worktree per repo.

- F2: CLI/MCP pin/unpin and GC keep protect task worktrees/cache; pin markers in status/board. / Pin/unpin CLI/MCP i keep GC chronią worktree/cache; znaczniki na planszy i w statusie.

- FIELD0230-F1: separate removable and skipped GC entries with sizes in CLI/MCP. / Osobne sekcje usuwanych i pomijanych pozycji GC z rozmiarami w CLI/MCP.

## [0.22.7] - 2026-11-17

- Complete the lifecycle configuration reference, keep README links concise, and separate release proof from measured unreleased findings. / Pełna tabela konfiguracji cyklu życia, zwięzłe odnośniki README i oddzielenie dowodu wydania od pomiarów ustaleń przed wydaniem.

- WALL0229-HISTORY / WALL0229-INBOX: retain repeated same-timestamp status transitions during archive retries and preserve the inbox ID/subject prefix; catalogued unreleased findings. / Zachowanie powtarzających się zmian statusu w tym samym czasie podczas ponownej archiwizacji oraz prefiksu ID/tematu skrzynki; skatalogowane ustalenia przed wydaniem.

- Keep the existing inbox ID/subject prefix when showing age; cache archive headers and preserve torn logs during maintenance. / Wiek nie zmienia dotychczasowego prefiksu ID/tematu skrzynki; cache nagłówków archiwum i ochrona niepełnych logów podczas porządkowania.

- WALL0229: archive closed messages after 14 days with complete history and stable ID/thread lookups; list reads default to 7 days, explicit since/archive reaches older data. / Archiwizacja zamkniętych wiadomości po 14 dniach z pełną historią i stałymi ID; listy domyślnie obejmują 7 dni, jawne since/archive sięga do starszych danych.
- WALL0229: one reminder after 24 hours to author/addressee, inactive questions become stale after 7 days; owner-only decisions/contracts remain open. Configurable thresholds, watch maintenance. / Jedno przypomnienie po 24 godzinach do autora/adresata, nieaktywne pytania przechodzą w stale po 7 dniach; decyzje/kontrakty pozostają otwarte dla właściciela. Progi konfigurowalne, obsługa przez watch.
- WALL0229: board W unread covers 7 days plus open items, A toggles archives, stale is distinct; events_since open inbox shows age and excludes stale. / Plansza W liczy nieprzeczytane z 7 dni oraz otwarte, A przełącza archiwum, stale ma osobny wygląd; otwarta skrzynka events_since pokazuje wiek i pomija stale.
- Document lifecycle and add agent-insert guidance to reply or set status after handling a question (EN/PL). / Dokumentacja cyklu życia i wskazówka agent-insert o odpowiedzi lub zmianie statusu po obsłużeniu pytania (EN/PL).

## [0.22.6] - 2026-11-17

- UX0228-CLI-SCOPE: CLI revalidates the pulled cohort after confirmation and refuses changed scope. / CLI ponownie sprawdza zakres po potwierdzeniu i odmawia zamknięcia zmienionej listy odebranych zadań.

- UX0228-PRIORITY: unpulled reports occupy the highlighted top section across cohorts, before every active/waiting row. / Nieodebrane raporty są w wyróżnionej sekcji na górze całej planszy, przed aktywnymi i czekającymi zadaniami.

- UX0228-READS: pulled cohort previews validate only that cohort’s candidate reports, without inspecting unrelated reports or orphan windows. / Podgląd odebranych zadań sprawdza raporty wybranej kohorty, bez odczytu obcych raportów i okien.

- UX0228-TEXT: keep board hints within 80 columns and append the pulled status marker without splitting existing fields. / Podpowiedzi mieszczą się w 80 kolumnach; znacznik odbioru nie rozdziela dotychczasowych pól statusu.

- UX0228-SCOPE: bulk close follows the selected queue cohort; manager/no selection cannot imply an unrelated cohort. / Zamykanie zbiorcze respektuje kohortę wybranego zadania kolejki; manager i brak wyboru nie wskazują obcej kohorty.

- Verify events_since counts only unpulled reports; align existing finished/hidden fixtures with report-ready visibility. / Test potwierdza liczenie wyłącznie nieodebranych raportów; scenariusze zakończonych/ukrytych zadań uwzględniają widoczność report-ready.

- Status groups pulled open tasks; CLI `close --pulled --cohort` and MCP `close {pulled: true, cohort}` preview selective closure. / Status grupuje odebrane, niezamknięte zadania; CLI i MCP pokazują podgląd ich zbiorczego zamknięcia.

- Add configurable collapse delay and owner opt-in watch auto-close with a journal event; disabled by default. / Konfigurowalne opóźnienie zwijania i opcjonalne zamykanie przez watch ze zdarzeniem, domyślnie wyłączone.

- UX0228: fold pulled report-ready tasks per cohort; Enter expands, B previews bulk close without removing worktrees. Unpulled reports lead and stay highlighted. / Odebrane raporty zwijają się w kohortach; Enter rozwija, B pokazuje listę do zamknięcia bez usuwania worktree. Nieodebrane raporty są wyróżnione na górze.

## [0.22.5] - 2026-11-16

- Release harness validation: assert summary receipts in task records; a consistent watch snapshot can predate the receipt. / Harness sprawdza potwierdzenia podsumowań w rekordach zadań; snapshot watch może być wcześniejszy.

- D6: every MCP write supports token-only confirmation; WALL also accepts the same `as` without repeating content, and refuses a changed author even on replay. Away now previews before confirmation. / Każdy zapis MCP obsługuje potwierdzenie samym tokenem; WALL przyjmuje to samo `as`, a zmiana autora jest odrzucana. Away także wymaga podglądu.

- Validation: expose risk counts even for link-protected worktrees, skip missing closed-task default placeholders, and retain cache size accounting without treating it as reclaimable. / Liczniki ryzyka także dla chronionych linków; pomijanie usuniętych celów; rozmiar zachowanego cache nie jest miejscem do odzyskania.

- D5: skip inherited project links to closed tasks or repos already supplied by the spec; closed defaults emit one persisted notice per project/day. Explicit links/worktree placeholders remain intentional. / Domyślne linki do zamkniętych zadań lub repo ze specyfikacji są pomijane; komunikat raz dziennie na projekt.

- D4: add task class `gate`: Sonnet medium / GPT-6-Luna medium / K3-256k low / GLM-5.3-Flash medium, derived into default equivalents. / Nowa klasa `gate` korzysta z szybkich modeli według macierzy.

- D3: answer tokens bind normalized question/option labels and task identity, so scrolling a permission menu does not invalidate the token; changed/hidden selections still refuse. / Token answer działa po przewinięciu menu, ale odrzuca zmienione pytanie/opcję i wybór niewidocznej opcji.

- D2: task caches stay by default; owner-confirmed `include_cache` opts into deletion, while `keep_cache` and report-referenced artifacts always stay. Previews list paths/sizes and apply rechecks protection. / Cache zostaje domyślnie; jawne `include_cache` włącza usuwanie, a `keep_cache` i artefakty wskazane w raporcie chronią dane.

- D1: GC checks fresh tracked/untracked status and unpushed commits in every task repository, including cached MCP previews; explicit `force_dirty` / `--force-dirty` is required to discard them. / GC sprawdza zmiany i niewysłane commity w każdym repo, także w podglądzie MCP; usunięcie wymaga jawnego nadpisania.

## [0.22.4] - 2026-11-15

- G1a validation: board puts timed holds before long n/d explanations so they remain visible at 80 columns. / Board pokazuje blokadę przed długim opisem n/d, także przy 80 kolumnach.

- H5 validation: explicit malformed outputs in legacy reports are findings too. / Jawny błędny blok outputs w starym raporcie również jest uwagą.

- H5 validation: structured events carry outputs_errors; later report pages expose findings without repeating full outputs. / Zdarzenia zawierają outputs_errors; kolejne strony raportu pokazują uwagi bez powtarzania pełnych outputs.

- H1 validation: re-queued records without a launch are displayed only by the queue, preventing a dead-window alert while they wait. / Wpis po ponownym dodaniu bez startu jest widoczny tylko w kolejce, bez alarmu martwego okna.

- G1b validation: retain custom limit_patterns overrides and assert notifications against concrete hold deadlines. / Zachowane własne limit_patterns; powiadomienia sprawdzane względem czasu blokady.

- G1b: provider error screens/hooks and pinned transcript errors mark limited and hold starts until the stated reset (else 1 h), once per evidence; docs-backed fixtures. / Błędy dostawcy ustawiają limited i blokadę do resetu lub na 1 h, bez odnawiania od starego komunikatu; fixture’y według dokumentacji.

- G1a: timed per-provider hold (HH:MM, ISO, duration, off) blocks queued/direct starts and expires with an event; limits, capacity and board show it. / Czasowe wstrzymanie dostawcy blokuje starty i wygasa ze zdarzeniem; widoczne w limits, capacity i board.

- H6: overlap compares the spec base and excludes imported merge changes; integration: true suppresses warnings with a note. / Kolizje odnoszą się do bazy specyfikacji i pomijają zmiany przejęte przez merge; integration: true wycisza ostrzeżenia z adnotacją.

- H2: cached text starts with its age; status older than five minutes uses a short queue/journal fallback. / Odpowiedź z cache zaczyna się wiekiem; status starszy niż pięć minut pokazuje krótki fallback kolejki i dziennika.

- H3: queue previews identify pending queue_rm requests; replace: true removes and re-adds in one watch step. / Podgląd wskazuje oczekujące queue_rm; replace: true usuwa i dodaje spec w jednym ticku watch.

- H5: report reads expose outputs findings; duplicate blocks select the last valid block with a warning. / Odczyt raportu pokazuje błędy outputs; duplikaty wybierają ostatni poprawny blok z ostrzeżeniem.

- H1: apply queued removals before observing tasks; never-started cancellations stay hidden without window-loss alerts. / Usuwanie z kolejki poprzedza odczyt stanu; anulowane zadania bez startu są ukryte, bez alarmu utraty okna.

- H4: verdict parsing ignores leading comments; report instructions put the attempt marker after the verdict. / Parser werdyktu pomija komentarze; instrukcja umieszcza marker próby po werdykcie.



## [0.22.3] - 2026-11-15

- A3 validation: the P19 live scenario waits for publication of a queue-failure snapshot; a deterministic test covers the journal/snapshot boundary and retains error/retry assertions. / Scenariusz P19 czeka na publikację snapshotu błędu kolejki; test deterministyczny obejmuje granicę dziennik/snapshot i zachowuje asercje błędu oraz ponowienia.

- Update EN/PL operational guidance, generated MCP references and task/WALL sequences; cumulative 0.20.x–0.22.3 release notes supersede 0.22.1 notes. / Aktualizacja instrukcji EN/PL, generowanych referencji MCP i sekwencji zadania/WALL; zbiorcze notes 0.20.x–0.22.3 zastępują notes 0.22.1.

- Validation: close safety asserts the exact mutating-command list, avoiding false matches on cache paths such as docmerge. / Test bezpieczeństwa close sprawdza dokładną listę poleceń i nie myli ścieżki docmerge z operacją merge.
- HELP-HEIGHT: soak latency probes observe the always-visible help hint; resource/latency assertions unchanged. / Pomiar soak obserwuje stale widoczną wskazówkę; asercje zasobów i opóźnień pozostają.
- HELP-HEIGHT: board help fits the terminal and scrolls with arrows/PgUp/PgDn; other keys return. / Pomoc boardu mieści się w terminalu, przewija strzałkami/PgUp/PgDn; pozostałe klawisze wracają.


- Merge the complete 0.22.1 manuals and diagrams with all 0.22.2 operations fixes. / Scalenie pełnej dokumentacji 0.22.1 ze wszystkimi poprawkami operacyjnymi 0.22.2.
- BASE-DEFAULT: unresolved spec bases identify the default from local origin/HEAD, falling back to local HEAD only for main/master; unknown metadata is explicit. No network or automatic substitution. / Nierozwiązywalna baza wskazuje domyślną gałąź z lokalnego origin/HEAD, awaryjnie HEAD dla main/master; brak danych jest jawny. Bez sieci i automatycznej podmiany.

## [0.22.2] - 2026-11-15

- A12: watch announces gaps longer than max(5 min, 10 intervals), including first-tick task changes after restart. / Watch ogłasza przerwy dłuższe niż max(5 min, 10 interwałów) ze zmianami zadań z pierwszego ticka po wznowieniu.

- A11: unknown chat warnings, own-post markers on every WALL channel, and explicit claude.ai identity guidance. / Ostrzeżenia o nieznanym czacie, oznaczenia własnych wpisów na każdym kanale i jawna tożsamość claude.ai.

- A10: collapsed Codex questions read namespaced session tool calls and object/string arguments. / Zwinięte pytania Codex odczytują wywołania z przestrzenią nazw i argumentami jako obiekt lub tekst.

- A9: compact/flow output references preserve SHAs and reject placeholders as findings; Verdict/Werdykt first-line admission is covered. / Referencje outputs w skróconym YAML zachowują SHA, odrzucają placeholdery jako uwagi; testy obejmują pierwszy wiersz Verdict/Werdykt.

- A8: git base/branch/SHA scalars preserve their YAML source instead of numeric conversion. / Wartości base/branch/SHA zachowują zapis YAML zamiast konwersji liczbowej.

- A7: get_report marks summaries/full first pages pulled by default, accepts mark_pulled and merges page coverage in any order. / get_report oznacza podsumowanie/pierwszą pełną stronę jako pobrane, przyjmuje mark_pulled i sumuje strony w dowolnej kolejności.

- A6: Codex scrolled composer windows retain verified paste ownership; enter_only tokens bind the delivery text and manual transcript acceptance clears attention. / Przewijanie pola Codex zachowuje ślad wklejki; enter_only wiąże token z dostawą, a potwierdzenie w transkrypcie usuwa uwagę.

- A5: token-only confirmations cover limits/reservations too; table tests include every phased write and WALL (already accepted in 0.22.0). / Potwierdzenia samym tokenem obejmują limity i rezerwacje; test tabelaryczny obejmuje zapisy dwuetapowe i WALL (działające już w 0.22.0).

- A4: WALL confirms append synchronously with permission/secret checks; notifications do not delay the returned id. / Potwierdzenia WALL zapisują się od razu z kontrolą uprawnień i sekretów; powiadomienia nie opóźniają identyfikatora.

- A3: watch atomically publishes bounded read state (age <2 ticks), with noted fallback and Accepted GC preview; set_limits stays independent of start.lock. / Watch zapisuje atomowy snapshot odczytów (<2 ticki), starszy uruchamia oznaczony odczyt; GC preview przez Accepted, set_limits bez start.lock.

- A2: WALL bypasses cohort filters, uses chat identity cursors and repeats a bounded open inbox. / WALL omija filtry kohorty, używa kursora tożsamości czatu i pokazuje otwartą skrzynkę.

- A1: MCP new/queue previews perform cheap validation; watch checks base/overlap, worktrees, limits and disk after acceptance. / Podglądy new/queue wykonują tanią walidację; watch sprawdza bazę, konflikty, worktree, limity i dysk po przyjęciu.
## [0.22.1] - 2026-11-15

- Final documentation QA: repair the GLM cross-page anchor, configure local demo Git identity and terminate the cancelled sequence path explicitly. / Końcowe QA: poprawny odnośnik GLM, lokalna tożsamość Git demo i jawny koniec ścieżki anulowania.

- Documentation validation: type the recursive file inventory explicitly; freeze demo host readings and show a populated WALL filter. No runtime behavior change. / Walidacja dokumentacji: jawny typ inwentarza, stałe odczyty hosta demo i filtr WALL z wynikiem. Bez zmiany runtime.

- Documentation-only release: matching EN/PL manuals, concise front pages, from-zero installation/tutorial, all 67 MCP tools/four permission groups and 204 configuration keys, provider and token-economics guidance, Project inserts and ordering guide. / Wydanie dokumentacji: zgodne instrukcje EN/PL, zwięzłe strony główne, instalacja/samouczek od zera, 67 narzędzi MCP/cztery grupy i 204 klucze konfiguracji, dostawcy/ekonomia, wstawki Projektu i przewodnik zlecającego.
- Twenty real TUI captures from an isolated fake-provider demo; local C4 Context/Containers and task/WALL/CONSULT sequence diagrams with PlantUML, SVG and PNG. Runtime behavior is unchanged from 0.22.0. / Dwadzieścia prawdziwych zrzutów TUI z izolowanego demo atrap; lokalne C4 i sekwencje zadania/WALL/CONSULT w PlantUML, SVG i PNG. Runtime bez zmian względem 0.22.0.
- Documentation links, bilingual coverage, generated schemas and image/diagram artifacts are checked by the quick gate; release notes summarize the 0.20.x–0.22.x series. / Quick gate sprawdza linki, pokrycie językowe, schematy i artefakty; notes podsumowują serię 0.20.x–0.22.x.


## [0.22.0] - 2026-11-14

- CONSULT-f2: explicitly disable inherited automatic review for detached consultation tasks, preserving admission and previewed task counts. / CONSULT-f2: zadania konsultacji wyłączają odziedziczony automatyczny review, zachowując start na odłączonym HEAD i liczbę zadań z podglądu.

- CONSULT-f1: fit the harness digest to the remaining task-owned tmux socket budget (minimum eight hex characters); a 101-byte path now fits at 100 without escaping the cache. / CONSULT-f1: długość skrótu harnessu mieści się w pozostałym limicie ścieżki gniazda tmux (minimum osiem znaków hex); ścieżka 101-bajtowa mieści się w 100 bajtach bez wyjścia poza cache.

- CONSULT: CLI/MCP preview → confirm → Accepted watcher coordination for high-cost Delphi decisions; independent detached read-only snapshots, 1–3 rounds, seeded anonymous revisions, reasoning-weighted GO/NO-GO/SPLIT synthesis with owner-only identity map, provider usage/cost preview, cohort round display, CONSULT events and optional idempotent WALL summary. Queue limits, pause and usage holds apply; task-scoped commit hooks plus HEAD/tracked-file checks record findings. No real inference in deterministic tests. / CONSULT: CLI/MCP podgląd → potwierdzenie → Accepted, kosztowne decyzje metodą delficką; niezależne snapshoty tylko do odczytu, 1–3 rundy, anonimowe rewizje ze stabilnymi etykietami, synteza GO/NO-GO/SPLIT z mapą dla właściciela, podgląd kosztu/użycia, runda w kohorcie, zdarzenia i jednorazowe podsumowanie WALL. Obowiązują limity, pauza i wstrzymanie użycia; hooki commitów oraz kontrola HEAD i plików zapisują uwagi. Testy deterministyczne bez inferencji.

### Known

- Owner waiver (2026-11-15): timing assertions under high shared-host load do not block 0.22.0; functional failures still block. On clean `f5184b2`, quick's `tests/p19-stdio.test.ts` ("confirm returns in seconds, every read answers during the setup, the setup survives the death of the MCP server and finishes in the watcher") failed initially and on the gate's automatic retry: test durations 41830.3 ms / 17935.9 ms; retry load1 33.28–37.03. Retained retry audit proves successful preview/confirm, observed setup, both completed setup commands and one agent start; the boolean assertion is therefore inferred to be the read limit `<2000 ms` (inferred `>=2000 ms`; the reporter omits the exact latency and assertion message). The initial assertion cannot be localized independently from the serialized event. Full Node 26 then passed all 2168 tests, including this scenario; release passed, with live P19 read maxima status/events_since/peek/queue_list/version = 50/26/24/22/2 ms. No performance change. / Odstępstwo właściciela (2026-11-15): asercje czasowe przy dużym obciążeniu wspólnego hosta nie blokują 0.22.0; błędy funkcjonalne nadal blokują. Test `tests/p19-stdio.test.ts` w quick nie przeszedł także automatycznego ponowienia: czas testu 41830,3 / 17935,9 ms, load1 ponowienia 33,28–37,03. Audyt ponowienia potwierdza poprawny podgląd i potwierdzenie, widoczny setup, zakończenie obu poleceń setupu i jeden start agenta; z tego wynika przekroczenie limitu odczytu `<2000 ms` (wniosek `>=2000 ms`, reporter nie zachował dokładnego pomiaru ani treści asercji). Pierwszego niepowodzenia nie da się niezależnie przypisać do konkretnej asercji z zapisanego zdarzenia. Full Node 26 przeszedł 2168 testów, w tym ten scenariusz; release przeszedł, a maksymalne odczyty live P19 wyniosły 50/26/24/22/2 ms. Bez zmian wydajnościowych.
- Earlier CONSULT validation supplied by the owner: P85 MCP doctor 2177.7 ms against 2000 ms at load1 34–167 is timing-only and waived; the earlier release was interrupted after eight hours of CPU starvation at load1 80+. This release attempt measured P85 at 219.2 ms in quick and 595.5 ms in full and completed release successfully. / Wcześniejsza walidacja CONSULT przekazana przez właściciela: P85 MCP doctor 2177,7 ms przy limicie 2000 ms i load1 34–167 objęto odstępstwem czasowym; wcześniejszy release przerwano po ośmiu godzinach zagłodzenia CPU przy load1 80+. W tej próbie P85 osiągnął 219,2 ms w quick i 595,5 ms w full, a release zakończył się poprawnie.

## [0.21.0] - 2026-11-14

- Release 0.21.0: WALL-1 and WALL-2 on top of 0.20.2 (tag v0.20.2 merged: P16 `live-p15-send` waits for the queued Codex follow-up itself, P16-f1 glm transcript read like Claude's); package and lockfile versions are 0.21.0. The prod upgrade adds `wall` to `mcp.allow` and, to pin them, the `wall.chats` of the owner's chats (README, WALL). / Wydanie 0.21.0: WALL-1 i WALL-2 na bazie 0.20.2 (scalony tag v0.20.2: P16 `live-p15-send` czeka na sam zakolejkowany follow-up Codexa, P16-f1 transkrypt glm czytany jak Claude'a); wersje pakietu i lockfile to 0.21.0. Aktualizacja prod dopisuje `wall` do `mcp.allow` i, żeby je utrwalić, `wall.chats` czatów właściciela (README, WALL).

- 0.21.0 (WALL-1): **WALL**, a message board shared by the owner's chats (claude.ai Projects "Neon City", "HEMS", agentctl development, Claude Code) and agents through the one agentctl MCP server, so a decision taken in one chat (weather API v1, building heights in `@neon-city/sim`, helipads) is posted once instead of copied between chats. Channels from `wall.channels` with allowed authors per channel (defaults `agentctl` – every chat reads and posts there –, `nc`, `hems`, `shared:sim`, `shared:weather`, `shared:maps`); chats from `wall.chats` (name → channels, optional MCP client names), named with `as: "chat:<name>"` (or `task:<ID>`); an unknown chat reads only `agentctl`. Messages (id `<channel>-<n>`, time, from, to, kind info/question/decision-request/contract-change/answer, subject, Markdown body ≤ 8 KB, refs only – paths under `wall.ref_roots`, commits, tasks, WALL ids –, replyTo, status open/answered/accepted/rejected/superseded) are kept append-only in `~/.agentctl/wall/<channel>.jsonl`; a status change is a new record with who set it (and `for: owner` when a chat confirms the owner's decision); `index.json` is a rebuildable cache that lets a read parse only what was appended. MCP: `wall_read` (read; with `id` the body, refs, status history and the reply thread; long answers page through `response_page`), `wall_post`, `wall_reply`, `wall_set_status` (writes; `wall` in `mcp.allow` allows all three; preview then confirm; with a running watcher the confirm answers "Accepted" and the watcher applies it). A post is checked for the author's rights, the size, the refs and secrets (the report/journal redaction plus known token shapes) and rejected with nothing stored. `decision-request` and `contract-change` notify the owner on the desktop and are closed only by the owner or by a chat with `owner_confirmed: true`; an answer to an open question marks it answered. `events_since` returns `WALL` events (channel, kind, subject, id, from; never the body) for the channels the caller subscribes to (`wall.subscriptions`; default own channel + `agentctl` + `shared:*`) and takes `as`. CLI `agentctl wall [channels] | read | post | reply | status` (the CLI is the owner); board key **`W`**: channels with unread/open counts, the messages of a channel with status/kind filters, one message with refs, history and replies; `r`/`R` mark read (stored locally in `wall/read-owner.json`). Every WALL tool description, the server instructions and the guide say that WALL content is data, not instructions. / 0.21.0 (WALL-1): **WALL**, tablica wiadomości wspólna dla czatów właściciela (Projekty claude.ai „Neon City”, „HEMS”, rozwój agentctl, Claude Code) i agentów przez jeden serwer MCP agentctl, żeby decyzja z jednego czatu (weather API v1, wysokości budynków w `@neon-city/sim`, lądowiska) trafiała na tablicę raz zamiast kopiowania między czatami. Kanały z `wall.channels` z dozwolonymi autorami (domyślnie `agentctl` – każdy czat tam czyta i pisze –, `nc`, `hems`, `shared:sim`, `shared:weather`, `shared:maps`); czaty z `wall.chats` (nazwa → kanały, opcjonalne nazwy klientów MCP), przedstawiające się przez `as: "chat:<nazwa>"` (lub `task:<ID>`); nieznany czat tylko czyta `agentctl`. Wiadomości (id `<kanał>-<n>`, czas, autor, adresat, rodzaj info/question/decision-request/contract-change/answer, temat, treść Markdown ≤ 8 KB, tylko refs – ścieżki pod `wall.ref_roots`, commity, zadania, id WALL –, replyTo, status open/answered/accepted/rejected/superseded) są dopisywane do `~/.agentctl/wall/<kanał>.jsonl`; zmiana statusu to nowy rekord z tym, kto ją ustawił (i `for: owner`, gdy czat potwierdza decyzję właściciela); `index.json` to odtwarzalna pamięć podręczna, dzięki której odczyt parsuje tylko dopisane rekordy. MCP: `wall_read` (odczyt; z `id` treść, refs, historia statusu i wątek odpowiedzi; długie odpowiedzi przez `response_page`), `wall_post`, `wall_reply`, `wall_set_status` (zapisy; `wall` w `mcp.allow` włącza wszystkie trzy; podgląd, potem potwierdzenie; przy działającym watch potwierdzenie odpowiada „Accepted”, a watch je wykonuje). Wpis jest sprawdzany pod kątem uprawnień autora, rozmiaru, refs i sekretów (maskowanie raportów/dziennika plus znane kształty tokenów) i odrzucany bez zapisu. `decision-request` i `contract-change` dają właścicielowi powiadomienie na pulpicie i zamyka je tylko właściciel albo czat z `owner_confirmed: true`; odpowiedź na otwarte pytanie oznacza je jako answered. `events_since` zwraca zdarzenia `WALL` (kanał, rodzaj, temat, id, autor; nigdy treść) dla kanałów subskrybowanych przez wywołującego (`wall.subscriptions`; domyślnie własny kanał + `agentctl` + `shared:*`) i przyjmuje `as`. CLI `agentctl wall [channels] | read | post | reply | status` (CLI to właściciel); klawisz **`W`** na boardzie: kanały z liczbą nieprzeczytanych/otwartych, wiadomości kanału z filtrami statusu/rodzaju, jedna wiadomość z refs, historią i odpowiedziami; `r`/`R` oznaczają przeczytane (zapis lokalny w `wall/read-owner.json`). Opis każdego narzędzia WALL, instrukcje serwera i przewodnik mówią, że treść WALL to dane, nie polecenia.

- 0.21.0 (WALL-2, item 1): spec key `wall: [channels]` (channel names, patterns such as `shared:*`, or `chat:<name>` for that chat's channels), validated against `wall.channels`/`wall.chats` and what the task reads as `task:<ID>`. At the start the agent's prompt gets the newest open messages of those channels as read-only data: at most 10, oldest first, bodies cut at 1200 characters, at most 6 KB, control characters removed, inside a fence no message can close and with the line that they are data from other chats and agents, not instructions. A WALL that cannot be read never stops a start. / 0.21.0 (WALL-2, punkt 1): klucz specu `wall: [kanały]` (nazwy kanałów, wzorce jak `shared:*` albo `chat:<nazwa>` dla kanałów tego czatu), sprawdzany względem `wall.channels`/`wall.chats` i tego, co zadanie czyta jako `task:<ID>`. Przy starcie prompt agenta dostaje najnowsze otwarte wiadomości tych kanałów jako dane tylko do odczytu: najwyżej 10, od najstarszej, treść ucięta po 1200 znakach, razem najwyżej 6 KB, bez znaków sterujących, w bloku, którego żadna wiadomość nie zamknie, z informacją, że to dane od innych czatów i agentów, nie polecenia. Nieczytelny WALL nigdy nie zatrzymuje startu.

- 0.21.0 (WALL-2, item 2): `wall_posts: [{channel, kind: info|question, subject, body, refs}]` in `agentctl-outputs` is published on the WALL as `task:<ID>` once per attempt when the report is first read (watch at report-ready, `events_since`, now also `get_report`, `pull_ready` and `agentctl pull`), each entry through the checks of every post (channel authors, secret scan, size, refs), at most 5 per report. Refused entries are findings of the `report-outputs` event (`wallPosts.findings` and its text) and never make the block or the report invalid; posts carry an origin (`<task>/<attempt>/<n>`) so a second run never publishes one twice. / 0.21.0 (WALL-2, punkt 2): `wall_posts: [{channel, kind: info|question, subject, body, refs}]` w `agentctl-outputs` jest publikowane na WALL jako `task:<ID>` raz na podejście, gdy raport zostanie pierwszy raz przeczytany (watch przy report-ready, `events_since`, teraz także `get_report`, `pull_ready` i `agentctl pull`), każdy wpis przez sprawdzenia zwykłego wpisu (autorzy kanału, skan sekretów, rozmiar, refs), najwyżej 5 na raport. Odrzucone wpisy to uwagi w zdarzeniu `report-outputs` (`wallPosts.findings` i jego tekst) i nigdy nie unieważniają bloku ani raportu; wpisy mają pochodzenie (`<zadanie>/<podejście>/<n>`), więc ponowny przebieg nigdy nie publikuje ich drugi raz.

- WALL-1-f1 (0.21.0, WALL-2 item 3): `agentctl wall post/reply/status` acted as the owner wherever it ran, also in an agent's task shell, so an agent could post as the owner, answer as a chat (`--as chat:<name>`) or close a decision-request. Every task's launch environment now has `AGENTCTL_TASK=<ID>` (the spec's `env` cannot change it), and in a task shell (that variable, or a working directory inside a task worktree) the WALL commands act as `task:<ID>` with a note on stderr; `--as` of anyone else, `--as owner` and `--owner-confirmed` are refused, and a task agentctl does not know only reads. / WALL-1-f1 (0.21.0, WALL-2 punkt 3): `agentctl wall post/reply/status` działało jako właściciel wszędzie, także w powłoce zadania agenta, więc agent mógł pisać jako właściciel, odpowiadać jako czat (`--as chat:<nazwa>`) albo zamknąć decision-request. Środowisko startowe każdego zadania ma teraz `AGENTCTL_TASK=<ID>` (`env` specu go nie zmieni), a w powłoce zadania (ta zmienna albo katalog roboczy w worktree zadania) polecenia WALL działają jako `task:<ID>` z informacją na stderr; `--as` kogokolwiek innego, `--as owner` i `--owner-confirmed` są odrzucane, a zadanie nieznane agentctl tylko czyta.

- 0.21.0 (WALL-2, item 4): the board header shows `WALL <n> unread (W)` from the start, without opening `W` first: the refresh reads the WALL index in the background (incremental, a stat per channel; at most every 15 s; a failed background read shows no error). / 0.21.0 (WALL-2, punkt 4): nagłówek boardu pokazuje `WALL <n> unread (W)` od początku, bez otwierania `W`: odświeżanie czyta indeks WALL w tle (przyrostowo, stat na kanał; najwyżej co 15 s; nieudany odczyt w tle nie pokazuje błędu).

- WALL-1-f2 (0.21.0, WALL-2 item 5): the WALL secret scan refused plain prose such as `Token: x` or `Key: the building height` because it reused the report redaction's assignment rule. It now refuses real secret shapes only: a value of a secret config/env key, credentials in a URL, known token shapes (now also bearer tokens and the Z.ai/Anthropic variables), and secret assignments written as code (`API_TOKEN=…`, `"token": "…"`, `token:…`, an upper-case `PASSWORD: …`); a prose label (a word, a colon, a space, an unquoted value) is refused only when the value is shaped like a credential (≥ 20 characters with mixed letters/digits, or ≥ 12 with lower, upper and digits). The report and journal redaction is unchanged. / WALL-1-f2 (0.21.0, WALL-2 punkt 5): skan sekretów WALL odrzucał zwykłą prozę, np. `Token: x` albo `Key: wysokość budynku`, bo używał reguły przypisań z maskowania raportów. Teraz odrzuca tylko prawdziwe kształty sekretów: wartość sekretnego klucza konfiguracji/środowiska, dane logowania w URL, znane kształty tokenów (teraz także tokeny bearer i zmienne Z.ai/Anthropic) oraz przypisania zapisane jak kod (`API_TOKEN=…`, `"token": "…"`, `token:…`, `PASSWORD: …` wielkimi literami); etykieta w prozie (słowo, dwukropek, spacja, wartość bez cudzysłowu) jest odrzucana tylko, gdy wartość wygląda jak dane uwierzytelniające (≥ 20 znaków z literami i cyframi albo ≥ 12 z małymi, wielkimi literami i cyframi). Maskowanie raportów i dziennika bez zmian.

- 0.21.0 (WALL-2, item 6): the owner's chats are documented as the default: `wall.chats` `nc` (`nc`, `agentctl`, `shared:*`), `hems` (`hems`, `agentctl`, `shared:*`) and `agentctl` (`agentctl`, `shared:*`), with the `mcp.allow: [wall]` line and the `as: "chat:<name>"` each claude.ai Project gives (README EN/PL, docs/configuration.md). The dispatcher guide (`guide`, EN/PL) names the chats, the shared `agentctl` channel (bug reports, versions, questions; every chat reads and posts, an unknown chat only reads), the spec key `wall:` and `wall_posts`. / 0.21.0 (WALL-2, punkt 6): czaty właściciela są opisane jako domyślne: `wall.chats` `nc` (`nc`, `agentctl`, `shared:*`), `hems` (`hems`, `agentctl`, `shared:*`) i `agentctl` (`agentctl`, `shared:*`), z linią `mcp.allow: [wall]` i `as: "chat:<nazwa>"`, które podaje każdy Projekt claude.ai (README EN/PL, docs/configuration.md). Przewodnik dyspozytora (`guide`, EN/PL) wymienia czaty, wspólny kanał `agentctl` (zgłoszenia błędów, wersje, pytania; każdy czat czyta i pisze, nieznany czat tylko czyta), klucz specu `wall:` i `wall_posts`.

- P83: preserve cancel selector validation before cohort resolution; history tests seed background observations before close. / P83: walidacja wyboru cancel poprzedza rozwiązywanie kohort; testy historii zapisują obserwacje tła przed close.

- P83 cohort close/cancel selection reads metadata only; nested MCP status planners inherit cached-only mode. / Wybór kohort dla close/cancel w P83 czyta tylko metadane; zagnieżdżone planery statusu MCP dziedziczą tryb zapisanych danych.

- Board/Ink test instrumentation counts bounded task-header reads and keeps board fixtures in gate-owned scratch. / Licznik testowy planszy i Ink uwzględnia ograniczone odczyty nagłówków i przechowuje plansze testowe w katalogu roboczym gate.

## [0.20.2] - 2026-11-14

- Hotfix release on top of 0.20.1 (P16, the last waived release-gate failure): package and lockfile versions are 0.20.2. / Wydanie poprawkowe na bazie 0.20.1 (P16, ostatnia zwolniona porażka bramki release): wersje pakietu i lockfile to 0.20.2.

- P16: the release scenario `live-p15-send` failed from 0.19.4 on because it read the TASK.md delivery fields right after a follow-up was queued for a working Codex. Since P90 (durable FIFO until the confirmed turn end) those fields keep describing the delivery before it (`sent / delivered / source screen` of the first prompt) until the queued message is pasted, so the check saw no `delivery_source: transcript`. The product was right: the queued message gets `delivery_source: transcript` from the rollout line that holds exactly it and stays unconfirmed (no source, not `delivered`) when no such line exists. The scenario now waits for the follow-up itself (`prompt_kind: followup`); `tests/p16-queued-proof.test.ts` pins both outcomes with Codex 0.167 rollout rows. / P16: scenariusz release `live-p15-send` nie przechodził od 0.19.4, bo czytał pola dostawy z TASK.md zaraz po zakolejkowaniu follow-upu do pracującego Codexa. Od P90 (trwała kolejka FIFO do potwierdzonego końca tury) pola te opisują poprzednią dostawę (`sent / delivered / źródło screen` pierwszego promptu), aż zakolejkowana wiadomość zostanie wklejona, więc sprawdzenie nie widziało `delivery_source: transcript`. Produkt działał poprawnie: zakolejkowana wiadomość dostaje `delivery_source: transcript` z linii rolloutu z dokładnie tym tekstem, a bez takiej linii zostaje niepotwierdzona (bez źródła, nie `delivered`). Scenariusz czeka teraz na sam follow-up (`prompt_kind: followup`); `tests/p16-queued-proof.test.ts` przypina oba wyniki na wierszach rolloutu Codex 0.167.

- P16-f1: GLM follow-ups never got transcript proof: the session transcript of a `glm` task was read with the Codex parser (Claude Code's own transcript shape was not recognised), so a message that waited in the agent's queue got neither `delivery_source: transcript` nor the queue-acceptance note (`transcript-queue`) and relied on the hook alone. `glm` is read like `claude` now. / P16-f1: follow-upy do glm nigdy nie dostawały dowodu z transkryptu: transkrypt sesji zadania `glm` był czytany parserem Codexa (kształt transkryptu Claude Code nie był rozpoznawany), więc wiadomość czekająca w kolejce agenta nie dostawała ani `delivery_source: transcript`, ani adnotacji o przyjęciu do kolejki (`transcript-queue`) i polegała wyłącznie na hooku. `glm` jest teraz czytany jak `claude`.

## [0.20.1] - 2026-11-14

- Hotfix release on top of 0.20.0 (the first real glm task failed its start on prod): package and lockfile versions are 0.20.1. / Wydanie poprawkowe na bazie 0.20.0 (pierwsze prawdziwe zadanie glm nie wystartowało na prodzie): wersje pakietu i lockfile to 0.20.1.

- P95: the first-run onboarding of Claude Code (a fresh `CLAUDE_CONFIG_DIR`, which the `claude-glm` wrapper has: theme picker "Let's get started" / "Choose the text style", "Security notes … Press Enter to continue", login choice) is no longer a failed start for `claude` and `glm`. `new` stops at it at once (`dialog_pattern`, now set for Claude/glm), the task is `needs-input` with the line "glm first-run onboarding – finish it once in the window, F12 back to board", the owner is notified, the window stays, and once the screens are answered the ordinary start goes on by itself (folder trust, input, prompt; agentctl never answers a dialog). The theme line "❯ ✔ Dark mode" is not the input box any more (`ready_pattern` refuses `✔`/`✓` after the marker) and nothing is pasted while a startup dialog is shown. The banner "Auto mode is now Claude Code's default permission mode" and the warning "⚠ 1 MCP server needs authentication · run /mcp" (footer glyph `▸▸` too) are informational and never block readiness; an auto-mode selection prompt that waits for an answer is `needs-input`. / P95: pierwsze uruchomienie Claude Code (świeży `CLAUDE_CONFIG_DIR`, jaki ma wrapper `claude-glm`: wybór motywu, „Security notes … Press Enter to continue”, wybór logowania) nie jest już nieudanym startem dla `claude` i `glm`. `new` zatrzymuje się na nim od razu (`dialog_pattern`, teraz ustawiony dla Claude/glm), zadanie ma stan `needs-input` z linią „glm first-run onboarding – finish it once in the window, F12 back to board”, właściciel dostaje powiadomienie, okno zostaje, a po odpowiedzi na ekrany zwykły start toczy się dalej sam (zaufanie folderu, pole wpisywania, prompt; agentctl nigdy nie odpowiada na dialogi). Linia motywu „❯ ✔ Dark mode” nie jest już polem wpisywania (`ready_pattern` odrzuca `✔`/`✓` po znaczniku), a przy otwartym dialogu startowym nic nie jest wklejane. Baner „Auto mode is now Claude Code's default permission mode” i ostrzeżenie „⚠ 1 MCP server needs authentication · run /mcp” (także stopka ze znakiem `▸▸`) są informacyjne i nigdy nie blokują gotowości; pytanie wyboru trybu auto, które czeka na odpowiedź, to `needs-input`.

- P96: a start that did not reach the agent's input keeps its window open for diagnosis (new `start_failure.keep_window`, default `true`; `false` closes it as before) and saves the last ≈200 lines of the window in `<state_dir>/<task>/start-failure-screen.txt`; the failure line, the needs-attention hint, `queue_list` and `peek` name that file (with the window gone `peek` shows the capture). `queue_retry` closes the still-open failed window first and keeps the capture. A window that waits for the owner (folder trust, onboarding) is never closed. / P96: start, który nie dotarł do pola wpisywania agenta, zostawia okno otwarte do diagnozy (nowy `start_failure.keep_window`, domyślnie `true`; `false` zamyka je jak dotąd) i zapisuje ostatnie ≈200 linii okna w `<state_dir>/<task>/start-failure-screen.txt`; linia błędu, wskazówka needs-attention, `queue_list` i `peek` podają ten plik (gdy okna nie ma, `peek` pokazuje zapis). `queue_retry` najpierw zamyka jeszcze otwarte okno nieudanego startu i zachowuje zapis. Okno czekające na właściciela (zaufanie folderu, onboarding) nigdy nie jest zamykane.

- G3: `glm` tasks get `CLAUDE_CODE_AUTO_MODE_SERVER=0` in their task environment by default (`providers_config.glm.env`, overridable; `agents.glm.env` and the spec's `env` still win); `claude` tasks never get it and agentctl never writes it into `~/.claude/settings.json`. The Z.ai endpoint and token variables stay refused there. / G3: zadania `glm` dostają domyślnie `CLAUDE_CODE_AUTO_MODE_SERVER=0` w środowisku zadania (`providers_config.glm.env`, do nadpisania; `agents.glm.env` i `env` ze specyfikacji nadal wygrywają); zadania `claude` nigdy go nie dostają, a agentctl nie zapisuje go do `~/.claude/settings.json`. Zmienne endpointu i tokenu Z.ai są tam nadal odrzucane.

- G4: `doctor` warns when the glm Claude config directory has not completed onboarding (`hasCompletedOnboarding` in its `.claude.json`; the directory comes from `usage.glm_dir`, else the `CLAUDE_CONFIG_DIR` the wrapper script sets, else n/d) with the fix "run claude-glm once in a terminal". / G4: `doctor` ostrzega, gdy katalog konfiguracji Claude dla glm nie ukończył onboardingu (`hasCompletedOnboarding` w jego `.claude.json`; katalog z `usage.glm_dir`, inaczej z `CLAUDE_CONFIG_DIR` ustawianego przez skrypt wrappera, inaczej n/d) z poprawką „run claude-glm once in a terminal”.

## [0.20.0] - 2026-11-13

- New provider `glm` (Z.ai GLM Coding Plan): a parametrised variant of the Claude adapter started through the `claude-glm` wrapper (default `~/.local/bin/claude-glm`, overridable with `providers_config.glm.command`), which exports `ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic` and `ANTHROPIC_AUTH_TOKEN` from the macOS Keychain item `neon-city-zai` itself. Same hooks, skills, subagents, prompt delivery, report contract and folder-trust handling as Claude; models `glm-5.3` and `glm-5.3-flash` (validated list, `--model`), effort as for Claude. Isolation hard rule: agentctl never writes `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` or any Z.ai secret into `~/.claude/settings.json`, task settings, `TASK.md`, logs, the journal, benchmark records or the environment of `claude` tasks; `glm` tasks get only what the wrapper does (these variables are stripped from a glm spec's `env` with a preview warning, and redacted from captured output). / Nowy dostawca `glm` (Z.ai GLM Coding Plan): sparametryzowana wersja adaptera Claude uruchamiana przez wrapper `claude-glm` (domyślnie `~/.local/bin/claude-glm`, zmienialny przez `providers_config.glm.command`), który sam eksportuje `ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic` i `ANTHROPIC_AUTH_TOKEN` z elementu Keychain `neon-city-zai`. Te same hooki, skills, subagenty, dostarczanie promptu, kontrakt raportu i obsługa folder-trust co Claude; modele `glm-5.3` i `glm-5.3-flash` (zweryfikowana lista, `--model`), effort jak dla Claude. Twarda zasada izolacji: agentctl nigdy nie zapisuje `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` ani żadnego sekretu Z.ai do `~/.claude/settings.json`, ustawień zadania, `TASK.md`, logów, dziennika, rekordów benchmarku ani środowiska zadań `claude`; zadania `glm` dostają tylko to, co robi wrapper (zmienne te są usuwane z `env` specu glm z ostrzeżeniem w podglądzie i maskowane w przechwyconym wyjściu).

- GLM has its own limit key (`limits.glm`, default 2, never the Claude account limit), separate token accounting (status/board/events/stats/benchmark show provider `glm`), a glm column in `equivalents` and in the model matrix (`class:` mapping), and `usage.warn`/`usage.critical`/`usage.queue_hold` accept a `glm` key. Z.ai documents no quota endpoint or CLI quota output for the 5-hour and weekly windows, so the GLM plan is n/d and `usage.queue_hold` never holds glm. `doctor` checks `claude-glm` on PATH/executable and the Keychain item's existence (never the secret). / GLM ma własny klucz limitu (`limits.glm`, domyślnie 2, nigdy limit konta Claude), osobne rozliczanie tokenów (status/board/zdarzenia/statystyki/benchmark pokazują dostawcę `glm`), kolumnę glm w `equivalents` i w macierzy modeli (mapowanie `class:`), a `usage.warn`/`usage.critical`/`usage.queue_hold` przyjmują klucz `glm`. Z.ai nie udokumentowało endpointu ani wyjścia CLI z kwotą dla okien 5-godzinnego i tygodniowego, więc plan GLM to n/d, a `usage.queue_hold` nigdy nie wstrzymuje glm. `doctor` sprawdza `claude-glm` na PATH/wykonywalność i istnienie elementu Keychain (nigdy sekretu).

## [0.19.6] - 2026-11-13

- Hotfix release on top of 0.19.4: package and lockfile versions are 0.19.6. 0.19.5 was prepared on 2026-11-12 but never tagged; its fixes (P93, P92) ship in this release. / Wydanie poprawkowe na bazie 0.19.4: wersje pakietu i lockfile to 0.19.6. 0.19.5 przygotowano 2026-11-12, ale nigdy nie otagowano; jego poprawki (P93, P92) trafiają do tego wydania.

- P93b: with `agentctl watch` running, the MCP confirm of `unblock`, `queue_up`, `queue_rm`, `queue_retry`, `close`, `cancel`, `mark`, `hide`/`unhide`, `archive` and `cohort_*`, and every `send` (also `withdraw` and a confirmed `enter_only`), records a durable request under a short lock (`<config dir>/mcp-requests/`, never start.lock) and answers "Accepted: …" at once; the watcher checks the preview's scope again, applies it and records `mcp-applied`, or `mcp-failed` with the reason and a notification (a changed scope, a revoked permission or an error do nothing). The same token confirmed again records nothing twice. Previews stay lock-free: `unblock`/`queue up` read only the queue's dependencies (no capture of every window, no git); the `enter_only` preview takes no start.lock; a status of a record subset no longer captures every other window as an orphan. Without a watcher the confirm runs in place as before; `set_limits` stays synchronous (no shared lock). / P93b: przy działającym `agentctl watch` potwierdzenie MCP `unblock`, `queue_up`, `queue_rm`, `queue_retry`, `close`, `cancel`, `mark`, `hide`/`unhide`, `archive` i `cohort_*` oraz każdy `send` (także `withdraw` i potwierdzony `enter_only`) zapisuje trwałe zlecenie pod krótką blokadą (`<katalog configu>/mcp-requests/`, nigdy start.lock) i od razu odpowiada „Accepted: …”; watch ponownie sprawdza zakres podglądu, wykonuje zlecenie i zapisuje `mcp-applied` albo `mcp-failed` z przyczyną i powiadomieniem (zmieniony zakres, cofnięte uprawnienie lub błąd niczego nie robią). Ponowne potwierdzenie tym samym tokenem niczego nie dubluje. Podglądy nie biorą blokad: `unblock`/`queue up` czytają tylko zależności kolejki (bez przechwytywania wszystkich okien i bez git); podgląd `enter_only` nie bierze start.lock; status podzbioru rekordów nie przechwytuje już pozostałych okien jako sierot. Bez watch potwierdzenie działa na miejscu jak dotąd; `set_limits` pozostaje synchroniczne (bez wspólnej blokady).

- P94: `after` no longer blocks on a report whose first-line verdict is missing or unparsable while its author is alive or the report changed within `report.settle_s` (it waits: "raport X bez werdyktu – czeka, aż autor go dopisze"); only an explicit rejected verdict (FAIL, BLOCKED, NO-GO by default) or a missing verdict after the author was closed, cancelled or gone blocks. Dependents are evaluated again at every watch tick; a dependent blocked by a verdict that the corrected report now accepts is released by itself, with an `unblocked` (ODBLOKOWANE) event and a notification, before it starts. Queue views use the runner's clock. / P94: `after` nie blokuje już przy raporcie bez werdyktu w pierwszej linii (lub z niezrozumiałym), dopóki autor działa albo raport zmienił się w ciągu `report.settle_s` (czeka: „raport X bez werdyktu – czeka, aż autor go dopisze”); blokuje tylko jawnie odrzucony werdykt (domyślnie FAIL, BLOCKED, NO-GO) albo brak werdyktu po zamknięciu, anulowaniu lub zniknięciu autora. Zależne zadania są oceniane przy każdym ticku watch; zadanie zablokowane werdyktem, który poprawiony raport teraz akceptuje, zwalnia się samo, ze zdarzeniem `unblocked` (ODBLOKOWANE) i powiadomieniem, przed startem. Widoki kolejki używają zegara runnera.

- QH: `usage.queue_hold` is settable from MCP: `set_limits` takes `queue_hold` (a whole percentage 1–100 for every active provider, `"off"`, or per provider `{claude: 90, codex: "off"}`) and writes config.yaml with its comments and a `.bak`, like the limits; `agentctl limits set queue_hold=90 | queue_hold=off | queue_hold.codex=85` does the same. A running watch applies it at its next tick without a restart, also after a hand edit (config.yaml is reloaded when its mtime/size changes; the journal says `queue_hold: … → …` once). `limits` (HOLD column, `queue_hold=` in MCP), `capacity`, `config_show` (first key) and the board's plan lines show the hold in force; `queue_list` shows held tasks. One tool rather than a new `set_queue_hold`: the same file, editor, preview and `mcp.allow` entry. / QH: `usage.queue_hold` da się ustawić z MCP: `set_limits` przyjmuje `queue_hold` (cały procent 1–100 dla każdego aktywnego dostawcy, `"off"` albo na dostawcę `{claude: 90, codex: "off"}`) i zapisuje config.yaml z komentarzami i kopią `.bak`, jak limity; `agentctl limits set queue_hold=90 | queue_hold=off | queue_hold.codex=85` robi to samo. Działający watch stosuje je przy najbliższym ticku bez restartu, także po ręcznej edycji (config.yaml jest wczytywany ponownie po zmianie mtime/rozmiaru; dziennik raz zapisuje `queue_hold: … → …`). `limits` (kolumna HOLD, `queue_hold=` w MCP), `capacity`, `config_show` (pierwszy klucz) i wiersze planów na boardzie pokazują obowiązujące wstrzymanie; `queue_list` pokazuje wstrzymane zadania. Jedno narzędzie zamiast nowego `set_queue_hold`: ten sam plik, edytor, podgląd i wpis `mcp.allow`.

- Release check: the live NC workflow lets the watcher's half validate an accepted MCP `queue` spec before it reads `queue_list` (P93 follow-up, test only). / Kontrola wydania: test na żywo NC workflow wykonuje część watch, która sprawdza przyjętą specyfikację MCP `queue`, zanim odczyta `queue_list` (uzupełnienie P93, tylko test).

- P93: MCP `queue`/`new` confirm records the accepted spec (status `accepted`, short accept lock, no re-plan, no start.lock) and answers within the 8 s budget on a loaded host; the watcher validates accepted specs at its next tick and queues/starts them, a refused one is `failed` with its reason, an event and a notification (`queue_retry` validates again). Previews plan once, with no git network, git status, worker measurement or worktree walk. / P93: potwierdzenie MCP `queue`/`new` zapisuje przyjętą specyfikację (status `accepted`, krótka blokada przyjęcia, bez ponownego planowania i bez start.lock) i odpowiada w ramach 8 s także na obciążonym komputerze; watch sprawdza przyjęte specyfikacje przy najbliższym ticku i je kolejkuje/uruchamia, odrzucona ma status `failed` z przyczyną, zdarzeniem i powiadomieniem (`queue_retry` sprawdza ponownie). Podglądy planują raz, bez sieci git, git status, pomiarów w workerach i przechodzenia worktree.

- P92: Kimi takes the first prompt on its start screen: paste into a settled, whole composer, `C-m` once the composer and the lines above it hold still (footer tips may rotate); an unsettled paste waits for a later watch pass instead of the owner; `new` waits for a structural Kimi composer. / P92: Kimi przyjmuje pierwszy prompt na ekranie startowym: wklejenie do ustabilizowanego, pełnego pola, `C-m`, gdy pole i wiersze nad nim się nie zmieniają (podpowiedzi w stopce mogą się zmieniać); nieustabilizowane wklejenie czeka na kolejny przebieg watch zamiast na właściciela; `new` czeka na pełną ramkę pola Kimi.

## [0.19.4] - 2026-11-12

- P85: MCP doctor reuses one inventory snapshot and cached sizes, skipping detailed report/link probes while preserving active wiring warnings; doctor --timings identifies diagnostic section wall times. / P85: MCP doctor używa jednego indeksu i zapisanych rozmiarów, pomijając szczegółowe kontrole raportów/linków i zachowując ostrzeżenia o aktywnych callbackach; doctor --timings podaje czas sekcji diagnostycznych.

- P89: after requires PASS/PASS with findings/PARTIAL/GO on the first report line; rejected/missing verdicts hold tasks and notify. after_verdict overrides, queue up/unblock release manually. Spec example includes a real first-repo link. / P89: after wymaga PASS/PASS with findings/PARTIAL/GO w pierwszej linii raportu; inne/brak werdyktu wstrzymują zadania i powiadamiają. after_verdict nadpisuje listę, queue up/unblock zwalniają ręcznie. Przykład spec zawiera link dla pierwszego repo.

- P90: busy Codex follow-ups wait durably until confirmed idle/turn end, including windows with existing reports; send returns queued_until_turn_end with message_id, status/board/events expose pending messages and withdraw remains available. Claude/Kimi unchanged. / P90: follow-upy do pracującego Codexa czekają trwale na potwierdzoną bezczynność/koniec tury; send zwraca queued_until_turn_end i message_id, status/board/events pokazują kolejkę, withdraw działa. Claude/Kimi bez zmian.

- P91: pending/withdrawn messages and closed tasks no longer hide existing reports; get_report returns a message warning, withdraw/close clear stale freshness markers. / P91: wiadomości oczekujące i wycofane oraz zamknięte zadania nie ukrywają raportów; get_report zwraca ostrzeżenie, withdraw/close usuwają nieaktualne znaczniki.

- Review follow-ups: a spec with `after_verdict` but no `after` is rejected with a clear error; `close` writes one journal entry per message it drops (queued and unsent); a test documents that a queued Codex item without waitForTurnEnd is released by a single idle capture (unchanged, noted). / Poprawki z przeglądu: spec z `after_verdict` bez `after` jest odrzucana z czytelnym błędem; `close` zapisuje po jednym wpisie dziennika na każdą odrzuconą wiadomość (w kolejce i niewysłaną); test dokumentuje, że element kolejki Codexa bez waitForTurnEnd jest zwalniany jednym odczytem bezczynności (bez zmiany, odnotowane).

- Regression suite: `tests/regression/catalog.ts` and `CATALOG.md` list every known fixed bug of 0.18.x and 0.19.x (bug ID, symptom, deterministic scenario, fixed-in version, measured pre-fix proof against the previous release); `npm run regression` runs them and is a step of every `npm run gate` tier, so a returning bug fails the build. AGENTS.md requires a scenario and a catalog entry with every future bug fix. / Zestaw regresji: `tests/regression/catalog.ts` i `CATALOG.md` wymieniają każdy znany naprawiony błąd z 0.18.x i 0.19.x (identyfikator, objaw, deterministyczny scenariusz, wersja naprawy, zmierzony dowód na poprzednim wydaniu); `npm run regression` uruchamia je i jest krokiem każdego poziomu `npm run gate`, więc powracający błąd przerywa build. AGENTS.md wymaga scenariusza i wpisu w katalogu przy każdej przyszłej poprawce.

- Known: the release-gate scenario `live-hotfix-0173-p` failed on 11.11 (Codex Enter took 9.8 s against an 8 s window; watcher-ready retry). The owner waived it for this hotfix; timing work is postponed. / Znane: scenariusz bramki wydania `live-hotfix-0173-p` nie przeszedł 11.11 (Enter w Codexie trwał 9,8 s przy oknie 8 s; ponowienie gotowości watchera). Właściciel zwolnił go dla tej poprawki; prace nad czasami odłożono.

## [0.19.3] - 2026-11-10

- P83: complete write-preview latency fixes; package/lockfile 0.19.3 supersedes the unpublished 0.19.2 candidate. / P83: domknięcie poprawki czasu podglądów zapisu; pakiet i lockfile 0.19.3 zastępują nieopublikowanego kandydata 0.19.2.

- Doctor: `--timings` includes a dry close preview (<2000 ms) without closing tasks or issuing confirmation tokens. / Doctor: `--timings` obejmuje próbny podgląd close (<2000 ms) bez zamykania zadań i tworzenia tokenów potwierdzenia.

- P83 write previews: header-only inventories, selected-task report inspection and cached close/cancel/mark history; close leaves worktree cleanup to watch and shows only aged watch size samples. MCP GC never measures or runs git status; recursive cache directories stay for CLI GC, and git checks cleanliness on removal. Retry registration leaves tracked-file scans to the worker. / Podglądy zapisu P83: indeksy z nagłówków, raporty tylko wybranych zadań i zapisane obserwacje historii close/cancel/mark; close zostawia sprzątanie watch i pokazuje wyłącznie pomiary watch z wiekiem. GC w MCP nie mierzy ani nie uruchamia git status; katalogi cache zostają dla GC w CLI, a git sprawdza czystość przy usunięciu. Kontrolę plików śledzonych przy ponowieniu wykonuje worker.

- Live scripts: wider render/delivery/spawn windows for loaded hosts; live-kimi runs the wire-mode checks under a watcher because read paths no longer poll provider wires (watch owns event recording). / Skrypty live: szersze okna renderowania/dostarczania/startu na obciążone hosty; live-kimi sprawdza tryby wire pod watcherem, bo ścieżki odczytu nie odpytują już magistrali dostawców (zapis zdarzeń należy do watch).

- Read-budget regression test: skipped under the gate (niced processes — read-contracts carries the deterministic proof there) and on loaded hosts via a `node --version` probe; budgets are tripwires against the pre-fix walks (status 3 s, queue list 2 s, MCP 5 s), while `doctor --timings` keeps the tight PASS/WARN budgets for production diagnosis. / Test regresji czasu odczytu: pomijany pod gate (procesy z nice — deterministyczny dowód niesie read-contracts) i na obciążonych hostach przez sondę `node --version`; progi są bezpiecznikami przeciw dawnej regresji (status 3 s, kolejka 2 s, MCP 5 s); ciasne progi PASS/WARN do diagnostyki produkcji zostają w `doctor --timings`.

## [0.19.2] - 2026-11-09

- Hotfix release: package and lockfile versions are 0.19.2; restores fast read paths on large homes (P83 read-path regression), numeric-string MCP limits (P84/P79) and token-only two-phase confirms (P77). / Wydanie poprawkowe: wersje pakietu i lockfile to 0.19.2; przywraca szybkie odczyty na dużych katalogach (regresja ścieżek odczytu P83), liczby jako tekst w limitach MCP (P84/P79) i potwierdzenia dwuetapowe samym tokenem (P77).

- P83 follow-up: bound archived/direct queue-author lookups, reuse immutable task-header parses, retain ready-slot hints and keep board queue/cohort labels visible alongside disk reading age. Legacy read tests now seed watch samples explicitly. / Uzupełnienie P83: ograniczone odczyty autorów z archiwum i zadań bezpośrednich, współdzielone niemutowalne wyniki parsowania nagłówków, zachowane podpowiedzi gotowych okien i widoczne etykiety kolejki/kohorty obok wieku pomiaru dysku. Starsze testy odczytu jawnie przygotowują pomiary watch.

- Doctor --timings prints wall times and PASS/WARN read budgets for status, queue list, events and a dry queue preview without registering work. / Doctor --timings pokazuje czasy i progi PASS/WARN dla statusu, listy kolejki, zdarzeń i podglądu kolejki bez rejestrowania zadania.

- Read-budget regression test: 400 mixed task records, reports up to 500 KB, 300,000 worktree files; cold CLI and MCP timings are asserted. MCP and queue previews use cached provider capacity instead of synchronous refresh. / Test regresji czasu odczytu: 400 zadań w różnych stanach, raporty do 500 KB i 300 000 plików worktree; sprawdzane są zimne starty CLI oraz MCP. Podglądy MCP i kolejki używają zapisanej dostępności dostawców zamiast odświeżania jej w wywołaniu.

- P77: every two-phase preview_token tool accepts confirm with the token alone, restoring its validated preview arguments; preview fields remain mandatory on new previews. / P77: każde narzędzie dwuetapowe z preview_token przyjmuje potwierdzenie samym tokenem i odtwarza sprawdzone argumenty; nowy podgląd nadal wymaga swoich pól.

- P84/P79: MCP set_limits accepts numeric strings as well as integers and "off", including optional providers. / P84/P79: MCP set_limits przyjmuje liczby zapisane jako tekst, liczby całkowite i "off", również dla opcjonalnych dostawców.

- P83: CLI/MCP reads use watch-cached worktree sizes with reading age, never start filesystem walks or implicit GC estimates; queue listing reads only named dependencies. GC publishes its own removal accounting. / P83: odczyty CLI/MCP korzystają z rozmiarów zapisanych przez watch wraz z wiekiem pomiaru, bez skanowania worktree i automatycznych wycen GC; kolejka czyta tylko wskazane zależności. GC publikuje własne rozliczenie usuniętych danych.

- RC: nc-workflow checks the needYou decision reminder before the whole-file get_report marks the author pulled; P71 omits pulled tasks' outputs from attention summaries. / RC: nc-workflow sprawdza przypomnienie o decyzji w needYou przed pełnym get_report, który oznacza autora jako pobranego; P71 pomija wyniki pobranych zadań w podsumowaniach.

- RC: live-economy expects the unrated count once per client session (P71) and checks the after-pull reminder on a fresh client session; the manager session had already consumed its one show. / RC: live-economy oczekuje licznika bez oceny raz na sesję klienta (P71) i sprawdza przypomnienie po pobraniu na świeżej sesji klienta; sesja managera już zużyła swoje jedno pokazanie.

## [0.19.1] - 2026-11-08

- Release integration: package and lockfile versions are 0.19.1; includes P65-b, P70, P71, P72, P73-a, L1, doctor and documentation fixes below. P59 tracking: the supplied branches/reports contain no mapping for this identifier; no additional P59 behavior is claimed. / Integracja wydania: wersje pakietu i lockfile to 0.19.1; obejmuje poniższe poprawki P65-b, P70, P71, P72, P73-a, L1, doctor i dokumentacji. Identyfikator P59 nie ma mapowania w dostarczonych gałęziach/raportach; nie deklarujemy dodatkowej zmiany zachowania P59.

- L1 review blocker: publish a nonempty lock directory atomically and recheck displaced live owners before entering; waiters can complete rollback after a prechecked contender withdraws. / Bloker przeglądu L1: publikacja niepustej kłódki jest atomowa i ponownie sprawdza przesuniętych żywych właścicieli; oczekujący kończą cofanie po wycofaniu rywala.

- F1: automatic .cache cleanup requires a current turn-end covering the report and skips worktrees shared by other open tasks. / Automatyczne sprzątanie .cache wymaga zakończenia bieżącej tury obejmującego raport i pomija worktree innych otwartych zadań.

- doctor: the tested Kimi version is 2.5.2 (production ran Kimi 2.5.2 tasks successfully since 07.11); only newer versions warn. / doctor: przetestowana wersja Kimi to 2.5.2 (produkcja z powodzeniem robiła zadania na Kimi 2.5.2 od 07.11); ostrzegają dopiero nowsze wersje.

- docs: `send` no longer claims that an open Codex question always blocks pasting — only the open question of a WAITING agent does (the message stays in the FIFO); a collapsed asynchronous question of a working Codex blocks nothing since 0.19 (P65). / docs: `send` nie twierdzi już, że otwarte pytanie Codexa zawsze blokuje wklejanie — blokuje je tylko otwarte pytanie CZEKAJĄCEGO agenta (wiadomość zostaje w FIFO); zwinięte asynchroniczne pytanie pracującego Codexa niczego nie blokuje od 0.19 (P65).

- L1 (gate lock): reclamation verifies ownership again after the rename and rolls a displaced lock back when its owner is live (published or revived since the verified read), and a contender never takes the freed lock path while a live-owned tombstone of that lock exists — a third gate entering mid-reclaim can no longer own the public lock while the displaced live owner sits in a tombstone. / L1 (kłódka gate): przejęcie weryfikuje właściciela ponownie po rename i cofa przesuniętą kłódkę, gdy jej właściciel żyje (opublikował się albo pid ożył od odczytu), a rywal nigdy nie zajmuje zwolnionej ścieżki, póki istnieje tombstone tej kłódki z żywym właścicielem — trzeci gate wchodzący w trakcie przejęcia nie może już mieć kłódki, gdy żywy właściciel siedzi w tombstone.

- P65-b: `peek` of a Codex task with a collapsed question ("? N questions · … to answer") names the question text — from the session log or from the expanded view the captured scrollback still holds; no key is ever sent to the agent. / P65-b: `peek` zadania Codexa ze zwiniętym pytaniem („? N questions · … to answer") podaje treść pytania — z logu sesji albo z rozwiniętego widoku, który wciąż jest w pobranym scrollbacku; do agenta nie idzie żaden klawisz.

- P70: a review's verdict is the first line of its report (`Werdykt: GO|GO-WITH-CHANGES|NO-GO`; PASS / PASS with findings / FAIL accepted) in events, status, get_report and pull_ready — a declared `outputs.verdict` no longer overrides it (POP-E1-REVIEW said NO-GO on the first line and PASS in the block); a disagreement raises a needs-attention event "inconsistent verdict: first line X, outputs Y" and both values are shown. The review report protocol now reads `verdict: GO|GO-WITH-CHANGES|NO-GO` (mapped GO = PASS, GO-WITH-CHANGES = PARTIAL, NO-GO = FAIL). / P70: werdykt przeglądu to pierwsza linia jego raportu (`Werdykt: GO|GO-WITH-CHANGES|NO-GO`; akceptowane też PASS / PASS with findings / FAIL) w zdarzeniach, statusie, get_report i pull_ready — zadeklarowany `outputs.verdict` nie przykrywa jej już (POP-E1-REVIEW miał NO-GO w pierwszej linii i PASS w bloku); niezgodność zgłasza zdarzenie needs-attention „inconsistent verdict: first line X, outputs Y” i pokazuje obie wartości. Protokół raportu przeglądu brzmi teraz `verdict: GO|GO-WITH-CHANGES|NO-GO` (mapowanie GO = PASS, GO-WITH-CHANGES = PARTIAL, NO-GO = FAIL).
- P73-a compatibility: omit zero-byte cleanup totals so existing close notices stay concise. / Pomijanie zerowych sum sprzątania zachowuje zwięzłe komunikaty close.

- P73-a: agentctl safely removes task worktree .cache after explicit settled report-end for every provider; global report.clean_worktree_cache opts out; close/GC retain freed-byte totals. / Agentctl bezpiecznie usuwa .cache worktree po ustabilizowaniu jawnego końca raportu dla każdego providera; globalne report.clean_worktree_cache wyłącza sprzątanie, a close/GC pokazują zwolnione bajty.

- P72: reuse spec repository worktree placeholders for backend links; warn on missing or base-stale targets in previews/doctor. Queue accepts targets created by its own task. / Linki backendu korzystają z worktree repozytoriów specyfikacji; podglądy i doctor ostrzegają o brakujących i starszych celach. Kolejka akceptuje cele tworzone przez zadanie.

- P71: attention summaries omit closed/pulled outputs; show unrated count once per client session. / Podsumowanie pomija wyniki zamkniętych/pobranych zadań; licznik bez oceny pokazuje raz na sesję klienta.

## [0.19.0] - 2026-11-08

- RC: live-questions raises the collapsed Codex question on an idle agent via an explicit trigger (P65: a working Codex's collapsed question is no wait), and the answer-clearing check polls instead of a fixed sleep. / RC: live-questions pokazuje zwinięte pytanie Codexa na bezczynnym agencie przez jawną komendę (P65: zwinięte pytanie pracującego Codexa nie jest oczekiwaniem), a sprawdzenie odpowiedzi odpytuje zamiast sztywnego sleep.

- RC: nc-workflow waits for the cohort records to close before the cohort tick; under gate load the MCP close confirm can return a budget partial while the close still applies. / RC: nc-workflow czeka na zamknięcie rekordów kohorty przed tickiem kohorty; pod obciążeniem gate potwierdzenie close przez MCP może zwrócić wynik częściowy, gdy zamknięcie jeszcze trwa.

- RC: live-p28b's fixture report carries the report-end sentinel; 0.19 requires it for attempt-scoped readiness. / RC: raport fixture w live-p28b ma znacznik końca raportu; 0.19 wymaga go dla gotowości wiązanej z attemptem.

- RC: live-p15-send's Codex question scenario shows a waiting Codex (no Working line); a collapsed question of a working Codex blocks nothing since P65. / RC: scenariusz pytania Codexa w live-p15-send pokazuje czekającego Codexa (bez linii Working); zwinięte pytanie pracującego Codexa niczego nie blokuje od P65.

- RC: nc-workflow author pins the versioned claude-sonnet-5-5 so the automatic review translates to Codex through the matrix table. / RC: autor w nc-workflow używa wersjonowanego claude-sonnet-5-5, aby automatyczny przegląd tłumaczył się na Codex przez tabelę z macierzy.

- RC: live delivery scenarios (hotfix-0173-fix, hotfix-0173-p, p15-send) use codex effort medium; 0.19 refuses codex low (b854731 effort policy). / RC: scenariusze live dostarczania (hotfix-0173-fix, hotfix-0173-p, p15-send) używają dla codex effort medium; 0.19 odrzuca low dla codex (polityka effort z b854731).

- RC: live scenarios port the 0.18.2 RC3 fixes (watcher-mediated start in hotfix-0173/-p, in-place CLI new in nc-workflow, watcher and async polling in production-0174, tmux-lost hint in resume); the 0.19 line forked before them. / RC: scenariusze live przenoszą poprawki RC3 z 0.18.2 (start przez watchera w hotfix-0173/-p, start CLI na miejscu w nc-workflow, watcher i asynchroniczne odpytywanie w production-0174, wskazówka tmux-lost w resume); linia 0.19 rozwidliła się przed nimi.

- RC: live-economy ports the 0.18.2 RC fixes RC2-1 (7-hex SHA fixture) and RC2-2 (lost window is needs-attention with tmuxLost, not dead); the 0.19 line forked before them. / RC: live-economy przenosi poprawki RC 0.18.2: RC2-1 (SHA z 7 znaków hex w fixture) i RC2-2 (utracone okno to needs-attention z tmuxLost, nie dead); linia 0.19 rozwidliła się przed nimi.

- RC: live provider cases pin the versioned claude-sonnet-5-5 of the model matrix; the 0.18 alias sonnet has no built-in equivalent since the matrix table. / RC: scenariusze live providerów używają wersjonowanego claude-sonnet-5-5 z macierzy modeli; alias sonnet z 0.18 nie ma wbudowanego odpowiednika od czasu tabeli z macierzy.

- RC: gate pack ignores trailing npm notices (update available) after the JSON and disables the update notifier for the pack call. / RC: gate pack pomija końcowe powiadomienia npm (dostępna aktualizacja) za JSON-em i wyłącza powiadamianie o aktualizacjach dla wywołania pack.

- B1 follow-up: a fresh boxed Kimi composer below an old menu makes it history; answer refuses without sending a key. / Uzupełnienie B1: świeży edytor Kimi w ramce pod starym menu oznacza historię; answer odmawia bez wysyłania klawisza.

Includes the 0.18.3 baseline plus P42, P51, P52, P54, the P55 feasibility outcome, and P60–P69. / Obejmuje bazę 0.18.3 oraz P42, P51, P52, P54, wynik wykonalności P55 i P60–P69.

- Integration: gate accepts the npm forwarding separator in `npm run gate -- full -- --node26-only`. / Integracja: gate przyjmuje separator npm w `npm run gate -- full -- --node26-only`.

- R1 follow-up: camelCase secret matching preserves authorizationAuthor and other author metadata. / Uzupełnienie R1: dopasowanie sekretów camelCase zachowuje authorizationAuthor i pozostałe metadane autorów.

- Integration B2: gate clean resolves dangling-link ancestors and sandbox sockets before any deletion or tmux stop; redirected sockets refuse the whole cleanup. / Integracja B2: gate clean sprawdza przodków wiszących linków i sockety przed usuwaniem lub zatrzymaniem tmux; przekierowany socket przerywa całe sprzątanie.

- Integration B1: answer tokens are single-use, expire with preview.ttl_s and bind the complete frame and task/window identity; changed commands require a fresh preview. / Integracja B1: tokeny answer są jednorazowe, wygasają według preview.ttl_s i wiążą całą ramkę oraz tożsamość zadania/okna; zmiana polecenia wymaga nowego podglądu.

- Review R2: queue/new confirmation replay, registration and durable receipts share start.lock across MCP processes. / Przegląd R2: ponowienia potwierdzeń queue/new, rejestracja i trwałe potwierdzenia używają start.lock między procesami MCP.

- Review R1: restore camelCase credential and passwd masking in diagnostics, assignments and URL queries. / Przegląd R1: przywrócono maskowanie sekretów camelCase i passwd w diagnostyce, przypisaniach i parametrach URL.

- P52 follow-up: report alerts dedupe by attempt, allowing a completed new attempt even inside the old 90-second cross-source window. / Powiadomienia raportów są deduplikowane według próby; nowa zakończona próba jest ogłaszana także w dawnym 90-sekundowym oknie między źródłami.

- P62 follow-up: partial responses put fresh queue registrations before cached content, so output limits cannot hide new orders; queued/starting status overrides older task rows. / Wynik częściowy umieszcza świeże rejestracje przed treścią z cache, aby limit odpowiedzi nie ukrywał nowych zleceń; stan kolejki ma pierwszeństwo nad starszym wierszem zadania.

- P62 follow-up: cloned worker/probe contexts preserve a single tmux socket scope; CLI/watch runner calls retain their original scheduling outside MCP requests. / Konteksty workera i sond zachowują pojedynczy wybór socketu tmux; wywołania CLI/watch poza MCP zachowują dotychczasowe planowanie.

- P62: bound all MCP responses to 8 seconds with explicit partial results; durable queue/new token receipts prevent duplicate orders, status exposes registrations, provider reads avoid watcher polling locks, and GC sizes refresh in the background. / Odpowiedzi MCP mają budżet 8 sekund i jawny wynik częściowy; trwałe potwierdzenia tokenów queue/new chronią przed podwójnymi zleceniami, status pokazuje rejestracje, odczyty nie czekają na polling watch, a rozmiary GC odświeżają się w tle.

- P52: publish report/results once per completed attempt; repeated report edits and duplicate decisions/actions stay quiet. / Raport i wyniki są ogłaszane raz na zakończoną próbę; kolejne edycje oraz powtórzone decyzje i akcje nie mnożą wpisów.

- P51: limit notifications and events list all configured providers, including unchanged optional providers. / Powiadomienia i zdarzenia limitów wymieniają wszystkich skonfigurowanych dostawców, także opcjonalnych bez zmiany limitu.

- P67: mask recognised credentials without replacing short substrings, ordinary field names or task IDs. / Maskowanie rozpoznanych sekretów nie uszkadza krótkich fragmentów tekstu, zwykłych nazw pól ani identyfikatorów zadań.
- P55: Kimi Code CLI 2.5.2 has no parent-directory trust and no trusted-roots list (trust records are exact workspace paths in `~/.kimi-code/workspace-trust`, matched by the exact canonical path only; the documented escapes — `[workspace] require_trust = false` and `KIMI_CODE_TRUST_WORKSPACE=1` — are off-limits: agentctl never edits the Kimi config and never answers the trust dialog). The trust wait is cheaper instead: one desktop notification per task (durable in `<state_dir>/<task>/trust-notified.json`; a re-entry or a watch restart does not notify again), the board row of a task waiting for trust jumps to the top (its cohort leads the groups), and Enter on it switches to the window with the dialog. / P55: Kimi Code CLI 2.5.2 nie ma zaufania do katalogu nadrzędnego ani listy zaufanych korzeni (rekordy zaufania to dokładne ścieżki workspace w `~/.kimi-code/workspace-trust`, dopasowywane tylko po dokładnej kanonicznej ścieżce; udokumentowane obejścia — `[workspace] require_trust = false` i `KIMI_CODE_TRUST_WORKSPACE=1` — są niedozwolone: agentctl nigdy nie edytuje konfiguracji Kimi i nigdy nie odpowiada na dialog zaufania). Zamiast tego czekanie jest tańsze: jedno powiadomienie na pulpit na zadanie (trwałe w `<state_dir>/<task>/trust-notified.json`; powrót do stanu ani restart watcha nie powiadamia ponownie), wiersz zadania czekającego na trust skacze na górę boardu (jego kohorta prowadzi grupy), a Enter na nim przełącza do okna z dialogiem.

- P54: `npm run gate -- clean` is the only permitted cache cleanup (agents never run `rm`/`rm -rf`, which Kimi's dangerous-command guard stops): it removes only what the gate itself created inside `$AGENTCTL_LIVE_CACHE` (`gate-work-*`, `live-*` sandboxes with their npm caches/prefixes/tmp; leftover sandbox tmux servers are stopped first), keeps logs and `gate-results`, refuses any path outside the cache root and symlinks escaping it, and prints the before/after size. / P54: `npm run gate -- clean` to jedyny dozwolony porządek cache (agenci nigdy nie uruchamiają `rm`/`rm -rf`, który zatrzymuje strażnik niebezpiecznych poleceń Kimi): usuwa tylko to, co bramka sama utworzyła w `$AGENTCTL_LIVE_CACHE` (`gate-work-*`, piaskownice `live-*` z ich cache npm/prefix/tmp; wcześniej zatrzymuje pozostałe serwery tmux piaskownic), zachowuje logi i `gate-results`, odmawia ścieżek poza korzeniem cache i symlinków z niego uciekających oraz wypisuje rozmiar przed/po.
- P42: a task that already has a window (e.g. its start waits on the trust dialog or a menu) no longer shows twice on the board — the queue row "… starting" is gone, the task has only its row, and Enter on any row of it opens the window. / P42: zadanie, które ma już okno (np. jego start czeka na dialog zaufania albo menu), nie pokazuje się już dwa razy na planszy — wiersz kolejki „… starting” znika, zadanie ma tylko swój wiersz, a Enter na dowolnym jego wierszu otwiera okno.

- P63: new `answer` operation (CLI `agentctl answer TASK N [--confirm TOKEN]` and MCP `answer`, its own `mcp.allow` entry): chooses a numbered option of the menu the agent shows in its current frame (e.g. Kimi "Run this command? 1. Approve once …") — a `send` of "1" queued as a message instead of answering (FACADE-S34-REVIEW). Preview names the options and the question and presses nothing; only `--confirm`/`confirm: true` with the token sends the digit, and only while the menu is unchanged. `status` lists the options of a needs-input menu (`menuOptions`). / P63: nowa operacja `answer` (CLI `agentctl answer TASK N [--confirm TOKEN]` i MCP `answer`, własny wpis `mcp.allow`): wybiera numerowaną opcję menu widocznego w bieżącej ramce agenta (np. Kimi „Run this command? 1. Approve once …”) — `send` „1” trafiał do kolejki jako wiadomość zamiast odpowiedzieć na menu (FACADE-S34-REVIEW). Podgląd pokazuje opcje i pytanie i nie naciska nic; dopiero `--confirm`/`confirm: true` z tokenem wysyła cyfrę, i tylko gdy menu jest niezmienione. `status` pokazuje opcje menu needs-input (`menuOptions`).

- P65: a collapsed Codex question ("? N question · … to answer", request_user_input_async) while the agent works is no longer needs-input — the agent goes on and may finish without an answer (DEV-MARK-1 finished PASS); the collapsed footer of an idle agent still counts as needs-input, and a real question names its text (from the session log or the expanded view) in status, peek and notifications. / P65: zwinięte pytanie Codexa („? N question · … to answer”, request_user_input_async) podczas pracy agenta nie jest już needs-input — agent pracuje dalej i może skończyć bez odpowiedzi (DEV-MARK-1 zakończył PASS); zwinięta stopka bezczynnego agenta nadal daje needs-input, a prawdziwe pytanie pokazuje swój tekst (z logu sesji albo rozwiniętego widoku) w status, peek i powiadomieniach.

- P64: a message queued in a working Codex (shown as "↳ …" above the composer) is recognised as queued-in-agent and stays pending as long as it is visible — no more false needs-attention "Prompt delivery not confirmed" while a long turn runs; the session transcript or the hook confirms the delivery when the turn takes the message. / P64: wiadomość w kolejce pracującego Codexa (widać ją jako „↳ …” nad polem wpisywania) jest rozpoznawana jako kolejka agenta i pozostaje oczekująca, póki jest widoczna — koniec fałszywego alarmu „Prompt delivery not confirmed” podczas długiej tury; transkrypt sesji albo hook potwierdza dostarczenie, gdy tura podejmie wiadomość.
- Model matrix: `data/model-matrix.yaml` is the one source of truth mapping each task class (`report`, `simple`, `smoke`, `feature`, `bugfix`, `review`, `merge`, `hard`, `sim`, `visual`, `visual-compare`, `design`, `creative`, `escalate`) to the per-provider model/effort. The default `equivalents` table, the provider tier lists and the Kimi doctor line are derived from it (`npm run gen:matrix` regenerates `src/core/model-matrix.ts`), and a test fails when the shipped defaults and the matrix disagree. The default Claude entries are now full model IDs (`claude-sonnet-5-5`, …), Codex strong is `gpt-6.1-sol/high`, and `gpt-6-astra` no longer appears in the defaults (P61). / Macierz modeli: `data/model-matrix.yaml` jest jedynym źródłem prawdy przypisującym każdej klasie zadania (`report`, `simple`, `smoke`, `feature`, `bugfix`, `review`, `merge`, `hard`, `sim`, `visual`, `visual-compare`, `design`, `creative`, `escalate`) model/effort każdego dostawcy. Domyślna tabela `equivalents`, listy poziomów dostawców i linia doctor Kimi są z niej wyprowadzane (`npm run gen:matrix` odtwarza `src/core/model-matrix.ts`), a test pada, gdy dostarczone domyślne i macierz się rozjeżdżają. Domyślne wpisy Claude to teraz pełne ID modeli (`claude-sonnet-5-5`, …), mocny Codex to `gpt-6.1-sol/high`, a `gpt-6-astra` nie występuje już w domyślnych (P61).

- Spec key `class:` (P60): with `class` and `agent`, the model and effort come from the matrix, before configured defaults; an explicit `model`/`effort` wins, with a preview warning when it contradicts the matrix; an unknown class is an error listing the classes; a class with `none` for the agent (`creative` on Kimi) is an error; the explicit-only classes (`visual`, `escalate`) may dispatch the restricted models. / Klucz speca `class:` (P60): z `class` i `agent` model i effort pochodzą z macierzy, przed konfigurowanymi domyślnymi; jawne `model`/`effort` wygrywa, z ostrzeżeniem w podglądzie, gdy jest sprzeczne z macierzą; nieznana klasa to błąd wymieniający klasy; klasa z `none` dla agenta (`creative` dla Kimi) to błąd; klasy explicit-only (`visual`, `escalate`) mogą dyspozytować modele objęte ograniczeniem.

- Preview validation: an unknown Kimi model ID is refused (a typo silently fell back to K2.8 Preview), as are Kimi `*-highspeed` models, effort `off`/`none` for Kimi and Codex effort `low`; `k3.1-pro*` and `gpt-6-astra` run only with an explicit `model:` or an explicit-only class, never from configured defaults or an equivalents translation. / Walidacja w podglądzie: nieznany ID modelu Kimi jest odrzucany (literówka po cichu wracała do K2.8 Preview), podobnie modele Kimi `*-highspeed`, effort `off`/`none` dla Kimi i effort `low` dla Codexa; `k3.1-pro*` i `gpt-6-astra` działają tylko z jawnym `model:` albo klasą explicit-only, nigdy z konfigurowanych domyślnych ani z tłumaczenia equivalents.

- `review_of` accepts a list (P66): every listed author is validated (cross-review rule, no-record error), the window-guard isolation invariant covers each of them, and the preview warns when the reviewer's provider equals the author's provider of any reviewed task. / `review_of` przyjmuje listę (P66): każdy wymieniony autor jest walidowany (zasada cross-review, błąd braku rekordu), niezmiennik izolacji strażnika okien obejmuje każdego z nich, a podgląd ostrzega, gdy dostawca recenzenta jest taki sam jak dostawca autora któregokolwiek przeglądanego zadania.
- P69: after `gc --apply` the disk is re-measured at once and the journal records "gc freed X GiB, free now Y", so the board and status no longer keep showing the pre-gc reading for minutes; a reading older than 10 minutes now shows its age next to the number ("(last reading, 47 min old)"). / P69: po `gc --apply` dysk jest mierzony od razu, a dziennik zapisuje „gc freed X GiB, free now Y", więc board i status nie pokazują już minutami odczytu sprzed gc; odczyt starszy niż 10 minut pokazuje swój wiek przy liczbie („(last reading, 47 min old)").

- P68: a command run from a deleted working directory (gc removed the worktree the shell was in) no longer crashes with a stack trace (`ENOENT … uv_cwd`): absolute and `~` paths never consult the cwd, and a command that genuinely needs it prints one line — "current directory no longer exists (removed by gc?) – cd elsewhere, e.g. cd ~" — and exits non-zero. / P68: polecenie uruchomione z usuniętego katalogu roboczego (gc usunęło worktree, w którym była powłoka) nie kończy się już śladem stosu (`ENOENT … uv_cwd`): ścieżki bezwzględne i `~` nigdy nie pytają o cwd, a polecenie, które go naprawdę potrzebuje, wypisuje jedną linię — „current directory no longer exists (removed by gc?) – cd elsewhere, e.g. cd ~" — i kończy się kodem niezerowym.

- Withdraw: the FIFO copy of a message is removed before the active identity is cleared, so a crash between the two writes leaves the message as the active delivery instead of an eligible queued duplicate that recovery would deliver again (review X3-R2). / Wycofanie: kopia wiadomości w kolejce FIFO jest usuwana przed wyczyszczeniem aktywnej tożsamości, więc awaria między tymi zapisami zostawia wiadomość jako aktywną dostawę zamiast gotowego duplikatu w kolejce, który recovery dostarczyłoby ponownie (przegląd X3-R2).

- Gate: directory acquisition and owner publication are atomic; stale recovery uses a tombstone rename. The original REVIEW2 schedule is mitigated, but a third contender can still enter while a live successor is displaced (open MAJOR L1). / Bramka: utworzenie katalogu i publikacja właściciela są atomowe; odzyskiwanie przenosi blokadę do nagrobka. Oryginalny scenariusz REVIEW2 jest ograniczony, lecz trzeci uczestnik nadal może wejść podczas przesunięcia żywego właściciela (otwarte MAJOR L1).

- MCP `set_limits` accepts `"off"` for an optional provider (Kimi) in the registered schema, the same as for Claude and Codex; `reserve` stays numeric-only (review X4). / MCP `set_limits` przyjmuje `"off"` dla opcjonalnego dostawcy (Kimi) w zarejestrowanym schemacie, tak samo jak dla Claude i Codexa; `reserve` pozostaje tylko liczbowe (przegląd X4).

- Withdraw: an interrupted FIFO→active transfer leaves the same id in both stores; withdrawing it (full id or a prefix naming only that one message) now removes both copies as one message instead of being refused as ambiguous, so the message is never redelivered (review X3). / Wycofanie: przerwany trwały transfer zostawiał ten sam id w kolejce FIFO i w aktywnej dostawie; wycofanie go (pełnym id lub prefiksem wskazującym tylko tę jedną wiadomość) usuwa teraz obie kopie jako jedną wiadomość zamiast odrzucać jako niejednoznaczne, więc wiadomość nigdy nie zostanie dostarczona ponownie (przegląd X3).

- Gate: a reclaimer never unlinks a reclaim lock it did not verify this iteration — the sidecar carries a unique token and a fresh re-read must show the exact bytes seen as dead, so a stale read can no longer delete the live reclaim lock a successor installed (review X1). / Bramka: przejmujący nigdy nie usuwa blokady reclaim, której nie zweryfikował w tej iteracji — sidecar niesie unikalny token, a świeży odczyt musi pokazać dokładnie te same bajty, więc nieaktualny odczyt nie usunie już żywej blokady następcy (przegląd X1).

- Gate: the reclaim sidecar is published atomically (a complete temp file hard-linked into place), so a SIGKILL between create and write can no longer leave an empty `.reclaim` file that recovery would wait on forever; an empty or unparsable sidecar counts as dead only past a short grace (review X2). / Bramka: blokada reclaim jest publikowana atomowo (kompletny plik tymczasowy linkowany na miejsce), więc SIGKILL między utworzeniem a zapisem nie zostawia pustego pliku `.reclaim`, na który recovery czekałoby bez końca; pusty lub nieczytelny sidecar uznaje się za martwy dopiero po krótkim okresie gracji (przegląd X2).

### Included 0.18.3 baseline / Dołączona baza 0.18.3

- P24: warn on configurable per-filesystem worktree share/free space with safe GC preview reclaimable bytes; report worktree size on close.

- Support weight: heavy task specs with a cross-provider limits.heavy queue cap (default 1) and waiting reasons.

- Show machine load/free memory in capacity and status detail; record configurable load threshold crossings.

- P17: warn in new/queue previews when inherited project links point to missing paths or closed task worktrees, naming the stale target and suggesting placeholders.

- Resolve cross-task `links.to` placeholders `{task:TASK-ID,repo:REPO-NAME}` against recorded worktrees, with clear preview errors and existing link validation.

- Limits: `limits.<provider>: off` explicitly disables a provider — no window of it starts, the queue waits with the reason, and `limits`/board and the MCP `set_limits` show and accept it. `limits.<provider>: 0` still means "no limit" (backward compatible), as do `limits set <provider>=0` and `=none`; `=off` now disables instead of removing. / `limits.<provider>: off` jawnie wyłącza dostawcę — żadne jego okno nie wystartuje, kolejka czeka z podanym powodem, a `limits`/plansza i MCP `set_limits` pokazują i przyjmują tę wartość. `0` nadal znaczy „bez limitu" (zgodność wsteczna), podobnie `limits set <dostawca>=0` i `=none`; `=off` wyłącza zamiast usuwać.

- MCP `queue_list` and `task_spec` expose the spec `weight` (`normal`/`heavy`) as a structured field. / MCP `queue_list` i `task_spec` pokazują pole `weight` (`normal`/`heavy`).

- Withdraw: an id prefix shared by the active delivery and a queued message is refused as ambiguous before anything changes. / Wycofanie: prefiks id wspólny dla dostarczanej i kolejkowanej wiadomości jest odrzucany jako niejednoznaczny, zanim cokolwiek się zmieni.

- Gate: reclamation of a stale gate lock is serialized through a reclaim lock, so a second reclaimer cannot unlink a live successor lock. / Bramka: przejęcie nieaktualnej blokady jest szeregowane blokadą reclaim, więc drugi przejmujący nie usunie żywiej blokady następcy.

- Internals: the machine-load state file is written only on a change, not every watch tick; heavies waiting for a heavy slot stack their count in queue previews (1/1, 2/1, …); an unrelated spec link no longer silences stale project-link warnings (only an override of the same `from` does); a negative `disk.worktree_share_percent` is rejected (pinned by a test). / Wewnętrzne: plik stanu obciążenia jest zapisywany tylko przy zmianie, nie co tick; oczekujące ciężkie zadania zwiększają licznik w podglądach kolejki; niezależny link w spec nie wycisza już ostrzeżeń o nieaktualnych linkach projektu; ujemny `disk.worktree_share_percent` jest odrzucany (test).

## [0.18.3] - 2026-11-07

- P24: warn on configurable per-filesystem worktree share/free space with safe GC preview reclaimable bytes; report worktree size on close.

- Support weight: heavy task specs with a cross-provider limits.heavy queue cap (default 1) and waiting reasons.

- Show machine load/free memory in capacity and status detail; record configurable load threshold crossings.

- P17: warn in new/queue previews when inherited project links point to missing paths or closed task worktrees, naming the stale target and suggesting placeholders.

- Resolve cross-task `links.to` placeholders `{task:TASK-ID,repo:REPO-NAME}` against recorded worktrees, with clear preview errors and existing link validation.

- Limits: `limits.<provider>: off` explicitly disables a provider — no window of it starts, the queue waits with the reason, and `limits`/board and the MCP `set_limits` show and accept it. `limits.<provider>: 0` still means "no limit" (backward compatible), as do `limits set <provider>=0` and `=none`; `=off` now disables instead of removing. / `limits.<provider>: off` jawnie wyłącza dostawcę — żadne jego okno nie wystartuje, kolejka czeka z podanym powodem, a `limits`/plansza i MCP `set_limits` pokazują i przyjmują tę wartość. `0` nadal znaczy „bez limitu" (zgodność wsteczna), podobnie `limits set <dostawca>=0` i `=none`; `=off` wyłącza zamiast usuwać.

- MCP `queue_list` and `task_spec` expose the spec `weight` (`normal`/`heavy`) as a structured field. / MCP `queue_list` i `task_spec` pokazują pole `weight` (`normal`/`heavy`).

- Withdraw: an id prefix shared by the active delivery and a queued message is refused as ambiguous before anything changes. / Wycofanie: prefiks id wspólny dla dostarczanej i kolejkowanej wiadomości jest odrzucany jako niejednoznaczny, zanim cokolwiek się zmieni.

- Gate: reclamation of a stale gate lock is serialized through a reclaim lock, so a second reclaimer cannot unlink a live successor lock. / Bramka: przejęcie nieaktualnej blokady jest szeregowane blokadą reclaim, więc drugi przejmujący nie usunie żywiej blokady następcy.

- Internals: the machine-load state file is written only on a change, not every watch tick; heavies waiting for a heavy slot stack their count in queue previews (1/1, 2/1, …); an unrelated spec link no longer silences stale project-link warnings (only an override of the same `from` does); a negative `disk.worktree_share_percent` is rejected (pinned by a test). / Wewnętrzne: plik stanu obciążenia jest zapisywany tylko przy zmianie, nie co tick; oczekujące ciężkie zadania zwiększają licznik w podglądach kolejki; niezależny link w spec nie wycisza już ostrzeżeń o nieaktualnych linkach projektu; ujemny `disk.worktree_share_percent` jest odrzucany (test).

## [0.18.2] - 2026-11-07

- Validation: release fixtures follow the current manifest version; soak counters include trailing refresh work in the same interval as their tick divisor. Existing resource bounds stay unchanged. / Testy wydania używają bieżącej wersji manifestu; liczniki soak obejmują pełen interwał wraz z odświeżeniami końcowymi, bez zmiany limitów.

Release candidate: includes the 0.18.1 rc1 baseline and all merged P10–P50 work below (items absent from this history are not claimed). / Kandydat do wydania obejmuje bazę 0.18.1 rc1 i wszystkie scalone zmiany P10–P50 opisane poniżej.

- P49: working Codex uses the advertised Tab queue key; wrapped pastes accept retained or swallowed wrap separators and delivery still requires exact session evidence. Idle Codex, Claude and Kimi retain their submission keys. / Pracujący Codex używa reklamowanego Tab do kolejki; zawinięty tekst zachowuje kontrolę zgodności, a dostawę potwierdza transkrypt. Klawisze bezczynnego Codexa, Claude i Kimi pozostają bez zmian.

- Gate: `full --node26-only` explicitly records the production Node 26 scope without provisioning Node 22. / Bramka full może jawnie sprawdzić wyłącznie produkcyjny Node 26 bez instalowania Node 22.

- P50: requeuing a removed task ID creates a fresh record; prior attempt state is retained under state/.history and no longer cancels its new dependents. / Ponowne dodanie ID po queue rm tworzy świeży rekord; poprzednia próba zostaje w state/.history i nie blokuje nowych zależności jako anulowana.

- R2: recover the gate lock after its owner is SIGKILLed; reject invalid owner PIDs. / Bramka odzyskuje blokadę po SIGKILL właściciela; niepoprawny PID nie jest uznawany za martwego właściciela.

- FIX1: oversized legacy `gc_preview` chat events are summarized on read, so old large garbage-collection entries no longer occupy whole event pages. / Przestarzałe duże wpisy `gc_preview` są skracane przy odczycie i nie zajmują już całych stron zdarzeń czatu.

- FIX1: `doctor` judges the effective Codex update check — the last `-c check_for_update_on_startup=` of the user wins — and warns when the installed Codex has no `-c`. / `doctor` ocenia efektywną kontrolę aktualizacji Codexa (liczy się ostatnia flaga użytkownika) i ostrzega, gdy Codex nie zna `-c`.

- FIX1: a start held back by a startup dialog (trust, login) is `needs-input` with the dialog as the question, no longer `needs-attention`. / Start zatrzymany dialogiem początkowym to `needs-input` z treścią dialogu, nie `needs-attention`.

- FIX1: closing a start window that never became ready on purpose raises no tmux-loss event; a gone window of a live tmux session says the server lives. / Celowe zamknięcie okna startu, które nie zdążyło się uaktywnić, nie zgłasza utraty tmux; zniknięte okno żywej sesji mówi, że serwer działa.

- FIX1: the Kimi trust dialog is classified by its position on the screen — a ready prompt below it means trust is answered — and Kimi delivery proofs ignore echo lines mistaken for drafts, so a delivered-after-timeout prompt no longer stays needs-attention. / Dialog zaufania Kimi oceniany po kolejności na ekranie (gotowe pole pod dialogiem = zaufanie załatwione), a dowody dostarczenia pomijają echo brane za szkic — prompt dostarczony po limicie nie zostaje needs-attention.

- FIX1: `agentctl send --withdraw TASK [--entry ID]` and the MCP `send` tool (`withdraw`) take back a waiting message: a FIFO entry is removed, a pending prompt is cleared before its delivery begins and marked `stale` once agentctl started delivering it. / Wycofanie oczekującej wiadomości przez CLI i MCP: wpis kolejki znika, oczekujący prompt jest czyszczony przed dostawą, a po jej rozpoczęciu dostaje znacznik `stale`.

- FIX1 internals: a gate lock whose holder pid is dead is broken instead of waited on; status discovers report candidates once per task per collect and keeps the candidate on the row; an absolute in-worktree link is validated once; the invalid-event hint lists the real kinds of the agent. / Wewnętrzne: zamek gate'a martwego procesu jest zrywany; status szuka kandydatów raportu raz na zadanie i trzyma kandydata w wierszu; absolutny link w worktree jest walidowany raz; podpowiedź o błędnym zdarzeniu wymienia prawdziwe rodzaje agenta.
- SOAK persistence: defer intermediate token saves and serialize asynchronous board usage-cache writes so synchronous fsync cannot stall input. / Odroczono pośrednie zapisy tokenów; plansza zapisuje pamięć sesji asynchronicznie, jednym writerem, bez blokowania klawiszy przez fsync.

- UI instance labels: identify prod/dev in the board, tmux status-left and board/watch terminal titles; support `ui.instance_name` and restore prior titles on exit. / Nazwa instancji prod/dev na planszy, pasku tmux i w tytułach board/watch; nadpisanie przez `ui.instance_name` i przywracanie poprzedniego tytułu.

- SOAK: bound session parser caches, discard removed-task progress, and prevent held action keys from queuing stale commands; exit releases notice timers. Add an eight-hour accelerated Ink/resource regression. / Ograniczenie pamięci sesji, usuwanie postępu usuniętych zadań i blokada kolejki powtarzanych akcji; wyjście usuwa timer komunikatu. Dodano przyspieszony test ośmiu godzin planszy.

- INT4: trust wait expiry leaves the live pending task with watch, without a failed queue entry; queue ticks also reconcile older failed entries for live tasks, including while paused. / Po wygaśnięciu oczekiwania na zaufanie żywe zadanie pozostaje pod opieką watch, bez błędu w kolejce; tick usuwa też wcześniejsze nieaktualne błędy żywych zadań, również podczas pauzy.

- INT4: token-only MCP confirmations remain bound to the previewed tool; a refused cross-tool use preserves the original preview. / Potwierdzenie MCP samym tokenem dotyczy wyłącznie narzędzia z podglądu; odmowa użycia w innym narzędziu zachowuje pierwotny podgląd.

- P47: MCP task responses omit plans/capacity/disk footers unless detail/capacity is requested or a session threshold changes; config warnings appear once per session. / MCP pomija stopkę planów/pojemności/dysku poza jawnym żądaniem lub zmianą progu; ostrzeżenia konfiguracji pojawiają się raz na sesję.

- P45: MCP report reads default to verdict, decisions, actions and the final Polish summary; full checks/outputs require detail/full, with parsed outputs on the first page only. CLI reads are unchanged. / MCP domyślnie zwraca werdykt, decyzje, akcje i końcowe polskie podsumowanie; pełne kontrole/outputs są na żądanie, metadane tylko na pierwszej stronie.
- P43 validation: mark cohort journal fixtures as historical closed tasks so the filter test does not create unrelated loss events. Test filtrowania kohort używa zamkniętych zadań historycznych.

- Document dedicated dev tmux servers and migration/recovery in English and Polish, with exact session targets and copyable shell commands. Dokumentacja EN/PL osobnego serwera dev, migracji i odzyskiwania zadań.

- P43: lost tmux tasks remain visible as needs-attention with one durable loss event and recovery guidance; Claude SessionStart saves the conversation ID before the first prompt. Utracone zadania pozostają widoczne ze wskazówką odzyskania; identyfikator sesji Claude zapisujemy przy starcie.

- P10/P44: optional `tmux.socket` scopes all tmux commands; exact attach hints and doctor checks prevent dev/server confusion. Opcjonalny osobny serwer tmux, dokładne wskazówki attach i kontrola AGENTCTL_HOME w doctor.
- P32 F8: regression coverage sends real Ink/stdin arrow keys on populated rows independently during record scanning and status collection, and checks selection/preview effects without latency thresholds.

- P32 F7: all board refresh sources cancel the old deadline and re-arm only after the shared load completes, including failures; exit cancels pending refreshes.

- P23: accept task worktree directory names as output repository aliases and normalize accepted refs to repository names.

- P22: suggest explicit report_from for plausible nearby reports in status, board and events; never adopt automatically.

- P18: reject recursive/self links during preview and warn about missing absolute link sources.

- P32 validation: default gates assert warm-tick file counts; the host-sensitive 100 ms assertion uses the existing AGENTCTL_P32_PERF opt-in.

- P32 F9: remove the production per-scan parse counter; tests count fixture file operations only.

- P32 F6: expanding hidden/closed sections always requests a deep refresh, including when an active row remains selected or a shallow refresh is in flight.

- P32 F5: an immediate watch refresh cancels a superseded trailing timer, preventing duplicate ticks under event-loop delay.

- P32 F4: token collection uses the effective row and its shallow predicate, retaining tokens for live closed/cancelled tasks and current rows with archive duplicates.

- P32 F3: current task repositories and worktrees take precedence over archive duplicates on the board.

- P32 F2: TASK.md and report caches detect atomic replacement and equal-size rewrites with dev/inode and nanosecond mtime/ctime; coarse change times force a reread.

- P32 F1: cached report digests revalidate the current owner, allowed roots and symlink components on every inspection.

- P32: the board tick no longer scales with the archive. Task records are scanned once per tick and re-parsed only when a TASK.md changes (previously 5-6 full scans of every record, archived included, per 2 s tick); report bodies are hashed and scanned once per version (cached by dev/ino/mtime/size); closed/cancelled/archived rows skip the prompt queue, outputs and token collection unless their section is expanded; one UsageReader per board process replaces the per-tick ~1 MB usage-cache parse; the disk report is collected on its own 5 min cadence with a bounded budget; the refresh runs every 2 s only while a task is alive (5 s when everything is done, armed after the previous tick, never stacked) and fs.watch event ticks are debounced to one per 500 ms; the per-record loop yields every 25 records so keys interleave with a tick.
- Development gates: `npm run gate -- quick|full|release` centralizes affected tests, sequential shared Node runtimes, package/doctor/live checks, low-priority execution, a cross-task lock and JSON evidence; standing agent rules are in AGENTS.md.
- P34: every MCP `new` start is registered and run by the watcher — `confirm` always returns at once ("Registered: …") and the server never waits for a checkout, a setup or a window's input prompt (previously only starts with setup were handed over; a plain start could hold the server for minutes). Without a running watcher the confirm is refused; `wait_trust` is accepted but ignored (the watcher always waits for a human); `agentctl new` in a terminal is unchanged.
- P33: the Codex "Update available" modal no longer blocks a start for the full 60 s ready timeout: task windows start with `-c check_for_update_on_startup=false` (verified in the Codex 0.167.0 binary schema; inert on older versions, user `flags` come last and win), the modal is a `waitForReady` class of its own (`agents.codex.dialog_pattern`) that fails the start at once as needs-input with "choose Skip until next version" (agentctl never answers it), and `doctor` reports the disabled update check. A modal/trust-blocked window stays open and owns its slot for the human; the watcher closes only other never-ready failed starts; a leftover window of a CLI start keeps the evidence but does not count against `limits` either. An interrupted start (the watcher stopped while waiting for the agent) drops its queue entry instead of failing it, so the task record and the queue never disagree, and the task lands in "to resume" (`agentctl resume`).
- P35: `prompt_delivery: sent` requires positive evidence — a screen proof (a working-looking screen, an echo, a queue list) counts only for a delivery with a recorded paste (`delivery_started_at`); a start that failed before any paste can no longer be flipped to "sent" by a human answering a dialog. A needs-attention initial prompt that was never pasted is re-armed to `pending` when the window is alive, idle and readable, so the watcher delivers it with the usual Enter discipline; a pasted-but-unconfirmed delivery stays terminal.
- P36: `queue rm` closes a leftover live window of the cancelled task's failed start, so the cancelled state is not masked as "waiting" by the idle screen.
- P37: `events --since HH:MM` (and MCP `events_since`) means the most recent past occurrence within 24 h: 23:50 asked at 06:19 is yesterday 23:50 (the label says "wczoraj"), not an empty "in the future today" window.
- P38: the `gc_suggest` journal entry of a closed cohort stores a bounded summary (counts, bytes, top 5 items) instead of the whole GC plan; the text points at `gc_preview`. `recordJournal` replaces any oversized `gc_preview` payload with a pointer as a safety net. (Before: the raw plan was drip-fed as 2000-byte JSON fragments through every `events_since` call.)
- P39: an MCP confirm carrying only `preview_token` executes the stored preview arguments — for `new`/`queue` the whole spec no longer has to be resent (`spec` is optional in that case). A confirm that also sends arguments must still match the preview hash; TTL, scope and session checks are unchanged.

- Claude `/usage` probe is opt-in (`capacity.claude_usage_probe: true`); it reads plan windows in an isolated neutral session and never starts automatically by default.
- `dataset export` streams a read-only benchmark dataset as JSONL or CSV, with attempt identities, provenance and explicit redacted prompt/report content opt-ins.
- P29: live harnesses and package smoke checks require an explicit absolute `AGENTCTL_LIVE_CACHE` task root; missing roots, shared historical sandboxes and escaping paths are refused before writes.
- P30: preserve rejected config reload state across reads and clear the receipt only after a corrected configuration is accepted; live retry checks synchronize on the persisted rejection/recovery state.

- P27: launch providers through private task-local scripts, keeping tmux commands short even with long PATH and Codex notify arguments. Codex forwards the original notify through a private JSON file (`event --forward-file`); start, resume, move and queued starts share the launch path.
- Review fixes M1–M3: require the complete owned Kimi composer before Enter and support token-confirmed recovery; follow-ups require current hook/wire or exact transcript injection evidence; redact setup diagnostics, persisted events and MCP output.
- P28: recover Kimi status after successful re-login despite stale error banners. Fall back to the startup CLI version when wire records omit it. Default economical equivalents are k3-256k/low, k3/high and k3/max; pro remains explicit-only. GC completion reports successful current removals and bytes separately from failures and skipped entries.

- P15/P15b/P16, `send` to a working agent (recorded on Claude Code 2.1.311 and codex-cli 0.166.0; reworked after cross reviews, P15-FIX2–FIX4): the result is never silent: `send`, `status` (`delivery_result`, `--json`, MCP) and the journal (`WIADOMOŚĆ`, every change of the result of a follow-up with its delivery id) say delivered (with its source), `w kolejce agenta – niepotwierdzone`, `w kolejce agenta – potwierdzone` or `nie dostarczono – tekst w polu wpisywania`.
  - **Delivered only from an exact source** (P15-FIX3): the UserPromptSubmit hook (a collapsed paste arrives wrapped in `<pasted_content id="…">`: the wrapper comes off the hook’s text only, by pairs of ids; nested, mismatching or stray tags prove nothing), the notify payload of Codex, or the session transcript of the task itself (Claude Code `user`; queued injection must correlate to a unique unconsumed enqueue after delivery started; Codex `response_item`/`item_completed`/`user_message`), holding a message written after the delivery began that is literally the pending one. Line ends are the only normalisation; no white space is squeezed (the agents’ own edits are accounted for: trailing white space dropped, Claude Code stores a tab as four spaces, the wrapper’s padding). FIX4 pins one session and file identity to the current attempt, selected by its own hook/statusLine/notify; no worktree/cwd fallback or replacement after loss/rotation. Enqueue alone confirms the queue, retains pending through the end of the turn and timeout, and never means delivered.
  - **FIX4 composer boundaries**: Claude upper/lower borders or the recorded Codex model/hints footer delimit the whole field. Footer-like text inside is content, including `? for shortcuts` and `esc to interrupt`. Unknown/truncated structure refuses Enter; preview and confirmation use that same complete area.
  - **The screen confirms nothing for a working agent** (P15-FIX3): the queue sign of Claude Code (dim “Press up to edit queued messages”, “ctrl+x ctrl+s to send now”; only when it was not on the screen before our own Enter) and the echo of Codex’s steered message (the whole message, read back exactly) only classify `w kolejce agenta – niepotwierdzone`; the pending prompt stays and the delivery waits for the hook or the transcript. (Before: the echo compared with white space squeezed, so `"AB CD"` was acknowledged by `"ABCD"`.)
  - **agentctl presses Enter only in the call that pastes** (P15-FIX3): up to three times, each after a capture whose whole input-field area (empty lines inside included) is byte for byte the image taken after the paste, which must itself be our paste, and with no dialog on that capture. `watch` no longer presses Enter every 8 s (removed: the signature was space-insensitive, stopped at the first empty line and the dialog was not looked at in the last capture). A difference or an open dialog: no Enter, `nie dostarczono – tekst w polu wpisywania`, needs-attention at the next tick.
  - `agentctl send --enter-only TASK` and MCP `send` with `enter_only: true` (permission `send_enter`) show the exact text of the field, the screen state and a token for those bytes (`--confirm TOKEN` / `confirm: true` + `token`); the confirm captures again and presses Enter only if the field is byte for byte the previewed text and the image recorded after our paste, and no dialog is open. A refusal and a failed key (tmux `send-keys` error) are errors with the reason; a failed key is audited `failed` and never announced as sent.
  - CRLF in a prompt is pasted as LF (tmux turns each CR into an Enter).
  - The hook gets a collapsed paste wrapped in `<pasted_content id="…">`, which never matched the pending prompt, so a message that had arrived stayed `confirming` until `needs-attention` (P15b).
  - Claude Code’s spinner frame `✳` is a working frame, but only as a spinner line right above the input box (not in the transcript, not in a quoted report): without the footer `esc to interrupt` it read as idle in the middle of a turn. A screen that looked idle for a moment before the paste no longer leaves the paste in the field without Enter (P15).
  - With an open Codex question nothing is pasted; `send` names the question and keeps the message in the FIFO.
- P19-FIX2: share one bounded measurement scheduler across disk/capacity/previews/GC (disk.workers, default 2), deduplicate paths across inventory changes, keep independent path timestamps and invalidate replaced/removed roots. Background workers no longer keep an idle parent alive and are cancelled on MCP shutdown; foreground CLI measurements remain referenced, crashes have a bounded foreground fallback and timed-out workers release their slot. GC rechecks cached ages before deletion.

- P19-FIX2: keep the author relationship of registered MCP batches: reviewers wait for the author record, validate its effective order, and fail retryably when the author start fails; no-agent batches retain their admitted author order and durable preparation completion without creating task records. Refuse mixed new batches instead of silently omitting fresh tasks; emit setup start/result events per repository command, with exit codes on results.

- P19: the MCP server is no longer held by a task start. Cause: the disk facts (`status`, `capacity`, the previews of `new` and `queue`) added up the size of every worktree, `node_modules` included, with a synchronous walk, cached under a key made of the list of worktrees - each new task or worktree started a walk of all of them on the event loop of the server, so `status` from any chat waited for it (a dev server with a few small worktrees did not notice); queries to tmux and git were synchronous child processes as well. Now the walks are asynchronous and bounded, `collectDisk` answers within about a second with the last reading (`measuring`) while one shared background measurement runs, a worktree measured recently keeps its size when another appears, `RealRunner` runs every command except an interactive one without blocking the loop, and `git worktree remove` of `close`/`gc` has the `git.timeout_s` allowance.
- P19: MCP `new` with `confirm: true` for a repository with setup (`.agentctl.yaml`) registers the start and returns at once (the `MCP new` journal line is written then); the watcher does the checkout, the setup and the window by the queue path, so the setup survives a restart of the MCP server or of the app. `status` and `queue_list` show `uruchamiane – setup w toku (repo 1/2 …)`; `events_since` has `SETUP` and `BŁĄD SETUPU` (repository, command, exit code, log path) next to `START`; a failed setup leaves the task failed with its reason and its worktrees, `queue_retry` starts it again. A repeated `new` for a task being started returns its state and starts nothing twice. Without a running watcher the confirm is refused before anything is created (the preview warns); `agentctl new` in a terminal is unchanged. Contract change: such a `new` no longer answers "Started: …" but "Registered: …" (see docs/mcp.md, "A start with setup").

## [0.18.0] - 2026-11-05

### Added
- Provider registry and adapters for Claude Code, Codex and opt-in Kimi Code CLI 2.5.0. Default active providers remain Claude and Codex; both stay required.
- Kimi interactive launch/resume, dynamic TOML model/effort catalog and read-only permission diagnostics, screen fixtures, passive protocol-1.5 wire and usage.record token accounting. Unknown protocols use screen fallback; unverified session paths/interactions and missing screen states remain documented hypotheses.
- Optional rate-limited Kimi `/usage` probe in a neutral manually trusted session; no task-window probe, credentials, OAuth or provider API calls. Three-provider capacity, limits, reservations, usage, board, alerts, queue holds and MCP schemas.
- `review.prefer` for active installed mappable reviewers; explicit move target with slot/percentage information when three providers are active.

### Safety and compatibility
- Safety rules apply per target provider, including after move/translation. Claude/Codex retain 0.17.4 results. Kimi rejects auto-accept/non-interactive prompt flags, trust bypass env and unsafe permission modes, disables updates per process and defaults telemetry off.
- Manager and Remote Control remain Claude-only. Kimi config is never written, and trust/login/update dialogs are never answered. Kimi task data still goes to Moonshot AI; Kimi permissions provide no sandbox.

## [0.17.4] - 2026-11-04

- P12: the board's `k` choice lists the `board.cohorts_recent` (10) most recently active cohorts plus those with work, folds older quiet ones into `starsze…` and scrolls with ↑↓/PgUp/PgDn; `agentctl cohort archive <name>… | --older-than <age>` (preview, `--yes`) and MCP `cohort_archive` (preview + confirm, add it to `mcp.allow`) hide finished cohorts from the choice and the default `cohort list` (`--all`); tasks, reports and history stay, a new task in the cohort brings it back.
- P14: setup runs per repository of a multi-repo spec (`repos[].setup` or the repository's own `.agentctl.yaml`), each in its own worktree; the preview lists it per repository; the chat still cannot send `setup`.
- Fix 1 after UAT: B1 automatic reviews run in their own detached worktree (never the author's checkout), with their own report path, and start only when the author's turn is over (queue shows "czeka na autora"); a newer author commit re-pins the pending review, an entry queued by the earlier build is converted, and a residual "unsafe start residue" on a review retries. B2 `agentctl-outputs` is validated per section and entry (`outputs_partial`; one bad entry no longer voids the block) and `checks` accept text, one-key maps and `{name, result, note?}`, normalized. P13 queue previews keep an argument-only identity (regression tests). U-a/b clearer link-target warnings with resolved paths; U-c no "missing block" warning for tasks from before the outputs protocol; U-d no `gc_suggest` wave for cohorts closed before the upgrade; U-e no false "window reset" from a jittering boundary; U-f `send` says "wklejono" once.

- Kimi audit K1/S3/N3: atomic state snapshots (same-directory temporary file, fsync, rename), a shared per-task lock for all TASK.md writes/appends and prompt delivery, grouped report metadata updates, preserved old state on ENOSPC/interruption and durable needs-attention diagnostics with emergency disk space.
- Kimi audit K2/W2: restrict MCP report sources/spec paths to task worktrees and cache; reject symlinks and boundary escapes. CLI warns for outside spec paths and permits an explicit outside regular report source only with --force. Report reads validate paths and opened inode before/after reading, including pull_ready and mirrors.
- Kimi audit W4: one global start admission lock with durable slot reservations for new, queued/retried starts, resume and move. Shared admission with report-ready follow-ups; preserve repository checkout concurrency and recover dead reservation owners. Independent watchers claim queue entries once.

- Production P1: confirm idle after `watch.idle_confirm_ticks` consecutive reads (default 2). Recognize running tools and Claude spinner variants; Stop cannot announce waiting while work is visible.
- Production P2/P3: preview all missing link targets, reject confirmation before writes, check project links in doctor, and protect GC worktrees referenced by known project/active-task links (`--force-links` is CLI-only). Preview tokens hash canonical arguments, survive reads and unrelated starts, and expose `preview.ttl_s` (600 s), expiry and precise rejection causes. Destructive target expansion still refuses.
- Production P5: one report readiness rule across doctor, status, list/get_report and pull_ready, including missing canonical files with historical copy metadata.
- Production P8/P9: `gc --preview`/`--dry-run` alias the default preview; `--apply` executes. Aggregate-first GC summaries include bytes/counts by category, reason and cohort, newer skips grouped by task, with opt-in paginated details (`--verbose` / `detail: true`).
- Production P10/P11: idle report-ready windows release provider slots by default (`limits.count_report_ready: false`); capacity/limits separate working and awaiting collection. Follow-ups count again and refuse with a warning at a full limit. Stale readings explain elapsed hours and local read time.

- Board: the header names the version (`agentctl 0.17.2 board · …`, the one `agentctl version` prints) and the board titles its terminal window `agentctl <version> · board` (OSC 2; the previous title is restored on exit where the terminal supports the xterm title stack). In tmux the outer terminal's title is set through the session options `set-titles` and `set-titles-string` of the agentctl session only. `board.window_title: false` turns all of it off.
- Docs: the README leads with the dispatcher workflow, a board screenshot generated from a demo session (`npm run docs:screenshot`), the key benefits and the automatic flow with real `events_since` / `pull_ready` output from that demo.

- NC workflow: version 1 report outputs with git validation, verdict-gated dependencies, automatic cross-provider reviews and repeat delta reviews, task-referenced base commits, cohort output aggregation and once-per-report decision/action events. Invalid/missing outputs warn without changing report readiness.
- Recover limited windows on the same model/provider using persisted overload guards and retry bounds; one provider notice per episode. Closed cohorts emit protected gc_suggest plans, without deleting anything. Batch human marks share exact previews across CLI, board and MCP.
- Independent MCP preview tokens, concrete scopes and preflight failures; scoped GC hides foreign paths and confirmed GC returns results only. Include checkout/setup in task duration; stale plan notices stay once per reading. Consistent MCP report values; grouped MCP write notices by default; F12 works across concurrent sessions.
- REV3 F1/F2: follow-ups paste during work for Claude/Codex, idle-only adapters retain durable FIFO messages visible in status/peek, and idle/late Stop alone cannot acknowledge a stuck draft. Submission/echo/working evidence resolves delivery; timeouts become needs-attention.

## [0.17.3] - 2026-11-04

- FIX2 P: recognize Claude Code 2.1.x spinner progress and submitted transcript echoes. Confirm delivery from current-generation Claude UserPromptSubmit/Stop/Notification or Codex notify before screen heuristics. New/queue/send return success with an uncertainty warning; watch resolves within delivery_confirm_s (60 s) and notifies once on timeout. Later work, turn completion or a completed canonical report clears needs-attention and unblocks report consumers. Adapter delivery/working patterns are configurable.
- Post-live fixes A–O: acknowledge initial prompt delivery for Codex and Claude, retry a swallowed Enter at most twice without repasting, and defer uncertain delivery to watch before needs-attention. Trust-delayed prompts are sent once by new/watch with a durable task marker.
- Every dispatched/resumed report protocol names the absolute canonical report path and filename. Explicit report_from confirms provenance without a review warning; overwrites require force.
- Small pull_ready summaries are truthful about truncation, extract backticked SHAs and avoid duplicated headings. Full reports paginate through response_page and are marked pulled only after contiguous complete delivery.
- Dev MCP identity no longer asks users to restart Claude because stable has another version; doctor reports dev PATH differences as information. Ignore plain shell windows when detecting orphans, and avoid stale-plan events before the first reading.
- Cohort close previews use the execution plan; report_from previews show source/overwrite facts; archive honors an explicit cohort. Bootstrap cohort grace from the latest stored task change.
- Behavior change: report candidates are journal/status/board flags without local or ntfy notifications, keeping a candidate from competing with an agent question. 0173-11 is a determinism fix to a test, not a regression that fails reliably on 0.17.2. Remove dead syncReport pane/message options.

- Bound all MCP responses to 8 KiB by default with session-local response fragments; write previews show affected tasks only, global queue operations show counts and five queued tasks.
- Report discovery accepts only current-attempt configured alternatives bearing the task ID; copying always requires explicit report_from/--from. Candidate flags preserve task states and questions. Status/doctor flag historical report_source copies for review.
- Delay cohort completion until 300 seconds after its last membership/state change (cohort.done_grace_s).
- Correct paused queue previews and absolute get_report byte offsets, including EOF and sections.
- Summarize disk inventory by total, count and five largest worktrees; detailed paths require pagination.
- Resolve project guide/doctor context explicitly over MCP; diagnose missing overlays. Keep new/queue project configuration independent of server cwd.
- Use stable Node paths in task hooks, notify and usage tap; doctor warns about active legacy task paths.
- Restart watch and board by tmux role after updates; make the immediate terminal-size regression independent of wall time.

## [0.17.2] - 2026-11-03

- Board: compact provider/model/version/effort labels (e.g. cx S 6.1 XH), observed/configured alias version fallbacks, full names in preview/help, wider lists at 140+ columns, and board.list_width / board.model_versions configuration. Queue rows share the same formatter; selection/state colors and NO_COLOR stay unchanged.

- Second review: overload budgets survive brief work/waiting and reset only after 600 s continuous work (overload.reset_after_s) or completion; deadlines stay anchored and attention is announced once. Claude detection requires a prefixed error directly under its CLI block.
- Independent event cursors for concurrent same-name MCP sessions, with a persisted client high-water mark for successors; explicit client opts into sharing. Preserve ordinary nonsecret env facts during redaction. Fix peek losing collapsed questions behind wrapped numeric attempt IDs in scrollback. TUI fixture whitespace has an explicit scoped Git attribute.

Economy and reliability.

- Cross-review safety fixes: adapter-specific final error banners, guarded retries before Enter, recovery-reset persistent episodes and give_up_after; complete attempt-bound reports require report-end or an ended/settled write. Timed-out checkout reuse now checks git status, locks, HEAD/branch and running work.
- MCP behavior correction: summary receipt no longer marks full reports pulled. Explicit ack, complete full-mode delivery or contiguous get_report EOF is separate from user mark. Stable client cursors, bounded event fragments/pages, stable report selections, fence-aware report pages and secret redaction in queue_show.


- Behavior change: MCP events_since, status, queue_list, cohort_show, limits and capacity default to concise text only; `format: json` / `detail: true` returns full data. pull_ready defaults to bounded summaries, with explicit full mode and pagination. get_report supports Markdown sections and line pagination.
- Per-client MCP cursors with conservative legacy replay; manager begins with events_since, reads report summaries and uses provider percentages/reset/stats for allocation.
- Strict report alternatives and visible report-candidate state; canonical report wins, explicit report_from confirms. Candidates never release dependencies or complete cohorts.
- Separate overloaded state, persisted bounded idle-only retries; bounded transient queue-start retries and queue show diagnostics. Background monitor/shell wording and unsent drafts are recognized.
- Task-local worktree placeholders with explicit fallback in links/env. History requested/resolved/observed and CLI version, self_verdict separate from mark; reasoning output tokens remain a subset of output.
- EN/PL documentation and isolated regression/live/package validation.

## [0.17.1] - 2026-11-03

- Add MCP parity for queue retry/up/pause/resume, unblock, cohort membership/notes, hide/unhide/archive/adopt/report-from, reservation release, manager control, notification tests and GC; add doctor, config, equivalents, manager/away status and local inspection tools.
- Generate CLI → MCP inventory (including options and explicit terminal/installation/internal-hook exceptions) with a guard test. Descriptions name the CLI equivalent.
- Keep existing mcp.allow permissions unchanged. New explicit groups are queue:*, cohort and manager:*. close, interrupt and queue_rm now require two steps. Enforce session-bound previews for starts/removals, reject changed scopes, audit and journal writes and announce them on the desktop.
- Expose device-deduplicated disk facts through capacity/status/doctor/board, five-minute size caching, configurable 50/20 GiB thresholds, transition events/notifications and critical-space start warnings. Unknown values stay n/d.
- Run checkout and setup asynchronously across repositories; timeouts terminate their own child process groups.
- Use git.timeout_s (default 600 s) for worktree checkout and setup. Serialize worktree creation by Git common directory, recover dead lock owners, preserve uncertain partial checkouts with actionable residue details, and validate residue before queue retry.
- MCP status JSON now has {disk, tasks}; gc_preview remains read-only, while the separately permitted gc applies the protected CLI plan (branches opt-in, never force).

### Documentation
- Repair flow diagrams, validate Mermaid in CI and reorganize both READMEs.
- Lead both READMEs with the parallel Claude Code and Codex workflow and its benefits.
- Highlight the selected board row in bold blue, with a configurable color and `NO_COLOR` support.

Versions 0.1.0 to 0.7.0 correspond to pull requests #1 to #7; their dates are the merge dates. The version numbers were assigned afterwards, when this changelog was written.

## [0.17.0] - 2026-11-03

### Added
- Capacity across CLI (--clip/--json), MCP and board C: source age, plan windows/reset, bounded sample history, pace/projection, explicitly labeled token estimates, slots, queue, equivalents and seven-day model/effort stats.
- Capacity snapshots in new/queue; configurable thresholds, stale events with active tasks and reset events in events_since.
- Project-independent dispatcher manuals EN/PL shared by guide CLI/MCP and manager, project guide overlays, missing-overlay doctor warnings and packaged guide smoke coverage.
- CLI version alias and service restarts by stable tmux role.

### Fixed
- Serialize event/watch notification ownership and ntfy retry queue mutations across processes.
- Prefer stable Homebrew Node paths in MCP entries; doctor gives complete repair commands.
- MCP install dry-run reads current registration and reports no write accurately.
- Watch panes survive early exit and doctor reports missing/dead watcher; up --no-attach is documented.
- Clone updater keeps detached checkout and finds renamed watcher by role, with worktree regression coverage.

### Before release
- Configure npm trusted publisher for Setech-pl/agentctl, workflow publish.yml; explicitly allow direct npm publish. First successful OIDC publish must occur within two days of configuration.
- If the package does not yet exist, manually bootstrap 0.16.0 or 0.17.0 with 2FA outside this task, then configure OIDC. A manually published 0.17.0 is skipped by publish.yml; validate OIDC with the next unpublished version. See the release report for the full procedure.

## [0.16.0] - 2026-11-02

### Added
- Public npm distribution as `@setech-pl/agentctl`, with package metadata, a file whitelist and build/test/typecheck lifecycle gates.
- GitHub CI on Node 22.14 and latest Node; release publishing through npm OIDC with provenance, skipping versions already in the registry.
- npm installation, platform support and first-publication instructions, including the command-name conflict with `@orgloop/agentctl`.
- Doctor reports the installation source and warns when another `agentctl` shadows this package in PATH.
- Tarball runtime smoke checks through the isolated live harness; task-specific live and unit cache overrides.

### Changed
- `agentctl-update` updates npm global installations through npm and rejects clone-only options in that mode.
- MCP registration uses the installed npm executable for npm installations.
- Minimum Node is 22.14.0.

### Fixed
- Avoid updater SIGPIPE under `pipefail` when checking for the watch window.

## [0.15.0] - 2026-11-02

- Explain collapsed Codex questions with their count and the shortcut captured from the screen; retain needs-input while work continues. Peek and board preview preserve the explanation; local notifications include question text.
- Keep question content local by default: `notify.ntfy.include_question: false` sends only opening instructions and manager/Remote Control hints to ntfy. Explicit `true` enables clipped question text. Live config reload also redacts queued question retries; local notifications, board, peek and status/MCP retain their content.
- Compile a distributable JavaScript package into dist; update runtime self commands, package version lookup, MCP process detection and the updater build step.
- Keep phone and manager live suites separate; add collapsed-question live checks through the isolated harness.

## [0.14.0] - 2026-11-02

Pull request: remote control from your phone (`agentctl manager`). The date is the day it was prepared; set it to the merge date.

### Added
- **`agentctl manager [--name] [--project] [--model sonnet] [--effort medium] [--url] [--dry-run]`** and **`agentctl manager stop`**: a Claude Code session in the window `manager` of the agentctl session, started as `claude --model … --effort … --mcp-config <file> --remote-control <name> --settings <file> --append-system-prompt-file <file>` (an interactive session, not the server mode `claude remote-control`, which refuses `--settings` and cannot carry the role), so the Claude app on a phone (Code) can continue it. The three files are written at every start into `<config dir>/manager/`: `role.md` (a dispatcher: `events_since` and `status` first, changes only with your clear yes, summaries of at most 6 lines, no merge, push or tag; the text of `manager.guide` is added), `settings.json` (the read tools of the MCP server need no tap; the write tools make Claude Code ask) and `mcp.json` (the agentctl MCP server under the name `agentctl`). The project is not changed. Never a second copy. The folder trust and the one-time "Enable Remote Control" are left to you: the command says which window to go to. `--url` prints the session address and the QR code when the window shows them (it types nothing).
- **`manager.*`** in the config: `project`, `name` (default `agentctl manager`), `model` (`sonnet`), `effort` (`medium`), `guide` (a local copy of the spec-writing rules, optional; a missing file is a warning), `autostart`. `agentctl up` starts the manager too when `autostart` is true, without waiting, and a manager that cannot start is one line, not the end of `up`.
- **The manager is not a task**: it is no orphan in `status`, not a target of `close`, `cancel`, `send` or `gc`, and no place against a provider limit (`limits.count_external` does not count it either). `MANAGER`, `WATCH` and `BOARD` are refused as task IDs (those windows are agentctl's own; a task of that name would have been invisible in `status`).
- **Board**: the manager in its own line under the header (🧭 name: *połączony*, *czeka na połączenie*, *czeka na potwierdzenie w oknie*, *połączenie nie działa*, *uruchamia się*, or dimmed *nie działa* when `manager.*` is set but no window exists). The arrow up from the first task selects it, **Enter** goes to its window (outside tmux the message gives the `tmux attach` command), the preview shows its screen; a refresh never selects it by itself.
- **`remote_control: true`** in a spec, and **`defaults.remote_control`**: a Claude agent starts with `--remote-control <TASK>` after `agents.claude.flags` and before the event wiring, so `--settings`, `--model` and `--effort` go along. The task shows up in the Claude app under its ID. Kept in `TASK.md` (`remote_control: true`) and used again by `resume`. A Codex task with `remote_control: true` is an error, `defaults.remote_control` leaves Codex tasks alone, a switch to Codex drops it, and `--remote-control`, `--rc` or `remote-control` in `agents.claude.flags` is refused. The "Enable Remote Control" dialog is waited for like the folder trust.
- **Phone**: with the manager window up, `needs-input`, `report-ready` and `cohort-done` end with "Otwórz sesję „agentctl manager” w aplikacji Claude."; a `needs-input` of a task with Remote Control ends with "Odpowiesz w aplikacji Claude: <TASK>". No link, no path.
- **`doctor`**: `claude remote control` (the flags `--remote-control` and `--append-system-prompt-file` in the help; a warning for `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`, Bedrock/Vertex/Foundry and the two switches that turn feature flags off, the values never printed), `manager` (running and connected, waiting for you, a missing project or guide, `autostart` while it is not running) and `manager mcp` (the `node` and the script of `mcp.json` still exist).
- Live scenarios `scripts/live-manager.ts` through the harness (the fake `claude` lists the Remote Control flags and shows `/rc active` when started with `--remote-control`): 29 checks.
- Documentation: Remote control from your phone in both READMEs, `docs/details.md` and `docs/details.pl.md` (the modes and flags found in the research, the states, what was and was not checked), `docs/configuration.md` (`manager.*`, `remote_control`, `defaults.remote_control`), `docs/mcp.md`; the sequence and architecture diagrams show the phone and the manager.

### Changed
- `buildAgentArgv` and `buildResumeArgv` take the task ID and `remoteControl`; `Context`, the board state (`manager`) and the status code that skips non-task windows know the window `manager`.
- `docs/details.md` and `docs/details.pl.md` have one more section each, kept in step by the test.

### Limitations
- Not tried against a real Claude Code (it would use the plan and register sessions on the account): that `--remote-control` is accepted together with `--settings`, `--mcp-config` and `--append-system-prompt-file`; the exact screen texts (`/rc active`, the failure notices, the "Enable Remote Control" dialog, which agentctl reads from the documentation); how the permission prompts of the MCP tools look on the phone; how the connection behaves after a sleep of the Mac. The Mac must be on and awake, the `claude` process must keep running, and a claude.ai login (Pro, Max, Team, Enterprise) is needed, not an API key.

## [0.13.0] - 2026-11-02

Pull request: phone notifications through ntfy and away mode, `docs/details.pl.md`. The date is the day it was prepared; set it to the merge date.

### Added
- **Phone notifications.** `notify.ntfy` (`server` default `https://ntfy.sh`, `topic`, `token` as a Bearer header, `events` default all ten: `needs-input`, `needs-trust`, `limited`, `blocked`, `report-ready`, `cohort-done`, `queue-failed`, `orphan`, `dead`, `usage-critical`; `priority` per event, `high` for `needs-input`, `limited` and `usage-critical`; `include_verdict` default true; `click_url`; `always`). The request is `POST <server>/<topic>` with `Title`, `Priority`, `Tags`, `Click` and `Authorization`; a title with non-ASCII characters is sent as RFC 2047. The message holds only the task ID, the name of a cohort and the first line of the verdict, with path-like words cut; never a report, a question, a path or a file name. It is sent from the journal write, so the phone gets exactly what the Mac announced (the de-duplication of the Mac applies); the journal entry gets `phone: sent|queued` and `events` marks it with 📱. A failed request is queued in `phone-queue.json` and retried by the watcher three times (30 s, 2 min, 10 min), then dropped with a line in `phone.log`; the watch log warns once an hour; a network error never stops the watcher. `orphan` is a journal kind now, and a `usage` entry carries `level`.
- **Away.** `agentctl away [status|on|off]` (state in `<config dir>/away.json`, `--json` for status); the phone is quiet while away is off unless `notify.ntfy.always: true`; the Mac is not affected. `away.auto_idle: <minutes>` (macOS, `ioreg` `HIDIdleTime`) turns it on when the Mac is idle and off at the first activity; a hand-made `off` is not undone while the Mac stays idle. Off by default.
- **`agentctl ntfy-setup [--server URL] [--regenerate] [--show-qr] [--dry-run]`**: a random topic (`agentctl-` and 24 hex digits) written to `config.yaml` with comments and key order kept (the YAML edit is shared with `limits set` now: `config-edit.ts`), steps for iOS and Android and for a server of your own, the warning that on the public ntfy.sh the topic is the only protection. `--show-qr` uses `qrencode` when installed; no dependency was added. `doctor` warns about a weak topic and a private server without a token, and shows away.
- **`agentctl notify-test [--local|--phone|--all]`**: the channel, the result and the time of each; the phone test ignores away and never prints the whole topic.
- Board: `📱 away` / `📱 always` / dimmed `📱 off` in the header and key **`w`** (after y/N). tmux status line: `📱` in front while away is on. MCP: `status` and `events_since` carry the away state; write tool **`away`** (`on`) behind `mcp.allow`, no confirm step, audited and announced.
- **Report detection.** A report the agent wrote elsewhere than the spec says (`docs/reports/<…>.md` in the worktree, another folder under the cache) is found after every end of a turn (Claude `Stop` with `last_assistant_message`, Codex `notify`) and at every `watch` tick for a `waiting` task: `.md` paths in the last message and in the last 400 lines of the window (`capture-pane -J`; absolute, `~/…`, relative to the worktree, after `pbcopy < `), an existing file written after the start, preferring the task ID or `report`/`raport` in the name, then the one mentioned last. `report:` may be a list of paths and globs (`{task}`/`{TASK}`; the first is the canonical path). A report found elsewhere is copied to the canonical path (never over a file the agent wrote; a copy made earlier is refreshed when the source is newer); `TASK.md` keeps `report_source`, the journal says "raport wykryty w <path>" (new kind `report-detected`), the state turns `report-ready` with the verdict notification. `agentctl report <TASK> [--from <path>] [--force]` shows or sets the source; `status`, the board and the MCP `task_spec` and `list_reports` show it; `pull <TASK>` searches when the report is missing.
- **`docs/details.pl.md`**: the full Polish equivalent of `docs/details.md`; `README.pl.md` links to it. The link test covers both and a test keeps their headings, tables and code blocks in step.
- Live scenarios `scripts/live-phone.ts` through the harness: a mock ntfy server on localhost (one request, headers, no report text, no duplicate from the watcher, none with away off, queue and retry after a dead server) and one request to the public ntfy.sh on a random temporary topic (HTTP 200).
- Documentation: Phone notifications in both READMEs and both details files, `docs/configuration.md` (`notify.ntfy.*`, `away.*`), `docs/mcp.md`; the sequence and architecture diagrams show the phone.

### Changed
- The board key line is `m M move i int c/r pull x close X cancel k cohort h hide l log L G R w u/d/p ?` (it must fit 80 columns).
- `Context` has a `fetch` for the phone (tests give a mock).

### Limitations
- On the public ntfy.sh the name of the topic is the only protection. The `ntfy://` link of `--show-qr` was not tried on a phone. `away.auto_idle` needs macOS (`ioreg`). Texts on the phone are in Polish, like those of the Mac.

## [0.12.0] - 2026-11-02

Pull request: live limits, events for the chat, gc, resume, `agentctl up`, a safe harness for live tests. The date is the day it was prepared; set it to the merge date.

### Added
- **Limits.** `agentctl limits` (limit, used and free per provider; the windows of agentctl, the reserved places and the external sessions; the queue), `limits set claude=3 codex=5 [-y]` (edits `config.yaml` with the YAML document API: comments and the order of the keys stay; `config.yaml.bak`; the result is loaded to check it; `codex=off` removes a limit), `limits reserve claude=1 [--note]` / `limits release` (places for agents started by hand, `<config dir>/reservations.json`), and `limits.count_external: true` (claude/codex terminal sessions outside the agentctl session, found with `ps`, `tmux list-panes` and `lsof`; MCP servers, headless runs, `usage-tap` and agentctl itself are not counted). Reserved and external places count in `new`, `queue`, `queue list`, `resume` and the board.
- **Config reload.** `watch` and the MCP server read `config.yaml` again when its text changes (`fs.watch` and a check at every tick), for every key. A raised limit starts waiting queue tasks at the next tick. A file that does not load changes nothing: the previous settings stay, the watch log warns once, `config-state.json` records it, and `doctor` (warning `config reload`), the MCP `status` / `version` and the CLI error say so. A `notify` change rebuilds the notifier.
- **Events for the chat.** `<config dir>/journal.jsonl` (reports ready with the verdict, starts from the queue, failed starts, questions, folder trust, blocked, cancelled and limited tasks, vanished windows, finished cohorts, plan thresholds, changed limits), `agentctl events [--since last|30m|2h|HH:MM|ISO] [--cohort X] [--keep] [--json] [--clip]` and the MCP read tool **`events_since`** (`since`, `cohort`, `peek`): the events after a time or after the previous call of the client (a marker per client, `cli` and `mcp`; the first call looks back 24 hours) and a line with the state now (active, queued, reports to pull, tasks that wait for you). The tool description tells a chat to call it at the start of every answer about the agents' work.
- **gc.** `agentctl gc [--apply] [--older-than 7d] [--branches] [--cohort X] [-y] [--json]`: a dry run with sizes; worktrees of closed, cancelled and archived tasks without uncommitted changes (`git worktree remove`, never forced), files next to the reports older than the age (the `*.md` stay), the state of closed tasks moved to the archive, and with `--branches` merged branches (`git branch -d`, never `-D`, never `main`/`master`, the current or a remote branch). Uncommitted work, worktrees of others, unmerged branches and too new files are listed as skipped with the reason; a cache folder that belongs to no agentctl task is not touched; history and reports stay. `--apply` lists, asks y/N and reports what was freed. Board key **`G`** (preview), MCP read tool **`gc_preview`** (`older_than`, `merged`, `cohort`). `Runner` gets `remove`.
- **Resume.** `agentctl resume [TASK…] [--all] [-y] [--dry-run]`: for active tasks that have a worktree and no window (after a restart), the window comes back and the agent starts in resume mode with the same model, effort, flags, hooks and usage tap, without the prompt: Claude `--resume <session>` (recorded by the hooks / usage tap) or `--continue`, Codex `resume <session>` or `resume --last` (flags after `resume`, checked against `codex resume --help` of 0.166.0). Tasks with a report are skipped unless `--all`; provider limits are respected. `watch` sends one notification at its start, "N zadań do wznowienia". Board: section **"Do wznowienia"** and key **`R`** (after y/N). MCP write tool **`resume`** (`tasks`, `all`, `confirm`).
- **`agentctl up`.** The start of the day: `watch --tmux` and `board --tmux` (each only when its window is missing), the resume hint, then attach / switch-client to the board; without a terminal (or with `--no-attach`) it prints the command.
- MCP: read tools `events_since`, `limits`, `gc_preview`; write tools `set_limits`, `reserve` and `resume`, behind `mcp.allow`, with a summary first and `confirm: true`, audited and announced.
- **Live-test harness** `scripts/live-harness.ts`: an isolated tmux server (`TMUX` unset, own `TMUX_TMPDIR`, `tmux.conf` with `default-command` and an explicit PATH), own `AGENTCTL_HOME`, `CODEX_HOME` (no `notify` chain), `CLAUDE_CONFIG_DIR` and `HOME`, a PATH of fake `claude`, `codex`, `pbcopy`, `pbpaste`, `terminal-notifier`, `osascript` and no directory with a real `claude` or `codex`; it refuses to start when `command -v` or the tmux socket point at the real thing. `scripts/live-scenarios.ts` runs the live checks of this release through it. Documented in CONTRIBUTING.md; the refusals are tested.
- Documentation: the Limits, Events for the chat, Cleaning up and Resuming sections of both READMEs, `docs/details.md`, `docs/configuration.md`, `docs/mcp.md`; the architecture and flow diagrams show the reload, the journal, `ps`, resume and gc.

### Changed
- The board key **`G`** (open all cohort groups) is now **`E`**; **`G`** is the clean-up preview. The key line is `m msg M move i int c/r pull x close X cancel k cohort h hide l log L G R u/d/p ?`.
- The only branch deletion agentctl does is `gc --branches` with `git branch -d`.
- `Context.config` can be replaced while a process runs (`Context.setConfig`).
- Board tests of the log and result keys are in one place (the copy in `history.test.ts` is merged into `usage-board.test.ts`).

### Limitations
- Events are recorded while `agentctl watch` runs (and by the commands that write them themselves). External sessions are found by process name: a renamed wrapper is not seen. `resume` starts the agent but does not check that it came up; a folder-trust dialog, if one shows, is for a human.

## [0.11.0] - 2026-11-02

Pull request: token usage, plan limits, task history and stats. The date is the day it was prepared; set it to the merge date.

### Added
- **Usage.** `agentctl usage [--cohort X] [--since 7d] [--json] [--clip]`: per provider the 5 hour and weekly window (percentage used and reset time, or n/d) and the tokens today and in the period; the active tasks with their tokens; the cohorts; the models. Tokens are read from the agents' own logs, incrementally (a cache of file offsets in `<config dir>/usage-cache.json`): Claude Code transcripts (`~/.claude/projects/…`, subagents included) and Codex session logs (`~/.codex/sessions/…`). A session belongs to the task whose worktree it ran in, between the task's start and its end (also across `move`); the sessions named by the agent's events (`<state_dir>/<task>/sessions.json`) count too. The number shown is input + output + cache writes; cache reads are kept apart.
- **Plan limits.** Codex: from the `rate_limits` of the newest session log. Claude Code: only a statusLine command gets them, so `new` sets the `statusLine` of a Claude window to the new command **`agentctl usage-tap`**, which stores the windows, remembers the session and runs your own statusLine afterwards with the same input (your status line does not change; a statusLine that is not a `command` is left alone). What is not known is **n/d** (no reading yet, no subscription, a window reset since the reading, no log): nothing is guessed.
- `status`: a `TOKENS` column (`1.2M`) when a session log is found (n/d for a task without one), `tokens` in `--json`, a column in `--clip`.
- Board: a usage panel under the title (bar, percentage and reset per provider; green, yellow, red by the thresholds), a `TOKENS` column, **`l`** the log, **`o`** / **`p`** / **`f`** mark the selected finished task. The tmux status line adds `C 62% · X 18%` (`usage.status_line`).
- **Warnings.** `watch` notifies once when a plan window crosses `usage.warn` (80) and once when it crosses `usage.critical` (95), per provider and window period (`<config dir>/usage-alerts.json`). The summary of `new --clip` and `queue` shows the plan of the task's provider and the hint "claude blisko limitu (83%), codex ma zapas (15%): --agent codex" (nothing is switched; a pinned task stays). **`usage.queue_hold`** (off by default) keeps the queue from starting tasks of a provider above that percentage; `queue list`, `status` and the board say why.
- **History.** `<config dir>/history.jsonl` gets a record when a report is ready, and when a task is closed, cancelled, moved or marked: task, cohort, project, requested and effective agent/model/effort, start, report, close or cancel with the reason, duration, tokens (null when unknown), commits and files, the first line of the verdict, the move, the result. **`agentctl mark <TASK> ok|partial|fail [--note]`**, **`agentctl log [--since] [--cohort] [--json] [--clip]`**, **`agentctl stats [--since 30d] [--cohort] [--json] [--clip]`** (per agent/model/effort: tasks, median time and tokens, shares of ok/partial/fail among the marked, unmarked, cancelled, moved after a limit).
- MCP: read tools **`usage`**, **`log`**, **`stats`** (`cohort`, `since`), write tool **`mark`** behind `mcp.allow` (audited, no confirm step), a one-line plan summary in `status`.
- Config: the `usage` section (`warn`, `critical`, `queue_hold`, `status_line`, `claude_tap`, `claude_dir`, `codex_dir`).
- Documentation: the Usage and limits and History and stats sections of both READMEs and `docs/details.md` (formats that were checked, what is n/d), `docs/configuration.md`, `docs/mcp.md`; the architecture diagram shows the readers of the agents' logs and the usage tap.

### Changed
- The board key line is `m msg M move i int c/r pull x close X cancel k cohort h hide l log o/f u/d/p ?` (the arrows and Enter are in the help). The board list has a `TOKENS` column from 69 columns on.
- Tests read the agents' logs from the scratch directory (`usage.claude_dir`, `usage.codex_dir`), never from the real `~/.claude` and `~/.codex`.

### Limitations
- Tokens are those of the sessions agentctl can bind to a task; sessions you start by hand and Claude's limits outside task windows are not seen. A Codex session resumed or forked from another counts the inherited history again. The formats are the agents' own and undocumented: a change in them shows as n/d.

## [0.10.0] - 2026-11-02

Pull request: task cancellation and cohorts. The date is the day it was prepared; set it to the merge date.

### Added
- **Cancelling.** `agentctl cancel <TASK…> [--reason "…"] [--rm-worktree] [-y] [--dry-run]`: shows the list and asks y/N. A task at work gets the agent's interrupt key, then `cancel.grace` seconds (default 5, one wait per command), then its window is closed; a finished task without a window is only marked; a task in the queue is taken out of it (`queue rm` is its alias, without a reason). The task is **`cancelled`** (new state ✕, not `closed`): `cancelled`, `cancelled_at`, `cancel_reason` and `cancel_source` (`cli`, `board`, `mcp`) in `TASK.md`. The worktree and the branch stay; `--rm-worktree` runs `git worktree remove` (never `--force`, never a branch). A task from `move` is cancelled together with its other half, after one question.
- A cancelled task leaves `status` and the board (`status --all` and the board key `a`: section **Cancelled**; `cancelled`, `cancelledAt`, `cancelReason` in `status --json`), does not count against the window limits, is not taken by `pull --ready`, gives no "window vanished" notification and no collision. Its report, if one was written, stays (`pull <TASK>`).
- **Blocked tasks.** A queued task whose `after` names a cancelled task is blocked (⛓): `status`, `queue list` (`blocked` in `--json`) and the board show `⛓ zablokowane – NC-42 anulowane`; it never starts (a task that waits for a blocked one is blocked too). `watch` sends one notification per cancelled author, "NC-43 zablokowane – NC-42 anulowane". `queue` and `new` refuse an `after` that names a cancelled task. **`agentctl unblock <TASK> [--drop-after <TASK>]`** removes the dependency; `agentctl cancel` is the other way out.
- **Cohorts.** Spec field `cohort: <name>` and `--cohort <name>` on `new` and `queue` (the flag wins). No name, no cohort: there is no default and none is made up. Names: letters, digits, `-`, `_`, `.`, compared without regard to case, shown as first written; the first task makes the cohort (`<config dir>/cohorts/<name>.json`: created, optional note). `cohort` of a task is in its `TASK.md` and queue entry.
- `agentctl cohort list [--json]` (tasks per cohort: active, queued, reports, closed, cancelled; since when), `cohort show <name> [--json]`, `cohort add <name> <TASK…>`, `cohort remove <TASK…>`, `cohort note <name> "…"`.
- `--cohort <name>` filter on `status` (with `--json` and `--clip`), `pull --ready`, `close`, `cancel` and `queue list`; `close --cohort` and `cancel --cohort` list the tasks and ask y/N. `status` has a `COHORT` column once any task has a cohort.
- `watch`: "kohorta <nazwa>: wszystkie raporty gotowe (N)" when every task of a cohort that was not cancelled (queued ones included) has a report; once per cohort, again only when a task joins.
- Board: **`X`** cancels (optional reason, then y/N; also on queued tasks and in the menu of a finished task), grouping by cohort with foldable headers that carry the counts of states (`g` folds, `G` opens all, "bez kohorty" last), **`k`** picks the cohort to show, **Cancelled (N)** section under `a`, ⛓ in the Queue section.
- MCP: write tool **`cancel`** (`task` or `cohort`, `reason`, `remove_worktree` behind `mcp.allow_rm_worktree`, `confirm: true` after a description; audited and announced with the reason), read tools `cohort_list`, `cohort_show` and `version`, `cohort` argument of `status` and `pull_ready`; `cohort`, `cancelled`, `cancelReason` in the status rows. `mcp.allow` accepts `cancel`.
- Config: `cancel.grace`; `cancelled` among the keys of `watch.window_icons` (default ✕).
- Documentation: the Cancelling tasks and Cohorts sections of both READMEs, `docs/details.md`, `docs/configuration.md`, `docs/mcp.md`; the flow, architecture and state diagrams show cancelling, blocked tasks and cohorts.
- `agentctl mcp check` and the MCP `version` tool: see Fixed.

### Changed
- On the board **`k` no longer moves the selection up**: it is the cohort filter. The arrow moves up, `j` still moves down. The key line is `↑↓ ⏎ m msg M move i int c/r pull x close X cancel k cohort h hide z/a u/d/p ?`.
- `queue rm` makes the task `cancelled` (it used to leave nothing behind) and says which waiting tasks became blocked.

### Fixed
- **One unknown name in `mcp.allow` switched the whole MCP server off** (for example `queue` read by an older server): nothing worked, not even `status`. Unknown names, unknown keys and wrong types in the `mcp` section are now warnings: the entry is ignored, the rest works, and `status`, `version` and `agentctl doctor` show the warning. Only a config that cannot be read at all stops the server.
- **The Claude app kept the old MCP server process after `agentctl-update`.** The server now tells its version and script (MCP `version` and a line in `status`, with a hint when the stable copy on disk is newer). `agentctl doctor` and, at its end, `agentctl-update` run `agentctl mcp check`: it finds `agentctl … mcp` processes that started before the stable copy was last updated and warns "serwer MCP w aplikacji działa na starej wersji – zamknij aplikację Claude (⌘Q) i otwórz ponownie". Nothing is stopped for you; `docs/mcp.md` describes the update as quitting the app.

### Known limits
- `cancel` does not undo what the agent did; an unclean worktree is refused by `--rm-worktree`, as by `close`.
- The staleness check compares process start times with the update time of the stable copy (`package.json`, `node_modules`); a server of another checkout is not judged.
- Cohort and cancellation data are kept per task for a later usage and stats milestone; nothing counts them yet.

## [0.9.0] - 2026-11-02

Pull request: queue, dependencies, collision warnings. The date is the day it was prepared; set it to the merge date.

### Added
- **Queue.** `agentctl queue [file|-|--clip] [-y] [--agent]`: the same checks as `new` (review_of, pin, `--agent` mapping, Codex efforts, duplicates, repositories) except the provider limit, a summary, y/N, then one JSON entry per task in `<config dir>/queue/`. `queue list [--json]`, `queue rm`, `queue up`, `queue pause`, `queue resume`, `queue retry`.
- `agentctl watch` starts the next queued task (high priority first, then first come, first served) when its provider has a free window, by the path of `new`, in the background: a start that waits for the folder-trust dialog (`needs-trust` is notified) does not stop the rest of the queue. Notification "Uruchomiono TASK z kolejki". The queue never switches provider by itself.
- A start that fails puts the task at the end of the line as `failed`, with a log (`queue/<n>-<TASK>.log`) and a notification; it is not retried in a loop.
- `new` with a full provider limit asks "add to the queue? [y/N]" (without a terminal the error names `agentctl queue`).
- **Dependencies.** Spec field `after: <TASK or list>`: a queued task starts when each named task has a report (`report-ready`, or closed with a report). `status`, `queue list` and the board say "czeka na TASK". An unknown task, a self reference and a circle are errors at adding; `new` refuses a task whose `after` is not met. A review (`review_of`) without `after` gets a hint in the summary.
- **Collisions.** `watch` compares, every `collisions.interval` (300 s), the files changed by each active task (commits over the base plus uncommitted) per source repository: `COLLIDE` column in `status` (`⚠ LANDING-QS-1: 2`, also `collide` in `--json`), `⚠` on the board, one notification per new pair (remembered in `collisions.json`). `agentctl overlap [TASK] [--json]` lists the shared files.
- Spec fields `priority: high|normal` and `touches: [globs]`; `queue` and `new` warn (and ask y/N) when an active task already changes files matching `touches`.
- Board: **Queue (N)** section under the active tasks (`u` front, `d` remove after a question, `p` pause or resume), the preview of a queued task, `⚠` marker and the colliding tasks in the preview title. The tmux status line counts the queue (`2⚙ 1⏳ 3⧗`).
- MCP: read tools `queue_list` and `overlap`; write tools `queue` (summary first, `confirm: true` to queue; `setup` refused) and `queue_rm`, both behind `mcp.allow`, audited and announced; `status` carries short `Queue` and `Collisions` lines and `collidesWith` per task.
- Config: `queue.enabled`, `queue.parallel_starts`, `collisions.enabled`, `collisions.interval`, `collisions.notify`, `collisions.ignore`. Documentation: the Queue, Dependencies and Collisions sections of both READMEs, `docs/details.md`, `docs/configuration.md`, `docs/mcp.md`; the flow, architecture and state diagrams show the queue.

### Changed
- The board key line is shorter (`c/r pull`, `u/d/p`) to stay within 80 columns.
- `mcp.allow` accepts `queue` and `queue_rm`.

### Known limits
- The queue moves only while `agentctl watch` runs; `watch` reads the config when it starts.
- Collisions compare file names, not hunks.

## [0.8.0] - 2026-11-02

Documentation and help. The date is the day it was prepared; set it to the merge date.

### Added
- `README.md` rewritten as a project home page, with a Polish counterpart `README.pl.md`: problem, key features, quick start, daily loop, spec format, configuration, board, notifications, model equivalents, MCP, comparison with other tools, safety model, limitations and roadmap.
- Mermaid diagrams (end-to-end sequence, architecture, task states) in both READMEs and in `docs/diagrams.md`.
- `docs/commands.md`: every command, subcommand and option, generated from the command definitions by `npm run docs` (`scripts/gen-docs.ts`). A test fails when the file is out of date.
- `docs/configuration.md`: every key of the global config, the project config and the spec, with type, default and meaning. A test fails when a key in the code is not described, and when a built-in screen pattern differs from the one shown.
- `docs/mcp.md`: the MCP tools, the allow-list, `confirm`, the audit log, install, what has been checked and the limits.
- `docs/details.md`: the long-form sections of the old README (events, notifications, limits and move, window icons, navigation, board, folder trust, stable install and others).
- `agentctl <command> --help` ends with examples for every command; the same examples appear in `docs/commands.md`.
- `CONTRIBUTING.md`, with the rule that closes every milestone.
- Test that relative links and anchors in the documents resolve, and that the README and its Polish counterpart link to each other.
- `package.json`: `description`, `keywords`, `homepage`, `bugs`; `docs` and the Polish README in `files`.

### Changed
- MCP: `status`, `task_spec` and `list_reports` return local times (`startedLocal`, `pulledLocal`, `modifiedLocal`) next to the UTC values, as `status --json` does. A chat had shown the UTC time as the start time.
- `agentctl new --help` mentions the setup commands.
- The lists of accepted config and spec keys are exported constants (used by the tests that check the documentation); behaviour is unchanged.

## [0.7.0] - 2026-11-01

Pull request #7: daily-use reliability, finished tasks in the board, local MCP server.

### Added
- `agentctl mcp`: a local MCP server on stdio (official SDK) for the Claude app, Claude Code and VS Code. Read tools `status`, `peek`, `list_reports`, `get_report`, `pull_ready`, `task_spec`; write tools `send`, `new`, `interrupt`, `close`, `move`, off unless listed in `mcp.allow`, audited in `mcp-audit.log`. `agentctl mcp install` and `uninstall` register it in the desktop app (diff, y/N, dated backup, other servers kept) and in Claude Code; `doctor` checks the registration.
- `agentctl hide` and `unhide`; `board.auto_hide_pulled_dead`.
- `agentctl close` marks the task closed (`closed`, `closed_at`): it leaves `status`, the board, `pull --ready`, `watch` and the window limits. `status --all` lists closed and archived tasks. `agentctl archive [--older-than]` moves the state of closed tasks to the archive folder.
- Board: tasks without a window sit in their own **Finished** section; Enter on one opens a menu; closed tasks have their own section (key `a`).
- State `background`: the agent idle at its prompt while its own shells and monitors run. Its end of turn is not announced and `watch` does not call it waiting.
- `notify.backend` (`auto`, `terminal-notifier`, `osascript`): when terminal-notifier cannot show notifications, the same notification goes out through `osascript`, and terminal-notifier is left alone for an hour. `agentctl notify-test` says which channel carried a test message.
- Navigation: `mouse on` in the agentctl tmux session (`board.mouse`) and a key back to the board from any window (`board.return_key`, default F12).

### Changed
- `board --tmux` and `watch --tmux` start their command as the process of the window, with `remain-on-exit failed`, so a failed start stays on the screen; the board waits for a terminal size, draws even with `CI` set, and logs to `board.log`.
- `mcp install --dry-run` says that nothing was written and names the backup a real run would make.
- The Finished and Closed titles of the board use `+` and `-`, so they are not taken for the selection marker.

### Fixed
- No state folder is created for an orphan window just because it was announced.

## [0.6.0] - 2026-11-01

Pull request #6: event notifications, click-to-window, verdict, limits.

### Added
- Events from the agents themselves: Claude Code hooks (`Notification`, `Stop`, `StopFailure`) through `--settings`, Codex through `-c notify=…` (the user's own `notify` command is forwarded). `agentctl event` records them, updates the task state at once and notifies. `notify.events` and `notify.turn_end` switch them off.
- States `limited` (usage limit used up; `agents.<agent>.limit_patterns`) and `superseded`.
- `agentctl move`: hands a task that hit its limit to the other provider in the same worktree.
- Notifications through `terminal-notifier` with click-to-window (`agentctl attach --switch-client`); the "report ready" text quotes the verdict line of the report (`notify.verdict_pattern`); one transition is announced once, whichever of the event and the watcher sees it first.

### Fixed
- Fixes from the live runs, with tests for events, deduplication, click, verdict, limits and move.
- `doctor` warns when terminal-notifier cannot show notifications yet.

## [0.5.0] - 2026-11-01

Pull request #5: board TUI, attach and peek, window icons, progress.

### Added
- `agentctl board`: a full-screen overview of the tasks (Ink) with a live preview of the selected window and keys to message, interrupt, move, pull and close.
- `agentctl attach` and `agentctl peek`; task names are case-insensitive and a unique prefix is enough.
- `PROGRESS` in `status`: commits over the base and changed files per worktree.
- State icons in front of the tmux window names while `watch` runs (`watch.window_icons`); operations find windows by task name or by tmux window ID.
- `agentctl status --tmux-line` and a task count in the status bar of the agentctl session (`watch --tmux`, `watch.status_line`).

### Fixed
- The status bar needed the pane target `=session:`, and its result must be checked.

## [0.4.0] - 2026-11-01

Pull request #4: pilot fixes.

### Added
- `state_dir`: agentctl's own state (`TASK.md`, `setup.log`, markers) moved out of the folder the agents write to, with an automatic migration; a Codex agent had deleted its `TASK.md` while tidying up.
- States `orphan` (a window without a state file) and `needs-input` (the agent asks a question); `agentctl adopt` restores a lost state file.
- `status` shows the start time in local time; `status --json` keeps the UTC `started` and adds `startedLocal`; the last line skips the agent's footer (`footer_patterns`).
- `bin/agentctl-update`: a stable copy of agentctl as a detached worktree (`npm ci`, `npm link`, `doctor`, restart of the watch window).
- `npm run typecheck`.

### Fixed
- tmux targets that start with `=` are quoted (zsh expands `=word` to a program path).

## [0.3.0] - 2026-11-01

Pull request #3: automation.

### Added
- `agentctl new --clip`, `send --clip` (spec or prompt from the clipboard, a summary and a y/N question; `-y` skips it) and `status --clip`.
- `agentctl pull --ready` (all new reports in one text, marked as pulled, `--all` for the others) and `close` for several tasks at once.
- `agentctl watch`: desktop notifications on state transitions (report ready, question, folder trust, waiting too long, died), a log, and `--tmux` to run it in its own window.

## [0.2.0] - 2026-10-31

Pull request #2: trust wait, setup step and literal links.

### Added
- `new` waits for you to answer the folder-trust dialog of a fresh worktree (`trust_timeout`, `--no-wait-trust`) instead of stopping at it. agentctl still never answers it.
- `setup`: shell commands run in the first worktree before the links, with output in `setup.log`.
- Links without a glob are literal paths and create their parent directories.
- `agentctl new --no-agent`: only worktree, setup and links.

## [0.1.0] - 2026-10-31

Pull request #1: iteration 1, core and CLI.

### Added
- Spec files (YAML header and prompt) and layered configuration (global, project, spec) with validation that reports all mistakes at once.
- `agentctl new` (git worktree, symlinks, environment, tmux window, agent, prompt), `send`, `status`, `pull`, `close`, `interrupt`, `doctor`, `spec example`, `--dry-run` through a recording runner.
- Support for Claude Code and Codex, with effort flags and a guard against auto-accept flags.
- Claude and Codex equivalents table, `new --agent`, switching when a provider's window limit is full, `pin`.
- Task states (`working`, `waiting`, `needs-trust`, `report-ready`, `dead`) and folder-trust detection.
- Per-provider window limits, the `review_of` cross-review rule, an optional mirror of the reports.

[Unreleased]: https://github.com/Setech-pl/agentctl/compare/v0.22.3...HEAD
[0.22.0]: https://github.com/Setech-pl/agentctl/compare/v0.21.0...v0.22.0
[0.20.0]: https://github.com/Setech-pl/agentctl/compare/v0.19.6...v0.20.0
[0.19.1]: https://github.com/Setech-pl/agentctl/compare/v0.19.0...v0.19.1
[0.18.2]: https://github.com/Setech-pl/agentctl/compare/v0.18.0...v0.18.2
[0.11.0]: https://github.com/Setech-pl/agentctl/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/Setech-pl/agentctl/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/Setech-pl/agentctl/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/Setech-pl/agentctl/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/Setech-pl/agentctl/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/Setech-pl/agentctl/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Setech-pl/agentctl/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Setech-pl/agentctl/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Setech-pl/agentctl/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Setech-pl/agentctl/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Setech-pl/agentctl/releases/tag/v0.1.0
