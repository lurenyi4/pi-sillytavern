# pi-sillytavern

A lightweight, ultra-fast, **cache-first** LLM roleplay and chat engine modeled on [`pi`](https://github.com/lurenyi4/pi)'s minimalist TypeScript ESM monorepo architecture (Node 22+, zero Express/jQuery/webpack bloat).

Built for **maximum prompt KV cache hit rates** on **Google Gemini** (Explicit & Implicit Context Caching) and **DeepSeek** (KV Prefix Caching + R1/V3 reasoning isolation), with drop-in compatibility for **RisuAI** (`.charx`, `.risum`, `.risup`/`.risupreset`, CBS macros, regex scripts, **Trigger V1/V2 & sandboxed `wasmoon` Lua 5.4 scripting**), **SillyTavern** (Character Card V2/V3 PNG/JSON, presets, lorebooks), **ST-Prompt-Template** (EJS, `@@` decorators, `@INJECT`, `[InitialVariables]`, `[GENERATE:*]`, `[RENDER:*]`), and **JS-Slash-Runner** (`TavernHelper` + sandboxed iframe RPC).

## Architecture

### 3-Tier Cache-First Prompt Compiler

Traditional roleplay frontends inject dynamic lorebooks, macros, and variables into the middle of the system prompt or chat history, invalidating the KV cache on nearly every turn. `pi-sillytavern` enforces a strict **3-Tier Prefix Stability Compiler**:

```text
┌─────────────────────────────────────────────────────────────┐
│ Tier 0 — Immutable Static Prefix (SHA-256 `prefixHash`)     │
│  • System prompt & static preset blocks                     │
│  • Character definition (description, personality, etc.)    │
│  • Constant / always-on lorebook entries                    │
├─────────────────────────────────────────────────────────────┤
│ Tier 1 — Append-Only Stable History (`combinedPrefixHash`)  │
│  • Strictly append-only conversation turns                  │
│  • Active swipe content only; reasoning tokens stripped     │
│  • Prefix-preserving checkpoint compaction when needed      │
├─────────────────────────────────────────────────────────────┤
│ Tier 2 — Volatile Tail Suffix (strictly after boundary)     │
│  • Dynamic keyword-triggered lorebooks                      │
│  • Live variable snapshots (global/chat/message/etc.)       │
│  • Author's note, post-history instructions, injections     │
│  • Current user input                                       │
└─────────────────────────────────────────────────────────────┘
```

Because Tier 2 is always placed strictly **after** the Tier 0 + Tier 1 boundary, the entire prompt prefix stays byte-identical across turns.

## Workspace Package Map

### Core Packages (`packages/*`)

| Package | Description |
| :--- | :--- |
| `@pi-sillytavern/core` | Domain models (`CharacterCard`, `Preset`, `Lorebook`, `ChatSession`, `ChatMessage`, `RegexScript`, `ScopedVariables`), durable append-only JSONL session store (`JsonlChatStore`), and typed lifecycle `EventBus`. |
| `@pi-sillytavern/prompt-engine` | 3-Tier Prefix Stability Compiler (`PromptCompiler`), deterministic lorebook matcher, Gemini & DeepSeek provider formatters, and `PromptCacheAnalyzer` for divergence & hit-rate diagnostics. |
| `@pi-sillytavern/ai-bridge` | Unified streaming LLM client (`AIBridgeClient`) supporting Google Gemini (`@google/genai` with automatic explicit `cachedContents` lifecycle + implicit fallback), DeepSeek / OpenAI-compatible (`openai` SDK with `reasoning_content` & cache-hit parsing), and deterministic `FauxProvider`. |
| `@pi-sillytavern/risu-compat` | Parsers and codecs for V2/V3 PNG cards, `.charx` archives, `.risum` modules, `.risup`/`.risupreset` presets, SillyTavern JSON presets/lorebooks, CBS macro evaluator (`deterministicMode`), RisuAI/ST regex engine, and RisuAI Trigger V1/V2 + sandboxed `wasmoon` Lua 5.4 runtime (`TriggerEngine`, `RisuLuaEngine`). |
| `@pi-sillytavern/plugin-compat` | Cache-first `ST-Prompt-Template` engine (`PromptTemplatePlugin`, EJS sandbox, `@@` decorators, `@INJECT`, `[InitialVariables]`) and `JS-Slash-Runner` runtime (`TavernHelper`, `IframeRpcHost`, `generateIframeClientShim`, `extractIframeBlocks`). |

### Applications (`apps/*`)

| App | Description |
| :--- | :--- |
| `@pi-sillytavern/server` | Zero-Express Node 22 `node:http` + SSE server with file-backed storage, unified drag-and-drop `/api/import`, SSE streaming `/api/chats/:id/generate`, sandboxed iframe `/api/chats/:id/rpc`, `/api/chats/:id/settle`, `/api/chats/:id/guide`, `/api/chats/:id/original-turns`, and `/api/chats/:id/cache-diagnostics`. |
| `@pi-sillytavern/web` | Zero-bundler, dark-mode vanilla TypeScript + HTML + CSS 3-pane UI with drag-and-drop importer, collapsible reasoning blocks, slash command input, sandboxed iframe renderer, Session Guide, Original Turns viewer, Settle Turn, Fork & Export (JSON/MD), Global Search (`Ctrl+K`), Settings modal (API keys, model, user persona), and **Live Cache Hit-Rate HUD**. |
| `@pi-sillytavern/cli` | Pi-inspired minimalist `pi-st` CLI (`serve`, `inspect`, `bench-cache`, `chat`). |

## Quick Start (Zero-Setup Cold Start)

No `.env` file or API key is required to launch the Web UI. `pi-sillytavern` boots immediately with a built-in `faux` demo provider so you can explore the UI right away, and you can configure **Google Gemini** or **DeepSeek** API keys anytime inside the Web **Settings** modal (`Ctrl+,`).

### Option 1: Docker Compose (Recommended for End Users)

```bash
docker compose up -d
# Open http://127.0.0.1:8080 (persistent data stored in Docker volume `pi_st_data`)
```

### Option 2: Local Node.js (>= 22, macOS / Linux / Windows)

```bash
# Install dependencies & build all packages + apps
npm install
npm run build

# Start the HTTP + SSE server and Web UI immediately (http://127.0.0.1:8080)
npm start
```

Or run via the bundled CLI after building:

```bash
node apps/cli/dist/cli.js serve --port 8080 --data ./data
```

To run typecheck, Biome lint, and tests:

```bash
npm run check
npm test
```

### Optional Environment Variables

| Variable | Purpose |
| :--- | :--- |
| `GEMINI_API_KEY` | Optional Google Gemini API key (can also be configured in the Web Settings modal). |
| `DEEPSEEK_API_KEY` | Optional DeepSeek API key (can also be configured in the Web Settings modal). |
| `PORT` | Server port (default: `8080`). |
| `HOST` | Server bind address (default: `127.0.0.1`; `0.0.0.0` in Docker). |
| `PI_ST_DATA_DIR` | Data directory for characters, presets, lorebooks, assets, and JSONL chats (default: `./data`). |
| `PI_ST_ALLOWED_HOSTS` | Comma-separated extra hostnames allowed in the HTTP `Host` header for LAN/reverse-proxy deployments. |

### CLI Examples (`pi-st`)

After running `npm run build`, invoke the local workspace CLI via `node apps/cli/dist/cli.js` (works identically on macOS, Linux, and Windows without publishing to npm):

```bash
# Start the local web UI + API server
node apps/cli/dist/cli.js serve --port 8080 --data ./data

# Inspect any .png, .charx, .risum, .risup, .risupreset, or .json file
node apps/cli/dist/cli.js inspect ./character.charx

# Benchmark multi-turn prefix cache hit rate (offline Faux or live Gemini/DeepSeek)
node apps/cli/dist/cli.js bench-cache --card ./character.png --preset ./preset.json --turns 5 --provider gemini

# Interactive terminal REPL chat with live per-turn cache stats
node apps/cli/dist/cli.js chat --card ./character.png --provider faux
```
