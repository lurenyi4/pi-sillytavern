import { deflateSync, gzipSync } from "node:zlib";
import {
	decryptRisuBuffer,
	encodeMsgpack,
	encodeRisup,
	encodeRPack,
	encryptRisuBuffer,
	ensureNonBuiltInPresetId,
	parsePreset,
} from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("Preset parser (.risup, .risupreset, SillyTavern OpenAI JSON)", () => {
	it("round-trips encrypted .risup (RPack + zlib + msgpack + AES-256-GCM)", () => {
		const risuPreset = {
			name: "DeepSeek RP v2",
			temperature: 85, // legacy RisuAI scale -> 0.85
			top_p: 0.95,
			top_k: 40,
			maxResponse: 1024,
			maxContext: 64000,
			frequencyPenalty: 15, // -> 0.15
			presencePenalty: 10, // -> 0.1
			mainPrompt: "You are an immersive roleplay narrator.",
			jailbreak: "Stay strictly in character.",
			globalNote: "Keep responses vivid.",
			promptTemplate: [
				{ type: "plain", name: "Style Guide", role: "system", text: "Write in third-person." },
				{ type: "chat" },
				{ type: "postEverything", name: "Suffix Rule", role: "system", text: "End cleanly." },
			],
		};

		const risupBytes = encodeRisup(risuPreset, { presetVersion: 2, encrypt: true });
		const parsed = parsePreset(risupBytes, "deepseek-rp.risup");

		expect(parsed.format).toBe("risup");
		expect(parsed.preset.name).toBe("DeepSeek RP v2");
		expect(parsed.preset.temperature).toBeCloseTo(0.85, 5);
		expect(parsed.preset.topP).toBe(0.95);
		expect(parsed.preset.topK).toBe(40);
		expect(parsed.preset.maxTokens).toBe(1024);
		expect(parsed.preset.frequencyPenalty).toBeCloseTo(0.15, 5);
		expect(parsed.preset.presencePenalty).toBeCloseTo(0.1, 5);
		expect(parsed.preset.postHistoryInstructions).toBe("Stay strictly in character.");
		expect(parsed.preset.providerSettings?.maxContext).toBe(64000);

		// Verify cache-tier classification: main + Style Guide -> Tier 0; Suffix Rule + globalNote -> Tier 2
		const byId = new Map(parsed.preset.promptBlocks.map((b) => [b.identifier, b]));
		expect(byId.get("main")?.tier).toBe(0);
		expect(byId.get("Style Guide")?.tier).toBe(0);
		expect(byId.get("Suffix Rule")?.tier).toBe(2);
		expect(byId.get("globalNote")?.tier).toBe(2);
	});

	it("supports unencrypted .risup and direct AES-GCM .risupreset buffers", () => {
		const rawPreset = {
			name: "Plain Risu Preset",
			temperature: 0.7,
			mainPrompt: "System prompt here.",
		};

		// Unencrypted .risup
		const plainRisup = encodeRisup(rawPreset, { encrypt: false });
		const parsedPlain = parsePreset(plainRisup, "plain.risup");
		expect(parsedPlain.format).toBe("risup");
		expect(parsedPlain.preset.name).toBe("Plain Risu Preset");
		expect(parsedPlain.preset.temperature).toBe(0.7);

		// Direct AES-GCM .risupreset
		const encryptedDirect = encryptRisuBuffer(encodeMsgpack(rawPreset));
		expect(decryptRisuBuffer(encryptedDirect)).toEqual(encodeMsgpack(rawPreset));
		const parsedReset = parsePreset(encryptedDirect, "direct.risupreset");
		expect(parsedReset.format).toBe("risupreset");
		expect(parsedReset.preset.name).toBe("Plain Risu Preset");
	});

	it("parses SillyTavern OpenAI/Chat Completion Preset JSON with prompt_order and cache tiers", () => {
		const stPreset = {
			name: "Gemini Cache-First Preset",
			temperature: 1.0,
			top_p: 0.92,
			top_k: 64,
			frequency_penalty: 0.1,
			presence_penalty: 0.2,
			openai_max_context: 128000,
			openai_max_tokens: 2048,
			stream_openai: true,
			prompts: [
				{
					identifier: "main",
					name: "Main Prompt",
					role: "system",
					content: "Write {{char}}'s next reply.",
					enabled: true,
					injection_position: 0,
				},
				{
					identifier: "nsfw",
					name: "Auxiliary Prompt",
					role: "system",
					content: "Maintain consistent world rules.",
					enabled: true,
					injection_position: 0,
				},
				{
					identifier: "chatHistory",
					name: "Chat History",
					role: "system",
					content: "",
					marker: true,
				},
				{
					identifier: "depthInject",
					name: "Depth Reminder",
					role: "system",
					content: "Remember current weather.",
					enabled: true,
					injection_position: 1,
					injection_depth: 2,
				},
				{
					identifier: "jailbreak",
					name: "Post-History Instructions",
					role: "system",
					content: "Stay in persona at all times.",
					enabled: true,
					injection_position: 0,
				},
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "main", enabled: true },
						{ identifier: "nsfw", enabled: false },
						{ identifier: "depthInject", enabled: true },
						{ identifier: "chatHistory", enabled: true },
						{ identifier: "jailbreak", enabled: true },
					],
				},
			],
		};

		const parsed = parsePreset(JSON.stringify(stPreset), "gemini.json");
		expect(parsed.format).toBe("sillytavern-openai");
		expect(parsed.preset.name).toBe("Gemini Cache-First Preset");
		expect(parsed.preset.temperature).toBe(1.0);
		expect(parsed.preset.topP).toBe(0.92);
		expect(parsed.preset.topK).toBe(64);
		expect(parsed.preset.maxTokens).toBe(2048);
		expect(parsed.preset.providerSettings?.maxContext).toBe(128000);
		expect(parsed.preset.providerSettings?.stream).toBe(true);

		const blocks = parsed.preset.promptBlocks;
		expect(blocks.map((b) => b.identifier)).toEqual(["main", "nsfw", "depthInject", "jailbreak"]);

		// prompt_order disabled override respected
		expect(blocks[1].enabled).toBe(false);

		// Cache-tier classification:
		// main & nsfw are pre-history static -> Tier 0
		// depthInject has injection_position === 1 -> Tier 2
		// jailbreak is after chatHistory -> Tier 2
		expect(blocks[0].tier).toBe(0);
		expect(blocks[1].tier).toBe(0);
		expect(blocks[2].tier).toBe(2);
		expect(blocks[2].injectionDepth).toBe(2);
		expect(blocks[3].tier).toBe(2);
		expect(parsed.chatHistoryIndex).toBe(3);
	});

	it("maps RisuAI bot role to assistant and avoids duplicating top-level prompts present in promptTemplate", () => {
		const risuJson = {
			name: "Risu Template Order Preset",
			mainPrompt: "Top-level main prompt.",
			globalNote: "Top-level global note.",
			jailbreak: "Top-level jailbreak.",
			promptTemplate: [
				{ type: "main", role: "system", text: "" },
				{ type: "plain", role: "bot", name: "Prefill", text: "Bot assistant prefill." },
				{ type: "chat" },
				{ type: "globalNote", role: "system", text: "" },
				{ type: "jailbreak", role: "system", text: "" },
			],
		};

		const parsed = parsePreset(JSON.stringify(risuJson), "risu-order.json");
		const blocks = parsed.preset.promptBlocks;
		expect(blocks.map((b) => b.content)).toEqual([
			"Top-level main prompt.",
			"Bot assistant prefill.",
			"Top-level global note.",
			"Top-level jailbreak.",
		]);
		expect(blocks[1].role).toBe("assistant");
		expect(parsed.chatHistoryIndex).toBe(2);
		expect(parsed.preset.postHistoryInstructions).toBeUndefined();
	});

	it("classifies POST_HISTORY_IDENTIFIERS as Tier 2 even when placed before chatHistory in prompt_order", () => {
		const stPreset = {
			name: "Early Jailbreak Preset",
			prompts: [
				{ identifier: "main", name: "Main", role: "system", content: "Main prompt.", enabled: true },
				{ identifier: "jailbreak", name: "JB", role: "system", content: "Post-history note.", enabled: true },
				{ identifier: "chatHistory", name: "Chat History", role: "system", content: "", marker: true },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "main", enabled: true },
						{ identifier: "jailbreak", enabled: true },
						{ identifier: "chatHistory", enabled: true },
					],
				},
			],
		};

		const parsed = parsePreset(JSON.stringify(stPreset), "early-jb.json");
		const byId = new Map(parsed.preset.promptBlocks.map((b) => [b.identifier, b]));
		expect(byId.get("main")?.tier).toBe(0);
		expect(byId.get("jailbreak")?.tier).toBe(2);
	});

	it("rejects synthetic high-compression preset bombs (.risup and .risupreset) without OOM", () => {
		// 20 MiB of zeros compresses to ~20 KiB, exceeding 16 MiB preset decompression cap
		const zeros = new Uint8Array(20 * 1024 * 1024);
		const zlibBomb = new Uint8Array(deflateSync(zeros));
		const risupBomb = encodeRPack(zlibBomb);
		expect(() => parsePreset(risupBomb, "bomb.risup")).toThrow(/Invalid preset: decompressed payload exceeds maximum/i);

		const gzipBomb = new Uint8Array(gzipSync(zeros));
		expect(() => parsePreset(gzipBomb, "bomb.risupreset")).toThrow(
			/Invalid preset: decompressed payload exceeds maximum/i,
		);
	});

	it("deterministically remaps reserved builtin-* IDs across SillyTavern, RisuAI, and native preset parsers", () => {
		expect(ensureNonBuiltInPresetId("builtin-roleplay-default")).toBe("custom-builtin-roleplay-default");
		expect(ensureNonBuiltInPresetId("BUILTIN-Custom")).toBe("custom-BUILTIN-Custom");
		expect(ensureNonBuiltInPresetId("my-normal-preset")).toBe("my-normal-preset");

		// SillyTavern preset named "Builtin Roleplay Default"
		const stParsed = parsePreset(
			JSON.stringify({
				name: "Builtin Roleplay Default",
				temperature: 0.8,
				top_p: 0.9,
				prompts: [{ identifier: "main", name: "Main", role: "system", content: "Hello", enabled: true }],
			}),
			"builtin-roleplay-default.json",
		);
		expect(stParsed.preset.id).toBe("custom-builtin-roleplay-default");
		expect(stParsed.preset.id).not.toMatch(/^builtin-/i);

		// RisuAI binary .risup preset named "Builtin Creative Story"
		const risupBytes = encodeRisup({
			name: "Builtin Creative Story",
			temperature: 0.9,
			mainPrompt: "Tell a story.",
		});
		const risuParsed = parsePreset(risupBytes, "builtin-creative-story.risup");
		expect(risuParsed.preset.id).toBe("custom-builtin-creative-story");
		expect(risuParsed.preset.id).not.toMatch(/^builtin-/i);

		// Native exported preset with uppercase BUILTIN- id and colliding filename fallback
		const nativeParsed = parsePreset(
			JSON.stringify({
				id: "BUILTIN-roleplay-default",
				promptBlocks: [{ identifier: "main", name: "Main", role: "system", content: "Hi", enabled: true, tier: 0 }],
			}),
			"builtin-roleplay-default.json",
		);
		expect(nativeParsed.preset.id).toBe("custom-builtin-roleplay-default");
		expect(nativeParsed.preset.id).not.toMatch(/^builtin-/i);
	});
});
