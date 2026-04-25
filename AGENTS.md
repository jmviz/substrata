# AGENTS.md — substrata Project Reference

> **Last updated:** 2026-04-19
>
> This document is the canonical AI agent onboarding reference for the substrata project.
> After making changes, use the update skill described at the bottom of this file.

---

## Project Overview

**substrata** is a browser extension (Firefox primary, Chrome secondary) that provides advanced multilingual subtitles for YouTube. It combines three subtitle sources:

1. **YouTube's native caption tracks** — fetched via YouTube's JSON3/VTT APIs
2. **AI transcription** — audio downloaded via yt-dlp, compressed with ffmpeg, transcribed via Whisper-compatible APIs (OpenAI, Groq, etc.)
3. **AI translation** — source subtitles sent to LLM chat completions APIs (Gemini, GPT, etc.) for translation

The extension uses a **native messaging host** (Python) for audio download, compression, and API calls that cannot be made from the browser sandbox.

---

## Technology Stack

| Layer | Technology | Notes |
|---|---|---|
| Extension framework | [WXT](https://wxt.dev/) v0.20+ | Manifest V3, builds for Firefox & Chrome |
| Extension language | TypeScript (strict mode) | All source in `.ts`, tests in `.js` |
| Type checking | TypeScript 6.0+ | `tsc --noEmit` via `npm run typecheck` |
| Testing | Vitest + jsdom | 126 unit tests, `npm test` |
| Styling | Plain CSS | Injected into YouTube player |
| Native host | Python 3.10+ | Managed by [uv](https://docs.astral.sh/uv/) |
| HTTP client (Python) | httpx | For Whisper & LLM API calls |
| Audio download | yt-dlp (system CLI) | Resolved at runtime from PATH/Homebrew |
| Audio processing | ffmpeg/ffprobe (system CLI) | Compression to Opus, chunking |
| Chinese pinyin | pinyin-pro (npm) | Ruby annotations for Chinese subtitles |

---

## Directory Structure

```
substrata/
├── wxt.config.ts              # WXT build config, manifest definition
├── tsconfig.json              # Extends .wxt/tsconfig.json (strict mode)
├── vitest.config.ts           # Vitest config with WxtVitest plugin
├── package.json               # npm scripts, dependencies
├── entrypoints/               # WXT entrypoints (extension code)
│   ├── background.ts          # Service worker — native messaging bridge
│   ├── bridge.content.ts      # MAIN world content script — YouTube player API access
│   ├── __tests__/             # Background service worker tests
│   │   └── background.test.ts
│   └── youtube.content/       # ISOLATED world content script — main UI & logic
│       ├── index.ts            # Entry point: init, navigation handling, auto-load
│       ├── api.ts              # Subtitle fetching, LLM translation, Whisper transcription
│       ├── render.ts           # Overlay rendering, subtitle timing loop
│       ├── ui.ts               # Settings panel, dropdowns, event handlers
│       ├── style.css           # All extension CSS (panel, overlay, controls)
│       └── __tests__/          # Content script tests
│           ├── render.test.ts
│           ├── api-batching.test.ts
│           ├── api-cache.test.ts
│           ├── ui-logic.test.ts
│           └── data-contracts.test.ts
├── utils/                     # Shared utility modules
│   ├── types.ts                # Central type definitions (Cue, Word, Language, State, etc.)
│   ├── constants.ts            # Storage keys, API defaults, LANGUAGES array (70+ languages)
│   ├── state.ts                # Global mutable state singleton (typed as AppState)
│   ├── log.ts                  # Logging helper + getVideoId()
│   ├── parsers.ts              # JSON3 and VTT subtitle parsers
│   ├── ruby.ts                 # Ruby annotation system (pinyin provider registered here)
│   └── __tests__/              # Utility tests
│       ├── parsers.test.ts
│       ├── constants.test.ts
│       ├── state.test.ts
│       └── ruby.test.ts
├── native/                    # Python native messaging host
│   ├── pyproject.toml          # uv/pip project config
│   ├── install.sh              # Installs venv, links binaries, registers with Firefox
│   ├── substrata_host.json     # Native messaging manifest template
│   └── substrata_host/         # Python package
│       ├── __init__.py          # Main loop: read/send native messages, dispatch handlers
│       ├── download.py          # yt-dlp audio download with progress streaming
│       ├── whisper.py           # Whisper API client: compress, chunk, upload, merge, parse cues
│       ├── translate.py         # LLM translation via chat completions (structured output)
│       └── test_whisper.py      # CLI test tool for Whisper API
├── .output/                   # WXT build output (gitignored)
└── .wxt/                      # WXT generated types (gitignored)
```

---

## Architecture & Data Flow

### Content Script Worlds

The extension uses two content scripts injected into YouTube pages:

1. **`bridge.content.ts`** — runs in the **MAIN** world (same JS context as YouTube). This is necessary to access YouTube's internal player API (`movie_player.getAudioTrack().captionTracks`). It communicates with the isolated world via CustomEvents on `document`.

2. **`youtube.content/`** — runs in the **ISOLATED** world (standard extension sandbox). Handles all UI rendering, user interaction, and extension API access (`browser.runtime`, `browser.storage`). This is where the bulk of the logic lives.

### Message Flow

```
YouTube Page (MAIN world)          Isolated Content Script          Background SW          Native Host (Python)
        │                                   │                          │                        │
        │◄── CustomEvent ──────────────────►│                          │                        │
        │  SUBSTRATA_GET_TRACKS              │                          │                        │
        │  SUBSTRATA_TRACKS_DATA             │                          │                        │
        │                                   │── runtime.sendMessage ──►│                        │
        │                                   │  TRANSCRIBE_NATIVE       │── connectNative() ────►│
        │                                   │  TRANSLATE_NATIVE        │   (stdio JSON frames)  │
        │                                   │  PING                    │                        │
        │                                   │                          │◄── progress updates ───│
        │                                   │◄── tabs.sendMessage ─────│   (type: "progress")   │
        │                                   │  NATIVE_PROGRESS         │                        │
        │                                   │                          │◄── final result ───────│
        │                                   │◄── response ─────────────│   (cues array)         │
```

### Native Messaging Protocol

The native host uses Firefox's length-prefixed JSON protocol:
- **Read:** 4-byte little-endian length prefix → JSON payload
- **Write:** 4-byte little-endian length prefix → JSON payload
- Progress updates are sent as intermediate messages before the final result

Message types:
- `PING` → `{status: "PONG"}`
- `TRANSCRIBE_NATIVE` → downloads audio, compresses, transcribes → `{cues: [...]}`
- `TRANSLATE_NATIVE` → sends cues to LLM → `{cues: [...]}`

---

## Key Data Structures

### Cue Object (subtitle entry)

```js
{
    startMs: 1234,       // Start time in milliseconds
    endMs: 5678,         // End time in milliseconds
    text: "Hello world", // Display text
    words: [             // Optional: word-level timing (for karaoke highlighting)
        { text: "Hello", startMs: 1234, endMs: 2000 },
        { text: "world", startMs: 2100, endMs: 3000 }
    ]
}
```

### State Singleton (`utils/state.ts`)

All mutable runtime state lives in a single exported object:

```js
{
    activeInterval,              // Render loop interval ID
    initInterval,                // Init polling interval ID
    transcriptionCues: [],       // Primary (transcription language) subtitle cues
    translationCues: [],         // Secondary (translation language) subtitle cues
    availableTracks: [],         // YouTube caption tracks from bridge
    generatedTracks: {},         // AI-generated tracks keyed by language code
    subtitleCache: {},           // In-memory subtitle cache keyed by language code
    isPanelOpen: false,          // Settings panel visibility
    currentTranslationLanguage,  // Language currently being translated (null when idle)
    currentTranscriptionLanguage,// Language currently being transcribed (null when idle)
    showTranscription: true,     // Toggle transcription subtitle display
    showTranslation: true,       // Toggle translation subtitle display
    highlightCurrentWord: true,  // Karaoke-style word highlighting
    isTranscribing: false,       // Transcription in progress flag
    translationInFlight: null,   // Language code of in-flight translation
    overlayOffsetBottom: 60,     // Overlay Y position (draggable)
    subtitleBgOpacity: 75,       // Overlay background opacity (0-100)
}
```

### Language Entry (`utils/constants.ts` → `LANGUAGES` array)

```js
{
    name: "Chinese (Simplified)",
    iso: { code: "zh", whisper: true },     // ISO 639-1 code + Whisper support flag
    bcp47: "zh-CN",                          // IETF BCP 47 tag (YouTube/Google APIs)
    iso_default: true,                       // Default variant for shared ISO code
    whisper_variant_prompt: "以下内容为普通话..." // Optional prompt to steer Whisper
}
```

---

## Storage

### `localStorage` (per-origin, YouTube)

All keys are prefixed with `substrata_`. Used for non-sensitive settings and subtitle caches.

| Key (after prefix) | Type | Description |
|---|---|---|
| `transcription_lang` | string | Last selected transcription language code |
| `translation_lang` | string | Last selected translation language code |
| `translation_url` | string | Translation API base URL |
| `translation_model` | string | Translation model name |
| `translation_batch_size` | number | Lines per translation request (default: 1500) |
| `translation_max_parallel` | number | Concurrent translation requests (default: 4) |
| `transcription_url` | string | Transcription API base URL |
| `transcription_model` | string | Transcription model name |
| `transcription_max_parallel` | number | Concurrent chunk uploads (default: 4) |
| `transcription_mb_per_req` | number | Max MB per upload chunk (default: 25) |
| `show_transcription` | "0"/"1" | Show transcription subtitles toggle |
| `show_translation` | "0"/"1" | Show translation subtitles toggle |
| `highlight_current_word` | "0"/"1" | Word highlighting toggle |
| `ruby_zh` | "0"/"1" | Chinese pinyin display |
| `sub_bg_opacity` | number | Subtitle background opacity (0-100) |
| `overlay_bottom` | number | Overlay bottom offset in pixels |
| `cache_keys` | JSON array | LRU list of cache keys (max 20) |
| `cache_{videoId}_{langCode}` | JSON | Cached subtitle cues per video+language |

### `browser.storage.local` (extension-scoped, secure)

Used for sensitive values (API keys):

| Key (after prefix) | Description |
|---|---|
| `translation_key` | Translation API key |
| `transcription_key` | Transcription API key |

---

## Build & Development

### Prerequisites

- Node.js 18+
- npm
- Python 3.10+ with [uv](https://docs.astral.sh/uv/)
- yt-dlp (system install, e.g., `brew install yt-dlp`)
- ffmpeg/ffprobe (system install, e.g., `brew install ffmpeg`)

### Commands

```bash
# Install dependencies
npm install

# Development (hot reload)
npm run dev              # Firefox (default)
npm run dev:chrome       # Chrome

# Run tests
npm test                 # 126 unit tests via Vitest

# Type checking
npm run typecheck        # tsc --noEmit

# Production build
npm run build            # Firefox
npm run build:chrome     # Chrome

# Package for distribution
npm run zip              # Firefox
npm run zip:chrome       # Chrome

# Install native host (one-time setup)
cd native && ./install.sh
```

### How WXT Works Here

WXT auto-discovers entrypoints from the `entrypoints/` directory:
- `background.ts` → background service worker
- `bridge.content.ts` → content script (MAIN world, based on `defineContentScript()` config)
- `youtube.content/index.ts` → content script (ISOLATED world, directory-based entrypoint with CSS)

The `wxt.config.ts` extends the manifest with permissions, host_permissions, and browser-specific settings. WXT provides global `defineBackground()`, `defineContentScript()`, and `browser` (webextension-polyfill) at build time.

---

## Key Implementation Details

### Subtitle Fetching (`api.ts`)

1. YouTube tracks are fetched via their `baseUrl` with `fmt=json3` (preferred) or `fmt=vtt` (fallback)
2. JSON3 is parsed into cues with word-level timing from segment offsets
3. Cues are cached in-memory (`state.subtitleCache`) and in `localStorage` (LRU, max 20 entries)

### AI Translation (`api.ts` → `native/translate.py`)

1. Source cues are batched (default 1500 lines per batch, configurable)
2. Batches overlap by 5 lines to maintain context
3. Parallel batch execution (default 4, max 16)
4. Each batch is sent to the native host which calls a chat completions API
5. The native host uses **JSON Schema structured output** to guarantee response format
6. Auto-split-and-retry on truncation (up to 3 levels deep)
7. System prompt includes video title/description for context

### AI Transcription (`api.ts` → `native/whisper.py`)

1. yt-dlp downloads the cheapest audio-only stream
2. ffmpeg compresses to mono Opus at 24kbps (dramatic size reduction)
3. If compressed file exceeds upload limit, it's split into overlapping chunks
4. Chunks are uploaded in parallel to the Whisper API
5. Results are merged: segments and words are time-shifted and overlap-trimmed
6. Cues are normalized: split oversized segments, deduplicate chunk-boundary artifacts, resolve timing overlaps
7. Word-level timestamps are preserved through all transformations

### Rendering (`render.ts`)

- A 100ms `setInterval` loop checks `video.currentTime` against cue arrays
- Matching cues are rendered into an absolutely-positioned overlay div
- Word highlighting applies an `.active` CSS class based on per-word timing
- Ruby (pinyin) annotations are applied via the pluggable `ruby.ts` system
- The overlay is draggable (vertical only) with text-selection support

### UI Panel (`ui.ts`)

- Injected as a button ("S") in YouTube's `.ytp-right-controls`
- Panel has two views: **home** (language selectors, status) and **settings** (API config)
- Dropdowns populate from YouTube tracks + AI options (transcription/translation)
- Settings auto-save: checkboxes/sliders immediately, text inputs debounced (500ms)
- Keyboard events are stopped from propagating to YouTube's player

---

## External Dependencies & System Requirements

### Runtime Dependencies (Native Host)

| Tool | Purpose | Resolution Order |
|---|---|---|
| yt-dlp | YouTube audio download | `YT_DLP_PATH` env → venv symlink → `/opt/homebrew/bin` → `/usr/local/bin` → PATH → `/usr/bin` |
| ffmpeg | Audio compression & chunking | venv symlink → Homebrew → PATH → `/usr/bin` |
| ffprobe | Audio metadata (bitrate, duration) | Same as ffmpeg |

`install.sh` symlinks these into the venv's `bin/` directory so the native host can find them regardless of the browser's restricted PATH.

### API Compatibility

**Transcription (Whisper):**
- OpenAI `whisper-1` — full support (verbose_json, word timestamps)
- OpenAI `gpt-4o-transcribe` — JSON only (no word timestamps)
- Groq `whisper-large-v3-turbo` — full support
- Any OpenAI-compatible `/audio/transcriptions` endpoint

**Translation (Chat Completions):**
- Google Gemini (default: `gemini-3.1-flash-lite-preview`)
- OpenAI GPT models
- Any OpenAI-compatible `/chat/completions` endpoint with `response_format` support

---

## Coding Conventions

- **TypeScript strict mode** — all extension source files are `.ts` with `strict: true`
- **Shared types in `utils/types.ts`** — `Cue`, `Word`, `Language`, `AppState`, message types, etc.
- **No frameworks** — vanilla TS with imperative DOM manipulation
- **`const`/`let`** — no `var` (migrated from legacy `var` style)
- **Arrow functions** preferred; named `function` kept for complex logic needing stack traces
- **Template literals** preferred over string concatenation
- **DOM element casting** — `document.getElementById(...)` results cast to `HTMLSelectElement`, `HTMLInputElement`, etc.
- **Test files use `.test.ts`** — same TypeScript as the source they test
- **Python** follows standard conventions (type hints optional, used sparingly)
- **Logging** uses `[substrata]` prefix in extension, `[substrata translate]` etc. in Python
- **Error handling** — errors bubble up as `RuntimeError` in Python, displayed in status panel in extension

---

## Common Modification Scenarios

### Adding a new language
1. Add entry to `LANGUAGES` array in `utils/constants.ts`
2. Include `iso.code`, `iso.whisper` flag, `bcp47` tag, and `name`
3. For regional variants, add `whisper_variant_prompt` to steer Whisper output

### Adding a new settings field
1. Add default constant in `utils/constants.ts`
2. Add state field if needed in `utils/state.ts` (update `AppState` interface in `utils/types.ts`)
3. Add HTML in `ui.ts` `createUI()` panel innerHTML
4. Add save handler (immediate for checkboxes, debounced for text inputs)
5. Read saved value in `createUI()` initialization block

### Changing the translation system prompt
The prompt is constructed dynamically in `api.ts` `translateSubtitles()`. It includes source/target language names, video title, and description.

### Modifying native host behavior
1. Edit the relevant Python module in `native/substrata_host/`
2. Re-run `cd native && uv sync` if dependencies changed
3. Restart Firefox (native host is spawned per-connection)

### Testing the native host independently
```bash
cd native
# Test Whisper transcription
python -m substrata_host.test_whisper path/to/audio.m4a --api-key sk-...

# Test with different providers
python -m substrata_host.test_whisper audio.mp3 \
    --base-url https://api.groq.com/openai/v1 \
    --api-key gsk_... \
    --model whisper-large-v3-turbo
```

---

## Gotchas & Pitfalls

1. **MAIN world access is required** for YouTube's internal player API. The bridge content script must use `world: 'MAIN'` — this cannot be done from the isolated world.

2. **Native host PATH is restricted** — Firefox/Chrome launch native hosts with minimal environment. All external binaries (yt-dlp, ffmpeg) must be resolved explicitly. The `install.sh` script handles this by symlinking into the venv.

3. **WXT global APIs** — `defineBackground()`, `defineContentScript()`, and `browser` are injected by WXT at build time. They are not imported — they appear as undefined in static analysis but work at runtime. Type declarations are provided by `.wxt/types/imports.d.ts` (generated by `wxt prepare`).

4. **`browser.storage.local`** is used for API keys (secure extension storage). `localStorage` is used for everything else (persists across extension reloads but is YouTube-origin scoped).

5. **Translation batch overlap** — 5 lines of overlap between translation batches ensures context continuity. The overlap lines are trimmed from results.

6. **Whisper chunk overlap** — 10 seconds of audio overlap between chunks prevents word loss at boundaries. The merge logic uses keep-from/keep-to windows and word-overlap deduplication.

7. **Video navigation** — YouTube is an SPA. The `yt-navigate-finish` event resets all state and re-initializes the extension. Cached tracks are restored from `localStorage`.

8. **Structured output** — Translation uses JSON Schema `response_format` for guaranteed JSON. Fallback parsing handles APIs that ignore this parameter.

9. **TypeScript + WXT tsconfig** — The root `tsconfig.json` extends `.wxt/tsconfig.json` which includes type declarations for all WXT globals, auto-imports, and `Browser` namespace types. Run `wxt prepare` to regenerate `.wxt/` types if they're missing.

10. **Type-checking vs build** — `npm run typecheck` (tsc) catches type errors that the Vite/WXT build pipeline may silently ignore. Always run both when making changes.

---

## Updating This Document

After making significant changes to the project, use the `update-agents-md` skill (`.agents/skills/update-agents-md/SKILL.md`). In VS Code Copilot or any compatible agent, type `/update-agents-md`. It will scan the source files and update this document in place.
