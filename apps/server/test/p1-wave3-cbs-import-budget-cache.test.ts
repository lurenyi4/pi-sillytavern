import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIBridgeClient, type LLMProvider, type StreamEvent } from "@pi-sillytavern/ai-bridge";
import {
	type CharacterCard,
	type ChatSession,
	createScopedVariables,
	EventBus,
	type RegexScript,
} from "@pi-sillytavern/core";
import { afterEach, describe, expect, it } from "vitest";
import { formatCacheHudUsage } from "../../web/src/cache-hud-format.ts";
import { DEFAULT_MAX_CONTEXT_TOKENS, resolveEffectiveMaxContextTokens } from "../src/compat-prompt-helpers.ts";
import { compileCompatPrompt } from "../src/compat-prompt-pipeline.ts";
import { importArtifact } from "../src/importer.ts";
import { createServer, type PiSillyTavernServer } from "../src/server.ts";
import { FileDataStore } from "../src/store.ts";

let tempDir: string | undefined;
let server: PiSillyTavernServer | undefined;

afterEach(async () => {
	if (server) {
		await server.stop();
		server = undefined;
	}
	if (tempDir) {
		await rm(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

function makeCharacter(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-wave3",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "HP={{getvar::hp}} Today={{date}} Char={{char}}",
		personality: "Calm",
		scenario: "Citadel",
		firstMes: "Greetings.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Roleplay as {{char}}.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "test",
		characterVersion: "1.0",
		extensions: {},
		...overrides,
	};
}

function makeSession(createdAt: number): ChatSession {
	return {
		id: "chat-wave3",
		title: "Wave 3 Session",
		characterId: "char-wave3",
		messages: [],
		variables: {},
		createdAt,
		updatedAt: createdAt,
	};
}

describe("Wave 3 P1-4, P1-5, P1-6, P1-7A: Tier 0 CBS, Risu lorebook import, Tier 2 post-edit reconciliation, and unknown cache-read", () => {
	it("P1-4: keeps Tier 0 prefix byte-identical when chat variables mutate mid-chat and never emits 1970-01-01 for {{date}}", async () => {
		const createdAt = Date.UTC(2026, 6, 15, 12, 0, 0);
		const session = makeSession(createdAt);
		const variables = createScopedVariables();
		variables.chat.hp = "100";

		const turn1 = await compileCompatPrompt({
			session,
			context: {
				character: makeCharacter(),
				lorebooks: [],
				regexScripts: [],
				triggerScripts: [],
				variables,
				activeUserName: "Alice",
				activeUserPersona: "",
			},
			history: [],
			userInput: "Turn 1",
			runType: "generate",
			eventBus: new EventBus(),
		});

		// Mutate live chat variable between turns
		variables.chat.hp = "42";

		const turn2 = await compileCompatPrompt({
			session,
			context: {
				character: makeCharacter(),
				lorebooks: [],
				regexScripts: [],
				triggerScripts: [],
				variables,
				activeUserName: "Alice",
				activeUserPersona: "",
			},
			history: [],
			userInput: "Turn 2",
			runType: "generate",
			eventBus: new EventBus(),
		});

		expect(turn1.compiled.tier0.prefixHash).toBe(turn2.compiled.tier0.prefixHash);
		expect(turn1.compiled.tier0.canonicalText).toBe(turn2.compiled.tier0.canonicalText);
		expect(turn1.compiled.tier0.canonicalText).not.toContain("1970-01-01");
		expect(turn1.compiled.tier0.canonicalText).toContain("Today=2026-07-15");
		expect(turn1.compiled.tier0.canonicalText).toContain("Char=Aria");
		expect(turn1.compiled.tier0.canonicalText).not.toContain("HP=100");
		expect(turn2.compiled.tier0.canonicalText).not.toContain("HP=42");

		// Even without a valid session.createdAt, {{date}} must never output 1970-01-01
		const noDateTurn = await compileCompatPrompt({
			session: makeSession(0),
			context: {
				character: makeCharacter(),
				lorebooks: [],
				regexScripts: [],
				triggerScripts: [],
				variables,
				activeUserName: "Alice",
				activeUserPersona: "",
			},
			history: [],
			userInput: "Turn 3",
			runType: "generate",
			eventBus: new EventBus(),
		});
		expect(noDateTurn.compiled.tier0.canonicalText).not.toContain("1970-01-01");
	});

	it("P1-5: imports RisuAI standalone lorebook {type:'risu', data:[...]} as a 1-entry lorebook while still importing RisuM module JSON as a module", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-wave3-risu-import-"));
		const store = new FileDataStore(tempDir);

		const standaloneLorebook = {
			type: "risu",
			name: "Dragon Codex",
			data: [
				{
					key: "dragon",
					content: "Dragons breathe fire.",
					comment: "Dragon Entry",
					insertorder: 100,
					alwaysActive: false,
				},
			],
		};
		const loreRes = await importArtifact(store, standaloneLorebook, "dragon-codex.json");
		expect(loreRes.kind).toBe("lorebook");
		expect(loreRes.lorebooks).toHaveLength(1);
		expect(loreRes.lorebooks?.[0].entries).toHaveLength(1);
		expect(loreRes.lorebooks?.[0].entries[0].content).toBe("Dragons breathe fire.");

		const realModule = {
			type: "risuModule",
			module: {
				id: "mod-real",
				name: "Real Risu Module",
				description: "A real module",
				lorebook: [{ key: "phoenix", content: "Reborn from ashes.", insertorder: 50 }],
				regex: [],
				trigger: [],
			},
		};
		const modRes = await importArtifact(store, realModule, "real-module.json");
		expect(modRes.kind).toBe("module");
		expect(modRes.name).toBe("Real Risu Module");
		expect(modRes.lorebooks?.[0].entries).toHaveLength(1);
	});

	it("P1-6: recomputes fullCanonical and token counts after Tier 2 editprocess post-edits while keeping Tier 0 + Tier 1 immutable, and aligns default budget", async () => {
		const session = makeSession(Date.UTC(2026, 6, 15));
		const expandRegex: RegexScript = {
			id: "expand-t2",
			scriptName: "Expand Tier 2",
			findRegex: "SHORT_TOKEN",
			replaceString: `EXPANDED_${"X".repeat(400)}`,
			trimStrings: [],
			placement: ["prompt"],
			disabled: false,
			promptOnly: true,
			markdownOnly: false,
			runOnEdit: true,
			substituteRegex: 0,
		};

		const baseRes = await compileCompatPrompt({
			session,
			context: {
				character: makeCharacter({ description: "Static archivist." }),
				lorebooks: [],
				regexScripts: [],
				triggerScripts: [],
				variables: createScopedVariables(),
				activeUserName: "Alice",
				activeUserPersona: "",
			},
			history: [],
			userInput: "SHORT_TOKEN",
			runType: "generate",
			eventBus: new EventBus(),
		});

		const editedRes = await compileCompatPrompt({
			session,
			context: {
				character: makeCharacter({ description: "Static archivist." }),
				lorebooks: [],
				regexScripts: [expandRegex],
				triggerScripts: [],
				variables: createScopedVariables(),
				activeUserName: "Alice",
				activeUserPersona: "",
			},
			history: [],
			userInput: "SHORT_TOKEN",
			runType: "generate",
			eventBus: new EventBus(),
		});

		// Tier 0 + Tier 1 remain byte-identical
		expect(editedRes.compiled.tier0.prefixHash).toBe(baseRes.compiled.tier0.prefixHash);
		expect(editedRes.compiled.stablePrefixHash).toBe(baseRes.compiled.stablePrefixHash);
		// fullCanonical and Tier 2 / total token counts reflect post-processed Tier 2 content
		expect(editedRes.compiled.fullCanonical).toContain("EXPANDED_XXXX");
		expect(editedRes.compiled.fullCanonical).not.toContain("SHORT_TOKEN");
		expect(editedRes.compiled.tier2.estimatedTokens).toBeGreaterThan(baseRes.compiled.tier2.estimatedTokens);
		expect(editedRes.compiled.totalEstimatedTokens).toBe(
			editedRes.compiled.tier0.estimatedTokens +
				editedRes.compiled.tier1.estimatedTokens +
				editedRes.compiled.tier2.estimatedTokens,
		);
		expect(resolveEffectiveMaxContextTokens(undefined, undefined)).toBe(DEFAULT_MAX_CONTEXT_TOKENS);
	});

	it("P1-7A: preserves undefined cacheReadTokens in server diagnostics and formats unknown vs explicit 0% in Web HUD formatter", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-wave3-unknown-cache-"));
		const providerWithoutCacheRead: LLMProvider = {
			name: "faux",
			async *stream(): AsyncGenerator<StreamEvent, void, unknown> {
				yield { type: "start", provider: "faux", model: "no-cache-metric" };
				yield { type: "text_delta", text: "Hello!" };
				yield {
					type: "usage",
					usage: {
						inputTokens: 120,
						outputTokens: 15,
						cacheWriteTokens: 0,
						totalTokens: 135,
					},
				};
				yield {
					type: "done",
					content: "Hello!",
					usage: {
						inputTokens: 120,
						outputTokens: 15,
						cacheWriteTokens: 0,
						totalTokens: 135,
					},
					finishReason: "stop",
				};
			},
			async complete() {
				throw new Error("not used");
			},
		};

		server = createServer({
			dataDir: tempDir,
			port: 0,
			host: "127.0.0.1",
			aiClient: new AIBridgeClient([providerWithoutCacheRead]),
		});
		const { url } = await server.start();

		const chatRes = await fetch(`${url}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Unknown Cache Read Chat" }),
		});
		const chat = (await chatRes.json()) as { id: string };

		const genRes = await fetch(`${url}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Hi" }),
		});
		expect(genRes.status).toBe(200);
		await genRes.text();

		const diagRes = await fetch(`${url}/api/chats/${chat.id}/cache-diagnostics`);
		const diag = (await diagRes.json()) as {
			turns: Array<{ cacheReadTokens?: number; cacheHitRate?: number; providerUsageReported: boolean }>;
		};
		expect(diag.turns).toHaveLength(1);
		expect(diag.turns[0].providerUsageReported).toBe(true);
		expect(diag.turns[0].cacheReadTokens).toBeUndefined();
		expect(diag.turns[0].cacheHitRate).toBeUndefined();

		// Web HUD formatter must render unknown as --% (never 0%), while explicit 0 renders as 0%
		const unknownDisplay = formatCacheHudUsage({
			inputTokens: 120,
			cacheReadTokens: undefined,
			cacheHitRate: undefined,
			providerUsageReported: true,
		});
		expect(unknownDisplay.known).toBe(false);
		expect(unknownDisplay.hitRateText).toBe("--%");
		expect(unknownDisplay.historyLabel).toBe("--");

		const zeroDisplay = formatCacheHudUsage({
			inputTokens: 120,
			cacheReadTokens: 0,
			cacheHitRate: 0,
			providerUsageReported: true,
		});
		expect(zeroDisplay.known).toBe(true);
		expect(zeroDisplay.hitRateText).toBe("0%");
		expect(zeroDisplay.historyLabel).toBe("0%");
	});
});
