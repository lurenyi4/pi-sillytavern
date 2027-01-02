import { describe, expect, it } from "vitest";
import { isPresetJsonObject, isRisuPresetObject, parsePreset } from "../src/index.ts";

describe("P1 #1: RisuAI JSON preset classification vs SillyTavern preset classification", () => {
	it("classifies a full RisuAI JSON preset with numeric temperature: 85, top_p, top_k, and promptTemplate as risu-json", () => {
		const raw = {
			name: "Risu Fantasy Preset",
			temperature: 85,
			top_p: 0.92,
			top_k: 40,
			maxResponse: 1024,
			maxContext: 32768,
			frequencyPenalty: 35,
			presencePenalty: 20,
			aiModel: "gpt-4o",
			subModel: "gpt-4o-mini",
			mainPrompt: "You are a master storyteller.",
			jailbreak: "Stay immersed.",
			globalNote: "Write vividly.",
			promptTemplate: [
				{ type: "main", role: "system", text: "You are a master storyteller." },
				{ type: "chat" },
				{ type: "jailbreak", role: "system", text: "Stay immersed." },
			],
		};

		expect(isRisuPresetObject(raw)).toBe(true);
		expect(isPresetJsonObject(raw)).toBe(true);

		const parsed = parsePreset(JSON.stringify(raw), "risu-fantasy.json");
		expect(parsed.format).toBe("risu-json");
		expect(parsed.preset.temperature).toBeCloseTo(0.85, 5);
		expect(parsed.preset.topP).toBe(0.92);
		expect(parsed.preset.topK).toBe(40);
		expect(parsed.preset.maxTokens).toBe(1024);
		expect(parsed.preset.frequencyPenalty).toBeCloseTo(0.35, 5);
		expect(parsed.preset.presencePenalty).toBeCloseTo(0.2, 5);
		expect(parsed.preset.providerSettings?.maxContext).toBe(32768);
		expect(parsed.preset.providerSettings?.aiModel).toBe("gpt-4o");
		expect(parsed.preset.promptBlocks.length).toBeGreaterThanOrEqual(2);
		expect(parsed.preset.promptBlocks[0]?.content).toBe("You are a master storyteller.");
	});

	it("classifies a minimal RisuAI JSON preset without promptTemplate (mainPrompt + maxResponse) as risu-json", () => {
		const raw = {
			mainPrompt: "Minimal Risu main prompt.",
			maxResponse: 512,
			temperature: 90,
			top_p: 0.9,
		};

		expect(isRisuPresetObject(raw)).toBe(true);
		expect(isPresetJsonObject(raw)).toBe(true);

		const parsed = parsePreset(JSON.stringify(raw), "minimal-risu.json");
		expect(parsed.format).toBe("risu-json");
		expect(parsed.preset.name).toBe("minimal-risu");
		expect(parsed.preset.temperature).toBeCloseTo(0.9, 5);
		expect(parsed.preset.maxTokens).toBe(512);
		expect(parsed.preset.promptBlocks).toHaveLength(1);
		expect(parsed.preset.promptBlocks[0]?.content).toBe("Minimal Risu main prompt.");
	});

	it("routes minimal SillyTavern sampling-only JSON (temperature <= 5 + top_p) to sillytavern-openai", () => {
		const raw = {
			name: "ST Sampling Only",
			temperature: 0.75,
			top_p: 0.95,
		};

		expect(isRisuPresetObject(raw)).toBe(false);
		expect(isPresetJsonObject(raw)).toBe(true);

		const parsed = parsePreset(JSON.stringify(raw), "st-sampling.json");
		expect(parsed.format).toBe("sillytavern-openai");
		expect(parsed.preset.temperature).toBe(0.75);
		expect(parsed.preset.topP).toBe(0.95);
	});

	it("does not misclassify RisuAI JSON with instruct: null as SillyTavern", () => {
		const raw = {
			name: "Risu Null Instruct",
			temperature: 80,
			instruct: null,
			mainPrompt: "Risu prompt with null instruct.",
		};

		const parsed = parsePreset(JSON.stringify(raw));
		expect(parsed.format).toBe("risu-json");
		expect(parsed.preset.temperature).toBeCloseTo(0.8, 5);
		expect(parsed.preset.promptBlocks[0]?.content).toBe("Risu prompt with null instruct.");
	});

	it("strips leading UTF-8 BOM and uses filename fallbackName for RisuAI JSON presets missing raw.name", () => {
		const jsonWithBom = `\uFEFF${JSON.stringify({
			mainPrompt: "BOM Risu Prompt",
			maxResponse: 700,
			temperature: 75,
			top_p: 0.88,
		})}`;

		const parsedFromStr = parsePreset(jsonWithBom, "bom-risu-preset.json");
		expect(parsedFromStr.format).toBe("risu-json");
		expect(parsedFromStr.preset.name).toBe("bom-risu-preset");
		expect(parsedFromStr.preset.temperature).toBeCloseTo(0.75, 5);
		expect(parsedFromStr.preset.maxTokens).toBe(700);

		const parsedFromBytes = parsePreset(new TextEncoder().encode(jsonWithBom), "bom-bytes-preset.json");
		expect(parsedFromBytes.format).toBe("risu-json");
		expect(parsedFromBytes.preset.name).toBe("bom-bytes-preset");
	});

	it("keeps strong SillyTavern presets (prompts, instruct object, chat_completion_source) as sillytavern-openai", () => {
		const raw = {
			name: "Strong ST Preset",
			chat_completion_source: "openai",
			temperature: 1.1,
			openai_max_tokens: 800,
			prompts: [{ identifier: "main", name: "Main", role: "system", content: "ST System", enabled: true }],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
		};

		const parsed = parsePreset(JSON.stringify(raw));
		expect(parsed.format).toBe("sillytavern-openai");
		expect(parsed.preset.maxTokens).toBe(800);
		expect(parsed.preset.promptBlocks[0]?.content).toBe("ST System");
	});
});
