# Hosty: zadania zdalne po SSH

Spec z `host: pc` tworzy worktree, wykonuje setup repozytorium i uruchamia interaktywnego agenta na hoście. Dispatcher trzyma lokalnie stan zadania i kopię raportu. Na hoście potrzebne są Git, tmux, Node, zainstalowane CLI dostawców z wykonanym logowaniem oraz osobne klony repozytoriów. Zdalna instalacja agentctl nie jest potrzebna. Zakładamy konto właściciela: wygenerowane hooki i ustawienia powstają w plikach własnych zadania, bez edycji ustawień użytkownika dostawcy.

Dopisz do istniejącego globalnego configu dispatchera, zachowując pozostałe klucze:

```yaml
hosts:
  pc:
    ssh: owner@pc.local
    port: 22
    work_dir: ~/agentctl-work
    repos:
      app: ~/src/app
    providers: [claude, codex, kimi, glm]
    limits: {claude: 1, codex: 1, kimi: 1, glm: 1}
    # env: {PATH: /home/owner/.local/bin:/usr/local/bin:/usr/bin:/bin}
```

Wpisz tylko dostawców zainstalowanych i zalogowanych na hoście. `env.PATH` udostępnia CLI spoza PATH nieinteraktywnej powłoki SSH. Opcjonalne `identity_file` wskazuje **lokalny** plik klucza. Nie zapisuj tu danych logowania; logowanie dostawcy zostaje na hoście. Dla Windows/WSL podaj adres i przekierowany port SSH WSL, np. `ssh: owner@192.168.2.64`, `port: 2222`. Katalogi domowe dostawców z Maca (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `KIMI_CODE_HOME`, z `env:`, `agents.<p>.env`, `usage.*_dir` lub speca) nigdy nie trafiają na host: zadanie zdalne używa `hosts.<h>.env`, `.agentctl.yaml` projektu na hoście albo domyślnej wartości CLI; `doctor` ostrzega, gdy env hosta wskazuje ścieżkę Maca (`/Users/…`).

Pierwszy klucz zaakceptuj raz we własnym terminalu — `agentctl doctor` wypisuje dokładną komendę — potem sprawdź `agentctl hosts --refresh`. Stałe opcje `BatchMode=yes` i `StrictHostKeyChecking=yes` wykluczają pytania SSH i automatyczne akceptowanie kluczy. Połączenia na hosta są multipleksowane. Każde wywołanie przekazuje skonfigurowaną nazwę hosta; agentctl nie pamięta starego IP.

Zapisz `remote.md`:

```yaml
---
task: PC-SMOKE
host: pc
agent: claude
model: sonnet
effort: high
review: false
repos:
  - path: app
    base: origin/main
    branch: pc-smoke
---
Obejrzyj repozytorium i napisz krótki raport. Nie zmieniaj plików i nie commituj.
```

Uruchom `agentctl new remote.md --no-wait-trust`, potem `agentctl attach PC-SMOKE`. Dla zadania na hoście attach wypisuje komendę `ssh -t … 'tmux attach …'`: uruchom ją i sam potwierdź trust folderu. Pozostaw działający watch (`agentctl watch --tmux`). Ctrl-b d odłącza sesję i wraca do lokalnego terminala; F12 to lokalny skrót boardu, bez przeskakiwania między hostami. Enter na boardzie również pokazuje zdalną komendę attach, a zadanie ma znaczek `[pc]`.

`repos[].path` identyfikuje skonfigurowany klon: nazwą albo ścieżką o takiej końcówce. Agentctl robi tam fetch `origin`, nigdy push, a potem tworzy gałąź lub detached worktree według tych samych zasad base/branch co lokalnie. Preferuj `origin/main` zamiast potencjalnie starego lokalnego `main`. Błąd brakującej bazy podaje domyślną gałąź klonu na hoście. Worktree musi być osobnym katalogiem wewnątrz `work_dir`; domyślnie to `<work_dir>/<repo>-<task>`. Setup pochodzi z `.agentctl.yaml` każdego nowego worktree; jawny setup speca go zastępuje, także pustą listą `[]`. Projektowe linki i env wykonują się na hoście; lokalne pliki projektowe i globalne linki nie są tam kopiowane. Start zdalny, który zawiedzie przed zapisem TASK.md, usuwa utworzone na hoście worktree (i nowe gałęzie); start, który zawiódł później (brak gotowości), zostawia checkout i okno do diagnozy, a ponowienie lub zastąpienie innym agentem z tym samym id zadania przejmuje checkout i najpierw zamyka to okno. Raport zadania na hoście powstaje na hoście w `<work_dir>/reports/<task>/<TASK>.md` i jest kopiowany na Maca do ścieżki `report:` ze speca: prompt jawnie podaje ścieżkę na hoście, a każde wystąpienie ścieżki z Maca (także w formie `~/…`) jest na nią zamieniane. Watch przyjmuje też raport w `<work_dir>/reports/<TASK>/` albo w ścieżce `~/…` ze speca na hoście; skopiowany raport kończy stan `working` i zwalnia rezerwację perf. `peek` i `send` (CLI i MCP) szukają okna zadania na jego hoście, gdy wspólna lista go nie zawiera (próbka nieaktualna lub z pamięci podręcznej), wybierają okno o ID zapisanym w zadaniu zamiast pozostałości o tej samej nazwie i podają sesję hosta (`agentctl-<host>`), gdy okna naprawdę nie ma. Start zdalny, który nie osiągnął gotowości, zapisuje `start-failure-screen.txt` jak lokalny (ostatni ekran z oczekiwania, gdy panelu nie da się odczytać). Watch próbkuje hosty we własnym etapie, niezależnie od lokalnego zbierania statusu; jedna próbka ma limit 30 s, a planowanie zdalnego GC nie blokuje kolejnej próbki. Zbieranie statusu odczytuje kopie zdalne wszystkich zadań hostów równolegle w budżecie 8 s; pojedynczy odczyt ekranu czeka na kopię najwyżej 2 s, więc wolny host nie powoduje już pomijania etapu statusu.

Te same adaptery dostawców obsługują gotowość, trust, pytania, wklejenie i potwierdzenie promptu. Claude/GLM dostają powtarzalną instalację hooków/ustawień własnych zadania, opisaną na starcie. Codex zachowuje notify właściciela i potwierdza wiadomość z nazwanego rolloutu; Kimi używa powiązania state/wire z tym zadaniem. Nieznany protokół Kimi daje tylko stan ekranu i nie potwierdza follow-upu. `peek`, `send` (w tym FIFO Codexa do końca tury), `answer` z tokenem menu, `interrupt`, `close` i `cancel` trafiają do zdalnego okna. Jawne `close --rm-worktree` usuwa zarejestrowane zdalne worktree przez Git bez force; gałąź zostaje.

Zdalny raport kanoniczny to `<work_dir>/reports/<task>/<TASK>.md`. Pole speca `report:` wskazuje **lokalną kopię**, zwykle wewnątrz `config.cache`. Watch kopiuje zmienioną treść oraz sprawdza raport przy końcu zadania i jawnym close/cancel. `get_report`, parser outputs i pull czytają kopię lokalną. Walidacja gałęzi/SHA outputs odbywa się w klonie na hoście i ma cache do odczytów offline. Raport nadal wymaga normalnego protokołu attempt/report-end.

Utrata SSH ustawia `host-unreachable`, zachowuje aktywne zadanie i jego slot, generuje zdarzenie/powiadomienie oraz ponawia połączenie po 5 sekundach, z wykładniczo rosnącą przerwą do 5 minut. Po odzyskaniu połączenia śledzenie wraca. Watch sam nie zamyka zdalnych okien. Jawne operacje zgłaszają awarię połączenia i nie oznaczają wtedy żywego zadania jako zamkniętego/anulowanego.

Host jest uznawany za nieosiągalny tylko przy błędzie samego ssh (kod 255), braku `ssh` albo połączeniu, które nie odpowiedziało na czas; polecenie zdalne, które się nie powiedzie albo przekroczy budżet po odpowiedzi hosta, nigdy nie czyni go nieosiągalnym, cokolwiek wypisze na stderr (0.27.19). ssh działa bez `LANG`, `LANGUAGE` i `LC_*`, więc zwykłe `SendEnv LANG LC_*` w ssh nigdy nie wysyła locale Maca do hosta, który go nie ma (WSL wypisywał `bash: warning: setlocale: LC_ALL: cannot change locale` przy każdym wywołaniu); zdalna powłoka zachowuje własne locale.

Host, który nie odpowiada, odpowiada bez swojego serwera tmux („no server running”, „can't find session” podczas wybudzania) albo z nieudaną listą okien, ma stan nieznany, a nie zniknięte okno: watch zachowuje ostatnie okno i ekran oraz pokazuje „stan nieznany, potwierdzam przed oznaczeniem jako zniknięte”. Okno jest oznaczane jako zniknięte („okno zniknęło bez raportu”) dopiero, gdy jego brak trwa 60 s, także dla zadania, które dopiero wystartowało i którego okna żadna próbka jeszcze nie widziała (0.27.20). Okno, które serwer wypisuje pod nazwą zadania, ale którego nie da się przypisać (pozostałe okno wcześniejszej próby), ma stan nieznany, a próbka zrobiona przed otwarciem okna się nie liczy. `resume` zadania zdalnego pyta host na żywo: gdy jego serwer tmux odpowie bez tego okna, zadanie można wznowić od razu, bez czekania na następną próbkę watch.

Zadanie zdalne liczy się do limitu konta razem z lokalnymi zadaniami i rezerwacjami; `hosts.<name>.limits` dodaje limit host/dostawca.

## 0.23.0: utrzymanie, limity i restart

`limits`, `capacity`, board `L`/`C` oraz `H` pokazują limity hosta obok limitów konta. Blokada dostawcy obejmuje lokalną i zdalną kolejkę, również starty bezpośrednie; niedostępne zadania zachowują sloty. Watch mierzy wolne miejsce w `work_dir` każdego hosta; capacity/board wskazują nazwę hosta, a zmiana progu dysku generuje zdarzenie. Nieznany lub stary odczyt pozostaje n/d.

`agentctl move TASK --host pc` albo `--host local` zmienia lokalizację wyłącznie nieuruchomionego zadania w kolejce. Podgląd i potwierdzenie y/N zachowują ID, priorytet, pozycję, zależności, prompt i dostawcę. Zadania uruchomione, startujące, retry/reuse oraz automatyczne review nie zmieniają lokalizacji. Pliki nie są przesyłane. Do przejścia w obie strony podaj w oryginalnym specu lokalną bezwzględną `repos[].path`, której końcówka odpowiada klonowi hosta, i skonfiguruj lokalny `worktree_root`. Oryginalna lokalna ścieżka worktree zostaje zachowana; host używa własnej domyślnej.

`gc --preview` mierzy zdalne worktree i pliki własne zakończonych zadań po SSH, z budżetem 5 s/100 000 wpisów i limitem transportu 10 s na hosta. Cache jest ważny 60 s; podgląd z cache pomija brakujące/stare dane z wyjaśnieniem. Jawny podgląd CLI odświeża dane. `gc --apply` i MCP `gc` wymagają zwykłego potwierdzenia właściciela. Przed każdym usunięciem host ponownie sprawdza własność zadania, okna, użycie współdzielone/linki, rejestrację i czystość worktree, chronione main/master oraz wiek cache. Git nigdy nie używa force. Obce katalogi, symlinki i raporty (*.md, również zagnieżdżone) zostają. Zdalne gałęzie oraz lokalne kopie raportów/stanu nie są usuwane przez zdalny GC. Awaria SSH lub przekroczenie budżetu zachowuje cel i wyjaśnia pominięcie.

Po restarcie watch odnajduje zdalne okna po ID zadania, aktualizuje ID tmux i obserwuje istniejącego agenta bez uruchamiania drugiego. `resume TASK` odtwarza rzeczywiście brakujące okno na hoście, z jego hookami i ścieżką raportu; niedostępny host nigdy nie oznacza pustego tmux. Utracony lokalny TASK.md odtwarza `adopt TASK --host pc --report /bezwzgledna/lokalna/kopia/TASK.md --agent claude --model sonnet --effort high`, identyfikując istniejące zdalne okno. Dodaj `--worktree /zdalny/worktree`, jeśli znasz ścieżkę; `--remote-report` zmienia domyślną ścieżkę zdalnego raportu. Adopt nie odzyskuje oryginalnego promptu. Zdalne review zamawiaj osobnym zadaniem (`review: false`).

Jawne `resume` właściciela zachowuje zachowanie 0.22.4: blokada dostawcy zatrzymuje kolejkę, a resume nadal sprawdza sloty konta i hosta.

## Pierwszy rzeczywisty test PC: WSL2 → Windows → Mac

Użyj Ubuntu WSL2 jako **krzet**, adresu Windows **192.168.2.64** i zewnętrznego portu SSH **2222**. Poniższe komendy wykonuje właściciel; uruchamiają jedno rzeczywiste zadanie Claude. Klony i worktree trzymaj w linuksowym systemie plików WSL.

1. **WSL, jednorazowo:** zainstaluj Node >=22.14.0 (sprawdź `node --version`; w razie potrzeby skorzystaj z [instalatora Node](https://nodejs.org/en/download)), a następnie:

   ```sh
   sudo apt-get update
   sudo apt-get install -y openssh-server git tmux
   sudo ssh-keygen -A
   sudo service ssh start
   # Z systemd: sudo systemctl enable --now ssh
   mkdir -p ~/.ssh ~/src ~/agentctl-work
   chmod 700 ~/.ssh
   npm install -g @anthropic-ai/claude-code
   claude
   # Zaloguj się, potem wyjdź z CLI.
   git clone https://github.com/Setech-pl/agentctl.git ~/src/agentctl
   ```

   Wklej publiczny klucz Maca do `~/.ssh/authorized_keys` i ustaw `chmod 600 ~/.ssh/authorized_keys`. `whoami` ma pokazać `krzet`, a `ss -lnt` — SSH na porcie 22. Jeśli potrzebujesz systemd, dopisz `[boot]` / `systemd=true` do `/etc/wsl.conf`, wykonaj `wsl --shutdown` w Windows i otwórz Ubuntu ponownie. Nie zamykaj WSL podczas pracy zadań.

2. **Windows, PowerShell jako administrator, jednorazowo:** zmień `Ubuntu`, jeśli `wsl -l -v` pokazuje inną nazwę dystrybucji.

   ```powershell
   $pcWslIp = ((wsl -d Ubuntu hostname -I).Trim() -split '\s+')[0]
   netsh interface portproxy add v4tov4 listenaddress=192.168.2.64 listenport=2222 connectaddress=$pcWslIp connectport=22
   New-NetFirewallRule -DisplayName 'agentctl WSL SSH 2222' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 2222 -Profile Private -RemoteAddress LocalSubnet
   netsh interface portproxy show v4tov4
   ```

   Po restarcie Windows/WSL otwórz Ubuntu, uruchom SSH, pobierz nowe IP WSL i popraw cel przekierowania:

   ```powershell
   $pcWslIp = ((wsl -d Ubuntu hostname -I).Trim() -split '\s+')[0]
   netsh interface portproxy set v4tov4 listenaddress=192.168.2.64 listenport=2222 connectaddress=$pcWslIp connectport=22
   Test-NetConnection 192.168.2.64 -Port 2222
   ```

   Zarezerwuj LAN IP Windows w DHCP. Jeśli zmieni się również ten adres, popraw `listenaddress` i `hosts.pc.ssh`. Adres NAT WSL różni się od adresu LAN Windows. Źródła: Microsoft [sieć WSL](https://learn.microsoft.com/windows/wsl/networking) i [systemd](https://learn.microsoft.com/windows/wsl/systemd).

3. **Mac, jednorazowo:** jeśli nie masz klucza, wykonaj `ssh-keygen -t ed25519`; jego plik `.pub` zainstaluj w WSL jak wyżej. Uruchom `ssh -p 2222 krzet@192.168.2.64`, porównaj fingerprint z WSL (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`), zaakceptuj i wyjdź. Sprawdź dostęp bez pytań:

   ```sh
   ssh -o BatchMode=yes -p 2222 krzet@192.168.2.64 'whoami; tmux -V; node --version; command -v claude'
   ```

   Dopisz do istniejącego configu Maca, zwykle `~/.agentctl/config.yaml`:

   ```yaml
   hosts:
     pc:
       ssh: krzet@192.168.2.64
       port: 2222
       work_dir: /home/krzet/agentctl-work
       repos: {agentctl: /home/krzet/src/agentctl}
       providers: [claude]
       limits: {claude: 1}
       env: {PATH: /home/krzet/.local/bin:/usr/local/bin:/usr/bin:/bin}
   ```

   Jeśli Node/Claude są w prefiksie nvm/npm, zastąp `env.PATH` wynikiem `printf '%s\n' "$PATH"` z WSL i ponów test nieinteraktywnego SSH. Zapisz `pc-smoke.md`:

   ```yaml
   ---
   task: PC-SMOKE-1
   host: pc
   agent: claude
   model: sonnet
   effort: high
   review: false
   setup: []
   repos: [{path: agentctl, base: origin/main, branch: pc-smoke-1}]
   ---
   Odczytaj package.json i podaj w raporcie nazwę pakietu oraz wersję. Nie zmieniaj plików i nie commituj.
   ```

   Wykonaj `agentctl hosts --refresh`, `agentctl watch --tmux`, potem `agentctl new pc-smoke.md --no-wait-trust`. Uruchom dokładną komendę SSH wypisaną przez `agentctl attach PC-SMOKE-1`, potwierdź trust folderu i odłącz się Ctrl-b d. Sprawdź `[pc]`/`H` na boardzie i `agentctl pull PC-SMOKE-1`. Na koniec zamknij zadanie i obejrzyj plan GC przed jego wykonaniem.

## Rozwiązywanie problemów

| Objaw | Sprawdzenie / naprawa właściciela |
| --- | --- |
| host-key-unknown | Uruchom jednorazową komendę SSH z doctora i porównaj fingerprint na hoście przed akceptacją. |
| HOST KEY CHANGED | Najpierw sprawdź fingerprint i adres; po potwierdzonej reinstalacji usuń wyłącznie stary wpis: `ssh-keygen -R '[192.168.2.64]:2222'`, potem połącz się ręcznie. Nie wyłączaj strict checking. |
| auth-failed / Permission denied | Sprawdź SSH BatchMode, użytkownika krzet, uprawnienia authorized_keys, właściwy klucz/ssh-agent lub lokalne identity_file. Logowanie Windows nie loguje do WSL. |
| Connection refused / timeout po restarcie | Otwórz WSL i uruchom sshd; popraw IP WSL w portproxy, sprawdź LAN IP Windows, regułę Private i port 2222. |
| Brak tmux | Zainstaluj go wewnątrz WSL; sprawdź `ssh -p 2222 krzet@192.168.2.64 'tmux -V'`. |
| Brak CLI / wylogowany dostawca | Zainstaluj i zaloguj jako krzet w WSL, nie w Windows ani jako root. Sprawdź nieinteraktywny PATH, uruchom CLI ręcznie. Plik danych logowania nie dowodzi ważności tokenu. |
| DEGRADED: `node -v (exit 134): dyld[…]: Library not loaded: …libsimdjson….dylib` | Każda próbka hosta (i samego Maca) uruchamia `node -v` razem z możliwościami hosta (cache 60 s, w limicie czasu próbki), a `npm -v` najwyżej co 5 minut (od razu, gdy node zawodzi lub zmienił wersję albo host jest zdegradowany). Narzędzie zainstalowane, ale niedziałające oznacza host jako zdegradowany w `hosts` i w widoku `H` tablicy, z pierwszą linią stderr, a nowe starty wymagające setupu na tym hoście czekają (`[pc] host zdegradowany: …`) zamiast kolejno padać na setupie; starty read-only nie są wstrzymywane. Brakujące narzędzie widać tylko jako `missing`. Napraw instalację (Homebrew: `brew reinstall node` albo `brew link --overwrite node`); następna próbka wznawia starty. CLI, które z obecnego staje się nieobecne (jego `--version` zawodzi), jest zapisywane raz jako zdarzenie `host-toolchain` ze stderr launchera. |
| GC pomija cel | Przeczytaj powód; zakończ/zamknij zadanie, commituj zamierzone zmiany, rozwiąż linki albo poczekaj na wymagany wiek. Bez force. |
| Zadanie nie startuje | Sprawdź blokadę/limit konta i limit hosta w `limits`/`capacity`; hold dostawcy obejmuje także zdalną kolejkę. |

## 0.23.1: bezpieczeństwo i dopuszczanie startów

Zachowanie 0.22.5–0.22.8 obejmuje także hosty: pin/unpin i GC `--keep TASK`, zachowanie cache domyślnie (usuwanie wymaga `--include-cache`), `keep_cache`, referencje artefaktów raportu i kontrolę niewysłanych commitów w każdym zdalnym worktree. Zdalny GC nigdy nie wymusza usunięcia zmian/commitów, także przy lokalnym force. Pin i keep są ponownie sprawdzane przy wykonaniu planu. Referencje cache są sprawdzane zachowawczo w raporcie hosta i lokalnej kopii; niejednoznaczność chroni dane.

Podgląd kolejki korzysta z pomiaru zdrowia hosta nie starszego niż 60 sekund dla jego `work_dir`; brak/stary/nieznany pomiar blokuje start. Start wstrzymany tylko dlatego, że pomiar jego hosta (albo pomiar możliwości) jest stary, sam mierzy ten host: z limitem (12 s), najwyżej co 30 s na host, poza blokadą startów, i dopisuje wynik do cache hostów; zdegradowany watch, który pomija etapy hostów, ani wolny pomiar lokalny nie zostawia już zdalnych startów na „brak świeżej próbki hosta” (0.27.19). Przed zmianami worktree/setup start bezpośredni i z kolejki odczytuje świeże liczniki systemu plików hosta (najbliższego istniejącego rodzica, jeśli work_dir jest nowy). Dyspozytor nie sprawdza zdalnej ścieżki lokalnie. Harmonogram szczytu i globalne blokady działają przed zdalnym setupem; działające zadania i jawne wznowienie właściciela zachowują opisane reguły. Przewinięcie menu nie unieważnia tokena answer przy niezmienionym pytaniu i wybranej opcji. Snapshot status/capacity zachowuje host i zapisany pomiar jego dysku, bez SSH i skanowania zadań.

Zdalne linki domyślne projektu mają tę samą kontrolę zamkniętych zadań i wyłączenie przez `links: []` co lokalne; `{worktree:repo}` wskazuje repo ze specyfikacji.

## Dwie maszyny: Mac + PC/WSL

Na Macu działa jeden dyspozytor, watch, tablica, WALL i MCP dla wszystkich czatów. PC uruchamia zadania i ich drzewa robocze w Ubuntu WSL. Na Macu:

```sh
cd ~
agentctl hosts add pc --ssh krzet@192.168.2.64 --port 2222
agentctl hosts doctor pc
```

W WSL uruchom sshd, zainstaluj tmux, Git, Node i rsync, utwórz `work_dir`, sklonuj repozytoria i zaloguj Claude oraz Codex. Doctor sprawdza BatchMode, nieinteraktywny PATH, dyski WSL i Windows, PowerShell, Windows Node oraz Chrome/Edge. W Windows wykonaj polecenia portproxy i zapory podane przez doctor. Odśwież portproxy po zmianie adresu WSL. Do pobierania z Maca włącz na nim Zdalne logowanie oraz sprawdź połączenie SSH z WSL w BatchMode. Na hoście roboczym użyj rsync 3. Na Macu działa też systemowy rsync (openrsync od macOS 15 albo rsync 2.6.9): agentctl raz pyta `rsync --version` i tam, gdzie brakuje `--protect-args`, zamiast tego escapuje ścieżkę zdalną dla zdalnej powłoki (RSYNCARGS0337).

```yaml
placement: {default: auto, prefer: [pc, local], failover_after: 10m}
hosts:
  local:
    repos: {hems: ~/Projects/hems}
  pc:
    ssh: krzet@192.168.2.64
    port: 2222
    work_dir: ~/agentctl-work
    repos: {hems: ~/src/hems}
    providers: [claude, codex]
    limits: {claude: 1, codex: 1}
    max_total: 2
    load_threshold: 25
    sync: fetch-back
    mac_ssh: owner@macbook.local
    trust_work_dir: true
    availability:
      windows: ["mon 01:00-08:00", "tue 01:00-08:00", "wed 01:00-08:00", "thu 01:00-08:00", "fri 01:00-08:00", "sat 01:00-08:00", "sun 01:00-08:00"]
      processes: [ComfyUI, ExampleGame.exe]
      gpu_busy_pct: 70
      yield: stop-new
perf: {wait_max: 30m, max_artifact_mb: 2048, holder_wait_max: 15m}
```

- `host: auto` sprawdza globalne miejsce na koncie, limity hosta, klon, zainstalowany CLI i logowanie (start wstrzymuje tylko potwierdzone wylogowanie; `loggedIn: unknown`, np. `claude-glm` bez sprawdzenia logowania, startuje, a powód rozmieszczenia mówi, że logowanie jest nieznane), próbkę z ostatniej minuty, dysk, obciążenie i dostępność. Preferuje host powiązanego worktree, potem wybiera najmniej zajęty host i rozstrzyga remis przez `placement.prefer`. Przy niedostępnym PC kolejka czeka na lokalny start do upływu `failover_after`. Uruchomione zadanie zostaje na swoim hoście. Host zdalny jest wybierany tylko wtedy, gdy może pobrać każdą bazę: klon na Macu ma `origin/<baza>` (wypchniętą) lub `refs/remotes/<host>/<baza>` (pobraną z tego hosta), albo host ma `mac_ssh`. Baza istniejąca tylko jako lokalna gałąź klonu na Macu nigdy nie trafia na taki host; podgląd queue/new pokazuje `WARNING: host auto skips [pc] …` (a przy jawnym `host: pc` mówi, że start się nie uda, i podaje poprawkę: wypchnij gałąź, ustaw `mac_ssh` albo użyj `host: local`).
- `host: auto` nigdy nie wysyła zlecenia na host, na którym nie istnieją podane w nim ścieżki bezwzględne (HOSTPATH0343). Ścieżka w katalogu domowym (`/Users/<nazwa>/…`, `/home/<nazwa>/…`, `C:\Users\<nazwa>\…`) należy do hosta, którego to katalog domowy: `$HOME` Maca albo próbkowany `$HOME` hosta (bez próbki: katalog domowy jego `work_dir` i klonów). Sprawdzane są prompt, `repos[].worktree` i raport; ścieżki repozytorium (mapowanej przez `hosts.<h>.repos`) i raportu (przepisywanej na ścieżkę lustra na hoście) agentctl tłumaczy sam przy starcie zdalnym, więc się nie liczą. Podgląd kolejki pokazuje `host auto skips [pc] ścieżki z innego hosta: /Users/… (prompt) → local`; zlecenie ze ścieżkami dwóch hostów czeka, a powód wstrzymania je wymienia. Jawny `host:` zostaje, a podgląd ostrzega. Ścieżki istniejące na każdym hoście pisz jako `~/…`. Zadanie perf w kolejce w swoim oknie rezerwacji (od chwili, gdy czeka na zwolnienie hosta, do `perf.wait_max`) trzyma każde zlecenie `host: auto` z dala od swojego hosta, także gdy jego własny start jest wstrzymany – tak jak już robił `new`.
- Bez pola `host` pierwszeństwo ma `placement.chats` (np. `{"chat:mac-tools": local}`), potem `placement.cohorts`, potem `placement.default` (początkowo `local`). Przypnij `pc` do Windows/GPU i `local` do Keychain. `reuse_worktree: TASK` wymaga zamknięcia zadania źródłowego i korzysta z jego hosta oraz katalogu.
- Wpis `hosts.local` z kluczem `ssh` to zwykły host SSH o nazwie `local` ze starszej konfiguracji, a nie ustawienia dyspozytora: jawne `host: local` trafia na ten host SSH, a `placement.default: local` i specyfikacje bez `host` zostają na dyspozytorze. Zmień jego nazwę (np. `old-pc`), aby używać `hosts.local` dla limitów samego dyspozytora.
- Watch pobiera gałąź zadania na Maca przy raporcie i zamknięciu. Rozbieżna lub aktualnie używana gałąź Maca zostaje zachowana, a gałąź PC jest w `refs/remotes/pc/<gałąź>`. Zdarzenie wskazuje konflikt. Opcjonalne `fetch_remote: pc` wskazuje istniejący remote Git. `mac_ssh` pozwala PC pobrać bazę z Maca, także przy `base_task`. `sync: off` wyłącza oba kierunki.
- `agentctl hosts pause pc --until 18:00` (również ISO lub `3h`) rezerwuje PC. `agentctl hosts resume pc` zwalnia ręczną rezerwację. Klawisz `H` i numer hosta przełączają rezerwację na tablicy. W MCP dodaj `hosts_pause` i `hosts_resume` do `mcp.allow` i użyj podglądu oraz potwierdzenia. Mac ma tę samą politykę pod `hosts.local.availability`. Okna używają czasu lokalnego Maca. `stop-new` zostawia pracujące zadania, a `pause-all` wstrzymuje ich drzewa procesów i wznawia po zwolnieniu hosta.
- Po sprawdzeniu katalogu włącz `trust_work_dir: true` dla Codexa. Dla Claude zdarzenie `needs-trust` podaje polecenie SSH/tmux potrzebne do potwierdzenia w oknie.

### Pomiary wydajności Windows

```sh
cd ~
agentctl queue ~/specs/PERF-HEMS.md
```

```yaml
---
task: PERF-HEMS
agent: codex
class: perf
host: pc
repos: []
at: "03:00"
on_pass: HEMS-INTEGRATE-*
artifacts: [{from_task: HEMS-BUILD, path: dist, dest: dist}]
results: results
---
Uruchom pomiar HEMS w Windows przez ~/src/hems/scripts/perf/win/measure.ps1 na przesłanym dist/.
Zapisz wyniki w results/ oraz werdykt wydajności w raporcie.
```

Zlecenie czeka na najbliższą 03:00 czasu Maca oraz raport integracji z werdyktem PASS dla wskazanej kohorty lub wzorca zadania. `start_after` przyjmuje datę ISO. Gotowy perf rezerwuje cały PC do końca pomiaru. Po `perf.wait_max` rezerwacja jest zwalniana (inne zadania startują), a zlecenie startuje samo, gdy PC nie ma działającego zadania; `agentctl queue retry PERF-HEMS` (lub MCP `queue_retry`) od razu zdejmuje wstrzymanie. Każde wstrzymanie kolejki jest sprawdzane w każdym ticku watch i znika samo, gdy jego przyczyna ustąpi. Rsync z weryfikacją sum kontrolnych przenosi katalog z buildem, z worktree zadania Maca lub ze ścieżki absolutnej. Wyniki trafiają do `PERF-HEMS.results/` obok raportu, po czym PC usuwa przesłany build. Dyspozytor transportuje wyniki, a zadanie ocenia regresję. Działające zadanie perf trzyma host na wyłączność aż do raportu, zamknięcia, anulowania lub martwego okna; `status`, board i `hosts` pokazują, kto trzyma rezerwację, od kiedy i w jakim stanie (np. „needs-trust – czeka na zaufanie folderu”). Gdy posiadacz czeka na właściciela dłużej niż `perf.holder_wait_max` (domyślnie 15m), agentctl mówi o tym raz (powiadomienie i notatka WALL). Spec `perf: {exclusive: false}` zachowuje harmonogram perf, ale dzieli host z innymi zadaniami.

Od 0.27.8 zadanie zdalne, którego okno zniknęło przy osiągalnym hoście, ma stan `dead` (wznów je albo zamknij), a nie `needs-input`;
`resume` sprawdza zdalne worktree jednym poleceniem SSH na host, więc wywołanie MCP mieści się w budżecie odpowiedzi; sonda hosta
czyta wersję CLI z pierwszego wiersza z numerem wersji (`2.1.332 (Claude Code)`); a nieudane zdalne `git worktree add` pokazuje
własny wiersz błędu Gita (`fatal: …`) zamiast wiersza postępu "Preparing worktree (checking out …)".
