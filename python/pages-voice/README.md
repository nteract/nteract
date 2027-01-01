# pages-voice

Voice-to-Page product utilities built on [`pages-harness`](../pages-harness/):

- **`pages-voice-scribe`** — Live dual-agent background meeting scribe over Automerge CRDT Pages with VAD-chunked audio capture (`ffmpeg` / AVFoundation on macOS), diarized Gemini or local Rust `voice` STT, rolling `<open_page>` context resets, and optional periodic/final Gardener tidy & chart sweeps.
- **`pages-voice-chat`** — Interactive voice or `--text-only` chat session bound to a live Pages document with inline `<page_delta>` awareness.

## Install & Verify

From the `nteract` monorepo root (requires Python `>= 3.10` and `uv`):

```bash
uv sync --package pages-voice --group dev
uv run --no-sync pytest python/pages-voice/tests/ -v
```

Standalone install from Git:

```bash
uv pip install \
  "pages-harness @ git+https://github.com/nteract/nteract.git#subdirectory=python/pages-harness" \
  "pages-voice @ git+https://github.com/nteract/nteract.git#subdirectory=python/pages-voice"
```

## Requirements & CLI Usage

- **Platform:** POSIX (`macOS` / `Linux`; `pages_oauth` uses `fcntl` for credential file locking). Live microphone capture uses `ffmpeg` (`avfoundation` on macOS); `--replay-transcript` and `--text-only` work on macOS and Linux (still requiring Pages MCP access and a configured LLM endpoint).
- **Credentials:** Pages auth defaults to `PAGES_ORIGIN` or `https://pages.kiloapps.io` (override with `--origin`) via `--pages-token` or standalone OAuth 2.1 (`~/.config/pages-harness/oauth.json`, mode `0600`). Model calls use `KILO_GATEWAY_API_KEY` / `~/.local/share/kilo/auth.json` (`--kilo-auth`), `OPENAI_BASE_URL` + `OPENAI_API_KEY`, or `--scribe-url` + `--scribe-api-key` (loopback servers require no key).
- **Optional external tools:** `--stt local` and `--experimental-speak` shell out to an optional local `voice` CLI on `PATH`.

### Live Voice Scribe (`pages-voice-scribe`)

```bash
# Cloud Opus live scribe + diarized Gemini STT in local timezone
uv run pages-voice-scribe --page-id <page-uuid> --scribe opus --stt gemini --tz local

# Fast local OpenAI-compatible scribe (e.g. MTPLX on 127.0.0.1:8000, effort=none) + Opus gardener
uv run pages-voice-scribe \
  --page-id <page-uuid> \
  --scribe local \
  --scribe-url http://127.0.0.1:8000/v1 \
  --scribe-model <local-model-id> \
  --gardener-model opus \
  --gardener-every 4
```

### Interactive Voice Chat (`pages-voice-chat`)

```bash
uv run pages-voice-chat https://pages.kiloapps.io/p/<page-uuid> --model flash
```

## License

BSD 3-Clause — see [`LICENSE`](LICENSE).
