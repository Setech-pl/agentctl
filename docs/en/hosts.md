# Hosts: remote tasks over SSH

A spec with `host: pc` runs its worktree, repository setup and interactive agent on the configured host. The dispatcher keeps task state and the local report mirror. Install Git, tmux, Node and the selected provider CLI on the host, log in as the SSH owner, and keep a separate clone of each repository there. No remote agentctl installation is needed. The owner account is assumed: generated hooks and settings belong to that account and are installed in task-owned files, without editing the owner's provider settings.

Add to the dispatcher's existing global config (keep its other keys):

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

List only installed/logged-in providers. `env.PATH` can expose CLIs installed outside the noninteractive SSH shell's PATH. `identity_file` is an optional **local** key path. Never put credentials in this config; provider login stays on the host. For Windows/WSL use the SSH endpoint and forwarded port of WSL, e.g. `ssh: owner@192.168.2.64`, `port: 2222`. Provider homes of the Mac (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `KIMI_CODE_HOME`, from `env:`, `agents.<p>.env`, `usage.*_dir` or a spec) are never forwarded to a host: a host task uses `hosts.<h>.env`, the host project `.agentctl.yaml`, or the CLI default; `doctor` warns when a host env value points at a Mac path (`/Users/…`).

Accept a first-time SSH key once in your own terminal (`agentctl doctor` prints the command), then check `agentctl hosts --refresh`. Agentctl fixes `BatchMode=yes` and `StrictHostKeyChecking=yes`; unknown, changed and unauthenticated hosts never prompt or auto-accept. Each host reuses one multiplexed SSH channel. The configured hostname is passed on every call, without an IP cache.

Save a spec as `remote.md`:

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
Inspect the repository and write a short report. Do not change files or commit.
```

Run `agentctl new remote.md --no-wait-trust`, then `agentctl attach PC-SMOKE`: for a host task it prints the `ssh -t … 'tmux attach …'` command. Run that command, approve the folder trust yourself, and leave watch running (`agentctl watch --tmux`). Detach with Ctrl-b d to return to your local terminal; F12 is the local board key and does not jump between hosts. Board Enter also shows the remote attach command and the task carries a `[pc]` badge.

`repos[].path` names a configured clone (its name or a path whose basename is that name). Agentctl fetches `origin` there, never pushes, then creates a branch or detached checkout using the same base/branch rules as local tasks. Prefer `origin/main` over a potentially stale local `main`. Missing bases identify the host clone's default branch. Worktrees must be separate directories inside `work_dir`; defaults are `<work_dir>/<repo>-<task>`. Setup is read from each new worktree's `.agentctl.yaml`; an explicit spec setup overrides it, including `[]`. Remote project links and environment run on the host; local project files and global links are not copied there. A remote start that fails before its TASK.md exists removes the worktrees (and new branches) it created on the host; a start that failed later (readiness timeout) keeps its checkout and window for diagnosis, and a retry or a replacement with another agent and the same task id takes the checkout over and closes that window first. The report of a host task is written on the host to `<work_dir>/reports/<task>/<TASK>.md` and mirrored to the spec `report:` path on the Mac: the prompt names the host path explicitly and every mention of the Mac path (also as `~/…`) is rewritten to it. Watch also accepts a report under `<work_dir>/reports/<TASK>/` or at the spec `~/…` path on the host; the mirrored report ends `working` and frees a perf reservation. `peek` and `send` (CLI and MCP) look a host task up on its host when the shared listing has no window for it (a stale or cached sample), prefer the window ID the task recorded over a leftover window of the same name, and name the host session (`agentctl-<host>`) when the window is really gone. A remote start that fails readiness saves `start-failure-screen.txt` like a local one (the last screen the readiness wait saw when the pane cannot be read). Watch samples hosts in its own stage, independent of local status collection; one sample is bounded (30 s) and the remote GC planning never holds the next sample back. Status collection reads the remote mirrors of all host tasks together within a budget (8 s); a capture waits at most 2 s for its mirror, so a slow host no longer makes watch skip status collection.

The existing provider adapters handle readiness, trust, questions, prompt paste and delivery verification. Claude/GLM receive task-owned, repeatable hook/settings installation, reported at start. Codex preserves the owner's notify command and uses its named rollout for exact delivery proof; Kimi uses its task-bound state/wire protocol. Unknown Kimi protocols provide screen state only and cannot acknowledge a follow-up. `peek`, `send` (including Codex FIFO until turn end), token-bound `answer`, `interrupt`, `close` and `cancel` route to the remote window. An explicit `close --rm-worktree` removes a registered remote worktree through Git without force; branches stay.

The canonical remote report is `<work_dir>/reports/<task>/<TASK>.md`. The spec's `report:` remains the **local mirror** (normally under `config.cache`). Watch copies changed content and samples again when the task ends or is explicitly closed/cancelled; `get_report`, outputs parsing and pull read that mirror. Outputs branch/SHA checks run against the host clone and cache their validation for offline reads. The report must follow the normal attempt/report-end protocol.

SSH loss changes the task to `host-unreachable`, keeps it active and occupying a slot, emits an event and notification, and retries after 5 seconds with exponential backoff capped at 5 minutes. Tracking resumes when the host answers. Watch never closes remote windows by itself. Explicit operations report connection failures without marking a live remote task closed/cancelled.

A host counts as unreachable only on ssh's own failure (exit 255), a missing `ssh`, or a connection that never answered in time; a remote command that fails, or that ran past its budget after the host answered, never makes it unreachable, whatever its stderr says (0.27.19). ssh runs without `LANG`, `LANGUAGE` and `LC_*`, so ssh's usual `SendEnv LANG LC_*` never sends the Mac's locale to a host that lacks it (WSL printed `bash: warning: setlocale: LC_ALL: cannot change locale` on every call); the remote shell keeps its own locale.

A host that does not answer, or answers without its tmux server ("no server running", "can't find session" while it wakes from sleep) or with a failed listing, is unknown, never a vanished window: the watch keeps the last window and screen and shows "stan nieznany, potwierdzam przed oznaczeniem jako zniknięte". A window is marked gone ("okno zniknęło bez raportu") only when its absence lasts 60 s, also for a task that has just started and whose window no sample has seen yet (0.27.20). A window the server lists under the task's name but cannot attribute (a leftover window of an earlier attempt) is unknown, and a sample taken before the window was opened does not count. `resume` of a remote task asks the host live: when its tmux server answers without the window, the task is resumable at once, before the watch's next sample.

Every remote task uses the provider account limit alongside local tasks and reservations; `hosts.<name>.limits` adds a host/provider cap. See the complete maintenance and restart behavior below.

## 0.23.0 maintenance, limits and restart

`limits`, `capacity`, board `L`/`C` and `H` show per-host provider caps alongside the shared account limits. A provider hold applies to local and remote queue entries, including direct starts; unreachable tasks retain their slots. Watch samples disk free space in each host's `work_dir`; capacity/board show the host name, and disk threshold changes emit events. Unknown or stale host samples are n/d, never presented as current free space.

Use `agentctl move TASK --host pc` or `--host local` for a queued, never-started task. The preview and y/N confirmation preserve its ID, priority, position, dependencies, prompt and provider. Running, starting, retry/reuse and automatic-review entries cannot change location. No files are transferred. Use a local absolute `repos[].path` whose basename matches a host clone and configure local `worktree_root` for a round trip; the original local worktree path is retained while the remote location uses its own default.

`gc --preview` measures finished remote worktrees and task-owned settings/cache over SSH, with a 5-second/100,000-entry walk budget and a 10-second transport ceiling per host. Measurements are cached for 60 seconds; cached previews skip missing/stale samples with a reason. Explicit CLI previews refresh them. `gc --apply` and MCP `gc` require the normal owner confirmation. Every removal rechecks task ownership, active windows, shared/link references, registered clean worktrees, protected main/master and cache age on the host. Git worktree removal is never forced. Unknown directories, symlinks and reports (*.md, including nested reports) stay; remote branch deletion and local mirror/state deletion are outside remote GC. A budget or SSH failure keeps the target and explains the skip.

After watch restarts it rediscovers remote windows by task ID, refreshes their tmux IDs and resumes observation without launching a second agent. `resume TASK` recreates a genuinely missing remote window, with remote hooks and report instructions; an offline host is never treated as an empty tmux server. If local TASK.md was lost, `adopt TASK --host pc --report /absolute/local/mirror/TASK.md --agent claude --model sonnet --effort high` identifies the existing remote window. Supply `--worktree /remote/worktree` when known; `--remote-report` overrides the standard remote report path. Original prompt history cannot be reconstructed by adopt. Remote automatic reviews remain explicit separate tasks (`review: false`).

An explicit owner `resume` preserves the 0.22.4 behavior: provider holds gate the queue; resume still checks account and host slots.

## First real PC test: WSL2 → Windows → Mac

Use WSL2 Ubuntu as user **krzet**, Windows LAN address **192.168.2.64**, SSH exposed at **2222**. Commands below are owner actions; they launch one real Claude task. Keep repository clones and worktrees in WSL's Linux filesystem.

1. **WSL, once:** install SSH/Git/tmux and a supported Node (>=22.14.0; check `node --version`, follow the [Node installation guide](https://nodejs.org/en/download) if missing). Then:

   ```sh
   sudo apt-get update
   sudo apt-get install -y openssh-server git tmux
   sudo ssh-keygen -A
   sudo service ssh start
   # With systemd enabled: sudo systemctl enable --now ssh
   mkdir -p ~/.ssh ~/src ~/agentctl-work
   chmod 700 ~/.ssh
   npm install -g @anthropic-ai/claude-code
   claude
   # Complete login, then exit the CLI.
   git clone https://github.com/Setech-pl/agentctl.git ~/src/agentctl
   ```

   Put the Mac's public SSH key into `~/.ssh/authorized_keys` on WSL and run `chmod 600 ~/.ssh/authorized_keys`. Verify `whoami` prints `krzet` and `ss -lnt` shows SSH on port 22. Enable systemd by adding `[boot]` / `systemd=true` to `/etc/wsl.conf` if needed, then run `wsl --shutdown` from Windows and reopen Ubuntu; do not shut WSL down while tasks run.

2. **Windows Administrator PowerShell, once:** replace `Ubuntu` if `wsl -l -v` shows a different distribution name.

   ```powershell
   $pcWslIp = ((wsl -d Ubuntu hostname -I).Trim() -split '\s+')[0]
   netsh interface portproxy add v4tov4 listenaddress=192.168.2.64 listenport=2222 connectaddress=$pcWslIp connectport=22
   New-NetFirewallRule -DisplayName 'agentctl WSL SSH 2222' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 2222 -Profile Private -RemoteAddress LocalSubnet
   netsh interface portproxy show v4tov4
   ```

   After a Windows/WSL reboot, reopen Ubuntu, start SSH, obtain its new IP and update the forwarding target:

   ```powershell
   $pcWslIp = ((wsl -d Ubuntu hostname -I).Trim() -split '\s+')[0]
   netsh interface portproxy set v4tov4 listenaddress=192.168.2.64 listenport=2222 connectaddress=$pcWslIp connectport=22
   Test-NetConnection 192.168.2.64 -Port 2222
   ```

   Reserve the Windows LAN IP in DHCP. If that IP changes too, update `listenaddress` and `hosts.pc.ssh`. WSL NAT IP and Windows LAN IP are different. See Microsoft's [WSL networking](https://learn.microsoft.com/windows/wsl/networking) and [systemd setup](https://learn.microsoft.com/windows/wsl/systemd).

3. **Mac, once:** `ssh-keygen -t ed25519` if you have no key; install its `.pub` in WSL as above. Run `ssh -p 2222 krzet@192.168.2.64`, verify the fingerprint on WSL (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`), accept it, then exit. Verify unattended access:

   ```sh
   ssh -o BatchMode=yes -p 2222 krzet@192.168.2.64 'whoami; tmux -V; node --version; command -v claude'
   ```

   Add this to the existing Mac config (normally `~/.agentctl/config.yaml`):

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

   If Node/Claude were installed with nvm/npm under another prefix, replace `env.PATH` with the WSL output of `printf '%s\n' "$PATH"`; verify the same noninteractive SSH check again. Save `pc-smoke.md`:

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
   Read package.json and report its package name and version. Do not change files or commit.
   ```

   Run `agentctl hosts --refresh`, `agentctl watch --tmux`, then `agentctl new pc-smoke.md --no-wait-trust`. Run the exact SSH command printed by `agentctl attach PC-SMOKE-1`, approve folder trust, and detach with Ctrl-b d. Verify `[pc]`/`H` on the board and `agentctl pull PC-SMOKE-1`. Finally close the task and preview GC; review the plan before applying it.

## Troubleshooting

| Symptom | Owner check / remedy |
| --- | --- |
| host-key-unknown | Run doctor's one-off SSH command and verify the fingerprint on the host before accepting. |
| HOST KEY CHANGED | Verify the host fingerprint/address first; after a confirmed reinstall, remove only the old entry with `ssh-keygen -R '[192.168.2.64]:2222'`, reconnect manually. Never disable strict checking. |
| auth-failed / Permission denied | Test BatchMode SSH; verify user krzet, authorized_keys permissions, the correct key/ssh-agent or local identity_file. Windows SSH credentials do not log into WSL. |
| Connection refused / timeout after reboot | Start WSL and sshd; refresh portproxy's WSL IP, check the Windows LAN IP, Private firewall rule and port 2222. |
| tmux missing | Install tmux inside WSL, then verify `ssh -p 2222 krzet@192.168.2.64 'tmux -V'`. |
| Provider missing / logged out | Install and log in as krzet inside WSL, not Windows or root. Verify the noninteractive PATH; run the CLI manually to log in. Health login detection is best effort; a credential file does not prove token validity. |
| DEGRADED: `node -v (exit 134): dyld[…]: Library not loaded: …libsimdjson….dylib` | Each host sample (and the Mac's own) runs `node -v` with its capabilities (cached 60 s, under the sample's timeout) and `npm -v` at most every 5 minutes (at once when node fails or changes, or the host is degraded). A tool that is installed but cannot run marks the host degraded in `hosts` and board `H` with its first stderr line, and new starts that need a setup on that host wait (`[pc] host zdegradowany: …`) instead of failing setup after setup; read-only starts are not held. A missing tool only shows as `missing`. Fix the install (for Homebrew: `brew reinstall node` or `brew link --overwrite node`); the next sample resumes the starts. A CLI that goes from present to absent (its `--version` fails) is recorded once as a `host-toolchain` event with the launcher's stderr. |
| GC skipped | Read the reason; finish/close the task, commit intended changes, resolve links or wait for the age limit. No force deletion. |
| New task cannot start | Check both the account hold/limit and host limit in `limits`/`capacity`; provider holds affect the remote queue too. |

## 0.23.1 safety and admission

All 0.22.5–0.22.8 behavior also applies remotely: pin/unpin and GC `--keep TASK`, cache kept by default (`--include-cache` explicitly opts in), `keep_cache` and report artifact references, and unpushed-commit checks in every host worktree. Remote GC never forces dirty/unpushed removal even with a local force override. Pins and keep settings are rechecked when applying a plan. Remote cache references are checked conservatively from the host report and local mirror; ambiguous references keep data.

Queue previews use a host health sample no older than 60 seconds for that host's `work_dir`; missing/stale/unknown samples hold starts. A start held only because its host's sample (or capability sample) is old takes its own sample of that host: bounded (12 s), at most every 30 s per host, outside the start lock, and merged into the hosts cache; a degraded watch that sheds its host stages, or a slow local probe, no longer leaves remote starts waiting on "brak świeżej próbki hosta" (0.27.19). Before remote worktree/setup mutation, direct and queued starts query fresh host filesystem counters (the closest existing ancestor if work_dir is new). The dispatcher never stats a remote path locally. Provider peak schedules and global holds apply before remote setup; existing tasks and explicit owner resume retain their documented behavior. Scrolled permission menus retain answer tokens when question/selected option semantics stay the same. Snapshot status/capacity reads retain host labels and cached host disk samples, without SSH or inventory walks.

Remote project defaults follow the same closed-task checks and `links: []` opt-out as local tasks; `{worktree:repo}` can select a repository supplied by the spec.

## Two machines: Mac + PC/WSL

Run one dispatcher on the Mac. Keep watch, the board, WALL and every ordering chat's MCP connection there. The PC runs its own tmux session, provider CLIs and worktrees in Ubuntu WSL. On the Mac:

```sh
cd ~
agentctl hosts add pc --ssh krzet@192.168.2.64 --port 2222
agentctl hosts doctor pc
```

In Ubuntu, install and start OpenSSH, install tmux, Git, Node and rsync, create the work directory, and clone the configured repositories. Sign in to both CLIs in WSL. On Windows, run the portproxy and firewall commands printed by doctor for NAT networking. Refresh the proxy after WSL gets a new address. Doctor checks the SSH key, non-interactive PATH, tools and login state, the WSL root and work volume, PowerShell, Windows Node, Chrome/Edge, and Windows C: space. For reverse fetch, enable macOS Remote Login and verify BatchMode SSH from WSL to the Mac as the worker account. Use rsync 3 on the worker. On the Mac the system rsync (openrsync on macOS 15 and later, or rsync 2.6.9) works too: agentctl asks `rsync --version` once and, where `--protect-args` is missing, escapes the remote path for the remote shell instead (RSYNCARGS0337).

```yaml
placement:
  default: auto
  prefer: [pc, local]
  failover_after: 10m
  chats: {"chat:mac-tools": local}
  cohorts: {keychain: local}
hosts:
  local:
    repos: {hems: ~/Projects/hems}
    max_total: 2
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

- Order with `host: auto`. With no host in the spec, the chat override takes priority, then the cohort override, then `placement.default` (initially `local`). Pin `host: pc` for Windows or GPU work and `host: local` for Keychain or Mac-only tools. Auto placement checks the account slot, host caps, repo clone, provider CLI and login (only a confirmed logged-out CLI holds the start; `loggedIn: unknown`, e.g. `claude-glm`, which has no login check, starts and the placement reason says the login is unknown), health sampled within 60 seconds, work volume, load and availability. It gives related worktrees priority and uses running task count followed by `prefer` for ties. An offline eligible PC holds local fallback for `failover_after`. An already-started task keeps its host. A remote host is chosen only when it can get every base: the Mac clone has `origin/<base>` (pushed) or `refs/remotes/<host>/<base>` (fetched back from that host), or the host has `mac_ssh`. A base that exists only as a local branch of the Mac clone never routes to such a host; the queue/new preview prints `WARNING: host auto skips [pc] …` (or, for an explicit `host: pc`, says the start will fail and prints the fix: push the branch, set `mac_ssh`, or use `host: local`).
- Auto placement never sends an order to a host where the absolute paths it names do not exist (HOSTPATH0343). A path inside a home directory (`/Users/<name>/…`, `/home/<name>/…`, `C:\Users\<name>\…`) belongs to the host whose home it is: the Mac's `$HOME`, or the host's sampled `$HOME` (else the home of its `work_dir` and clones). The prompt, `repos[].worktree` and the report are checked; the repository path (mapped through `hosts.<h>.repos`) and the report path (rewritten to the host's mirror path) are translated by agentctl for a remote start and are not counted. The queue preview prints `host auto skips [pc] ścieżki z innego hosta: /Users/… (prompt) → local`; an order that names paths of two hosts waits and its hold names them. An explicit `host:` keeps its order and the preview warns. Use `~/…` for paths that exist on every host. A queued perf task inside its reservation window (from the moment it waits for the host to drain until `perf.wait_max`) keeps every automatic order off its host, also while its own start is held, as `new` already did.
- A `hosts.local` entry with `ssh` is a legacy SSH host named `local`, not the dispatcher policy: an explicit `host: local` goes to that SSH host, while `placement.default: local` and specs without `host` stay on the dispatcher. Rename it (for example `old-pc`) to use `hosts.local` for the dispatcher's own limits.
- `review_of`, `setup.from_task`, `base_task` and `after` give related tasks host affinity. `reuse_worktree: TASK` requires the original task to be closed and uses that exact host and checkout. Dependencies are installed on the destination host. Local-only review modes retain their existing local requirements.
- `watch` fetches the task branch back into the Mac clone when the worker reports and at close. A checked-out or divergent branch keeps its local ref and the PC head remains at `refs/remotes/pc/<branch>`. The journal records the conflict. Configure `fetch_remote: pc` to use an existing Git remote in the Mac clone. `mac_ssh` lets WSL fetch Mac-only bases and branches from completed `base_task` outputs. `sync: off` disables both directions.
- `agentctl hosts pause pc --until 3h` reserves the PC until expiry. Accepts HH:MM, ISO timestamps and durations. `agentctl hosts resume pc` clears a manual reservation. Board `H` followed by the host number toggles a reservation. For MCP add `hosts_pause` and `hosts_resume` to `mcp.allow` and use their preview/confirm flow. Use `hosts.local.availability` to reserve the Mac. Schedules use the dispatcher's local time and can cross midnight. Process names match Windows process names on WSL and command names on the Mac. `stop-new` lets current turns finish. `pause-all` suspends process trees rooted at managed panes and resumes them when availability returns.
- Set `trust_work_dir: true` after approving the work directory for Codex launches. Claude's interactive trust decision stays with the owner. The `needs-trust` event contains the SSH/tmux attach command.

### Performance runs on Windows

The following one-shot order runs after the next 03:00 dispatcher time and an integration PASS for the named cohort or task pattern. Use `start_after` with an ISO timestamp for a dated run. A due perf order reserves the worker while existing tasks finish. After `perf.wait_max` the reservation is released (other tasks start) and the order starts by itself as soon as the worker has no running task; `agentctl queue retry PERF-HEMS` (or MCP `queue_retry`) clears the hold at once. Every queue hold is re-evaluated at each watch tick and clears by itself when its cause is gone. Keep the result verdict in the agent's report. A running perf task holds its host alone until its report, close, cancel or a dead window; `status`, the board and `hosts` show the holder, since when and its state (for example "needs-trust – waits for folder trust"). A holder that waits for the owner longer than `perf.holder_wait_max` (default 15m) is said once (desktop/ntfy and a WALL note). Spec `perf: {exclusive: false}` keeps the perf schedule but shares the host with other tasks.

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
Run the HEMS Windows benchmark using ~/src/hems/scripts/perf/win/measure.ps1 against the staged dist/.
Write measurements under results/ and record the performance verdict in the canonical report.
```

The perf agent starts in a dedicated WSL workspace with the staged build. You can use an absolute Mac build directory in `artifacts[].path`. Transfers use rsync checksum mode and reject symlinks, dependency trees and Git metadata. The byte limit applies to inputs and results. Results land in `PERF-HEMS.results/` next to the report. The worker removes staged builds after report transfer.

Since 0.27.8 a remote task whose window vanished while the host stays reachable is `dead` (resume or close it), not `needs-input`;
`resume` checks the remote worktrees with one SSH command per host, so the MCP call stays within its response budget; the host probe
reads the CLI version from the first version-like line (`2.1.332 (Claude Code)`); and a failed remote `git worktree add` shows Git's
own error line (`fatal: …`) instead of the progress line "Preparing worktree (checking out …)".
