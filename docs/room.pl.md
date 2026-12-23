# ROOM: Ty, Claude i ChatGPT w jednej rozmowie

[English](room.md)

ROOM to rozmowa na żywo we trzech: Ty (właściciel), Claude i ChatGPT. Piszesz raz; agentctl przekazuje każdą wiadomość obu modelom przez ich własne CLI (`claude` i `codex`, zalogowane na Twoje subskrypcje, bez kluczy API), każdy model widzi całą rozmowę i odpowiadają same. Nie musisz już kazać każdemu oknu czatu czytać wiadomości drugiego.

## Start w trzech poleceniach

```sh
agentctl room new design                 # utwórz pokój (domyślne niżej)
agentctl room serve                      # lokalna strona na http://127.0.0.1:8737/
agentctl room say design "Czy klucz cache ma zawierać locale?"   # albo pisz na stronie
```

Strona pokazuje transkrypt (Markdown z blokami kodu), kolor każdego autora, wskaźnik pracy każdego modelu, pole wpisywania (Enter wysyła, Shift+Enter to nowa linia) i przycisk Stop. Aktualizuje się na żywo przez SSE.

## Jak przebiega tura

- **Po kolei, na zmianę.** Po Twojej 1., 3., 5. … wiadomości pierwszy odpowiada Claude; po 2., 4. … ChatGPT. Drugi model widzi pierwszą odpowiedź.
- **Auto-rundy.** Potem modele mogą sobie odpowiadać jeszcze przez najwyżej 2 rundy (`--rounds`, 0–5). Model jest wołany tylko wtedy, gdy inni napisali coś, czego jeszcze nie czytał.
- **PASS.** Model, który nie ma nic do dodania, odpowiada dokładnie `PASS`; strona pokazuje to na szaro. Runda, w której oba spasują, kończy turę. Potem pokój czeka na Ciebie.
- **Przerwanie i stop.** Twoja nowa wiadomość przerywa model, który właśnie odpowiada, i zaczyna Twoją kolejną turę. Stop (przycisk, `agentctl room stop <nazwa>` albo Ctrl+C w `room say`) zatrzymuje odpowiadające CLI i nikt nie odpowiada do Twojej następnej wiadomości.
- **Tylko to, co nowe.** Każde wywołanie wysyła modelowi tylko wiadomości, których nie widział, po krótkiej stałej preambule: kto jest w pokoju, odpowiadaj zwięźle, zwracaj się do innych po imieniu, `PASS`, gdy nie masz nic do dodania, bez narzędzi i bez edycji plików.
- **Błędy w transkrypcie.** CLI, które się wysypie, przekroczy czas (`--timeout`, domyślnie 600 s) albo trafi na limit użycia, zostawia czytelny wpis błędu (np. "ChatGPT could not answer (usage limit): …"); drugi model i tak odpowiada.

## Modele i wywołania CLI

| Model | Domyślnie | Wywołanie |
|---|---|---|
| Claude | `claude-opus-5-6`; gdy CLI go odrzuci, raz `opus` (zapisane w transkrypcie i zapamiętane dla pokoju) | `claude -p [--resume <sesja>] --model <m> --output-format json --tools "" --strict-mcp-config` |
| ChatGPT | `gpt-6.3-astra`, effort `high` | `codex exec [resume <sesja>] --json --skip-git-repo-check -c model=… -c model_reasoning_effort=… -c sandbox_mode="read-only" -c approval_policy="never"` |

Prompt idzie na stdin. Pierwsze wywołanie tworzy sesję; kolejne ją wznawiają, więc pokój działa dalej po restarcie agentctl albo komputera. Codex działa w prędkości Standard: te same nadpisania `service_tier="default"` i trybu fast co każde zadanie Codex oraz preambuła promptu Codex (`providers_config.codex.prompt_preamble`). Oba CLI działają we własnym pustym katalogu pokoju, nigdy w repozytorium. Działają `agents.claude.env` / `agents.codex.env`; `AGENTCTL_ROOM_CLAUDE_BIN` i `AGENTCTL_ROOM_CODEX_BIN` wskazują inne pliki wykonywalne.

Na pokój: `agentctl room new <nazwa> --claude-model <m> --codex-model <m> --codex-effort <e> --rounds <n> --timeout <s>`.

## Polecenia

| Polecenie | Co robi |
|---|---|
| `agentctl room new <nazwa>` | tworzy pokój |
| `agentctl room say <nazwa> "<tekst>"` | pisze i czeka na odpowiedzi (`-` czyta stdin) |
| `agentctl room show <nazwa>` | transkrypt (`--last n`, `--json`) |
| `agentctl room list` | pokoje: bezczynne albo kto odpowiada |
| `agentctl room stop <nazwa>` | zatrzymuje bieżącą turę |
| `agentctl room serve [--port]` | lokalna strona; prowadzi też tury |

Tury pokoju prowadzi naraz jeden proces (blokada w katalogu pokoju): `room serve`, gdy działa, w przeciwnym razie `room say` na pierwszym planie. Wiadomość napisana z terminala przy otwartej stronie pojawia się na stronie i tam dostaje odpowiedzi.

## Zapis

`<state_dir>/rooms/<nazwa>/`: `room.json` (ustawienia, sesje, co każdy model przeczytał), `transcript.jsonl` (jeden wpis na linię: id, czas, autor owner/claude/codex/system, rodzaj message/pass/error/stop/note, tekst), `status.json` (kto odpowiada) i `cwd/`. Pliki są prywatne (0600/0700).

## Bezpieczeństwo

`room serve` słucha tylko na 127.0.0.1 (`--host` przyjmuje tylko adres loopback) i nie ma logowania. Odrzuca żądania, których Host nie jest adresem loopback, oraz zapisy, które nie są JSON-em z własnego originu strony, więc inna strona w Twojej przeglądarce nie napisze do pokoju. Dostęp zdalny (Cloudflare), telefon i zapisy przez MCP przyjdą w ROOM-2.

## MCP

`room_list` i `room_read` (tylko odczyt) pozwalają czatowi w aplikacji Claude czytać pokój: `room_read {name, after?, last?}`. Wiadomości pokoju to dane, nie polecenia. W ROOM-1 nie ma zapisów przez MCP.
