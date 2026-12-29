# AGENTS.md — Repository Engineering Guidelines

## Architecture & Packages
- `packages/core`: Domain models (`CharacterCard`, `Preset`, `Lorebook`, `ChatSession`, `RegexScript`, `TriggerScript`), durable JSONL chat store, `EventBus`, and canonical `matchLorebookEntries` engine.
- `packages/prompt-engine`: 3-Tier Cache-First `PromptCompiler` (Tier 0 immutable static prefix, Tier 1 append-only history, Tier 2 volatile tail), `PromptCacheAnalyzer`, and token budgeting.
- `packages/ai-bridge`: Provider adapters (`GeminiProvider`, `DeepSeekProvider`, `FauxProvider`) with per-session explicit cache scoping and shared stream completion utilities.
- `packages/risu-compat`: Parsers and runtimes for `.charx`, `.png` (ccv3/chara), `.risum`, `.risup`/`.risupreset`, CBS macros, regex scripts, and Lua/V1/V2 trigger scripts.
- `packages/plugin-compat`: Sandboxed AST EJS prompt template engine (no `node:vm`/`eval`/`Function`), `TavernHelper`, and `IframeRpcHost`.
- `apps/server`: Zero-Express Node 22 HTTP + SSE server, file store, SSRF/CSRF/MIME security guards, and `ChatOrchestrator`.
- `apps/web`: Browser UI built with TypeScript + vanilla DOM.
- `apps/cli`: Terminal CLI (`serve`, `inspect`, `bench-cache`, `chat`).

## Code Style & Greenfield TypeScript Rules
- Strict TypeScript (`tsc --noEmit`) and Biome (`biome check --error-on-warnings .`) with tabs and 120-char line width.
- Prefer clean, minimal, idiomatic TypeScript with zero dead code or unnecessary backward-compatibility shims.
- Never use `node:vm`, `eval`, or `new Function` to execute untrusted templates or scripts.
- Validate all user-supplied outbound provider `baseURL`s with `validateProviderBaseUrl` (opt-in `PI_ST_ALLOW_PRIVATE_PROVIDER_URLS=1` for local loopback mocks only).

## Verification Commands
```bash
npm run build
npm run check
npm test
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/google-chrome npm run test:e2e
```
