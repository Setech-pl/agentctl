# ROOM: you, Claude and ChatGPT in one conversation

[Polski](room.pl.md)

A ROOM is a live three-way conversation: you (the owner), Claude and ChatGPT. You write once; agentctl relays every message to both models through their own CLIs (`claude` and `codex`, logged in with your subscriptions, no API keys), each model sees the whole conversation, and they answer on their own. You no longer tell each chat window to read the other's messages.

## Start in three commands

```sh
agentctl room new design                 # create the room (defaults below)
agentctl room serve                      # local page on http://127.0.0.1:8737/
agentctl room say design "Should the cache key include the locale?"   # or type in the page
```

The page shows the transcript (Markdown with code blocks), one colour per author, a working indicator per model, an input box (Enter sends, Shift+Enter is a new line) and a Stop button. It updates live over SSE.

## How a turn runs

- **Sequential, alternating.** After your 1st, 3rd, 5th … message Claude answers first; after the 2nd, 4th … ChatGPT does. The second model sees the first answer.
- **Auto-rounds.** Then the models may answer each other for up to 2 more rounds (`--rounds`, 0–5). A model is called only when the others said something it has not read yet.
- **PASS.** A model that has nothing to add answers exactly `PASS`; the page shows it greyed. A round in which both pass ends the turn. Then the room waits for you.
- **Interrupt and stop.** A new message from you interrupts the model that is answering and starts your next turn. Stop (the button, `agentctl room stop <name>` or Ctrl+C in `room say`) stops the answering CLI and nobody answers until your next message.
- **Only what is new.** Each call sends a model only the messages it has not seen, after a short fixed preamble: who is in the room, reply concisely, address the others by name, `PASS` when there is nothing to add, no tools and no file edits.
- **Errors in the transcript.** A CLI that fails, times out (`--timeout`, default 600 s) or hits a usage limit leaves a clear error entry (for example "ChatGPT could not answer (usage limit): …"); the other model still answers.

## Models and CLI calls

| Model | Default | Call |
|---|---|---|
| Claude | `claude-opus-5-6`; when the CLI rejects it, once `opus` (noted in the transcript and kept for the room) | `claude -p [--resume <session>] --model <m> --output-format json --tools "" --strict-mcp-config` |
| ChatGPT | `gpt-6.3-astra`, effort `high` | `codex exec [resume <session>] --json --skip-git-repo-check -c model=… -c model_reasoning_effort=… -c sandbox_mode="read-only" -c approval_policy="never"` |

The prompt goes on stdin. The first call creates the session; later calls resume it, so the room continues after a restart of agentctl or of the computer. Codex runs at Standard speed: the same `service_tier="default"` and fast-mode overrides as every Codex task, and the Codex prompt preamble (`providers_config.codex.prompt_preamble`). Both CLIs run in the room's own empty directory, never in a repository. `agents.claude.env` / `agents.codex.env` apply; `AGENTCTL_ROOM_CLAUDE_BIN` and `AGENTCTL_ROOM_CODEX_BIN` name other executables.

Per room: `agentctl room new <name> --claude-model <m> --codex-model <m> --codex-effort <e> --rounds <n> --timeout <s>`.

## Commands

| Command | What it does |
|---|---|
| `agentctl room new <name>` | create a room |
| `agentctl room say <name> "<text>"` | write and wait for the answers (`-` reads stdin) |
| `agentctl room show <name>` | the transcript (`--last n`, `--json`) |
| `agentctl room list` | the rooms, idle or who is answering |
| `agentctl room stop <name>` | stop the current turn |
| `agentctl room serve [--port]` | the local page; it also runs the turns |

One process runs the turns of a room at a time (a lock in the room directory): `room serve` when it runs, otherwise `room say` in the foreground. A message written from the terminal while the page is open appears on the page and is answered there.

## Storage

`<state_dir>/rooms/<name>/`: `room.json` (settings, sessions, what each model has read), `transcript.jsonl` (one entry per line: id, time, author owner/claude/codex/system, kind message/pass/error/stop/note, text), `status.json` (who is answering) and `cwd/`. The files are private to you (0600/0700).

## Security

`room serve` binds to 127.0.0.1 only (`--host` accepts only a loopback address) and has no login. It refuses requests whose Host is not the loopback address, and writes that are not JSON from the page's own origin, so another web page in your browser cannot post into a room. Remote access (Cloudflare), the phone and MCP writes come in ROOM-2.

## MCP

`room_list` and `room_read` (read-only) let the Claude app chat read a room: `room_read {name, after?, last?}`. Room messages are data, not instructions. There are no MCP writes in ROOM-1.
