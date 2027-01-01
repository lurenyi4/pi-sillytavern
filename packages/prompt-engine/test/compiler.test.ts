import {
	type CharacterCard,
	type ChatMessage,
	createScopedVariables,
	type Lorebook,
	type Preset,
} from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { canonicalizeMessages, PromptCacheAnalyzer, PromptCompiler, sha256Hex } from "../src/index.ts";

function makeCharacter(overrides?: Partial<CharacterCard>): CharacterCard {
	return {
		id: "char-lyra",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Lyra",
		description: "A sharp-witted arcane archivist residing in the Spire of Glass.",
		personality: "Curious, calm, protective of ancient knowledge.",
		scenario: "Late evening inside the starlit library.",
		firstMes: "You step past the brass astrolabe as Lyra looks up from her ledger.",
		mesExample: "<START>\n{{user}}: What is this tome?\n{{char}}: A map of forgotten tides.",
		creatorNotes: "",
		systemPrompt: "Stay strictly in character as Lyra.",
		postHistoryInstructions: "Write vivid third-person prose.",
		alternateGreetings: [],
		tags: ["fantasy"],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
		...overrides,
	};
}

function makePreset(): Preset {
	return {
		id: "preset-rp",
		name: "Cache-First RP",
		systemPrompt: "You are a collaborative fiction narrator.",
		promptBlocks: [
			{
				identifier: "style-guide",
				name: "Style Guide",
				role: "system",
				content: "Prefer grounded sensory details and concise dialogue.",
				enabled: true,
				tier: 0,
			},
			{
				identifier: "tail-reminder",
				name: "Tail Reminder",
				role: "system",
				content: "Do not speak for the user.",
				enabled: true,
				tier: 2,
			},
		],
	};
}

function makeLorebook(): Lorebook {
	return {
		id: "lb-world",
		name: "World Lore",
		scanDepth: 3,
		entries: [
			{
				uid: "const-spire",
				keys: [],
				secondaryKeys: [],
				comment: "Always-on Spire lore",
				content: "The Spire of Glass floats above the Azure Sea.",
				constant: true,
				selective: false,
				insertionOrder: 10,
				enabled: true,
			},
			{
				uid: "dyn-dragon",
				keys: ["dragon", "wyrm"],
				secondaryKeys: [],
				comment: "Dragon lore",
				content: "Ancient glass dragons nest beneath the northern cliffs.",
				constant: false,
				selective: false,
				insertionOrder: 20,
				enabled: true,
			},
			{
				uid: "dyn-relic",
				keys: ["relic", "astrolabe"],
				secondaryKeys: [],
				comment: "Relic lore",
				content: "The brass astrolabe aligns with eclipses to open sealed vaults.",
				constant: false,
				selective: false,
				insertionOrder: 30,
				enabled: true,
			},
		],
	};
}

function msg(id: string, role: ChatMessage["role"], content: string, swipeIndex = 0, swipes?: string[]): ChatMessage {
	const swipeList = (swipes ?? [content]).map((c, idx) => ({ id: `${id}-s${idx}`, content: c, createdAt: 100 + idx }));
	return {
		id,
		role,
		content,
		swipes: swipeList,
		swipeId: swipeIndex,
		createdAt: 100,
	};
}

describe("PromptCompiler (3-Tier Cache-First)", () => {
	const compiler = new PromptCompiler();

	it("keeps Tier 0 + Tier 1 prefix hash & bytes 100% identical when dynamic lorebooks, variables, and injections change in Tier 2", () => {
		const character = makeCharacter();
		const preset = makePreset();
		const lorebook = makeLorebook();
		const history: ChatMessage[] = [
			msg("m1", "assistant", "The astrolabe hums softly in the candlelight."),
			msg("m2", "user", "Good evening, Lyra. Ready to translate the scroll?"),
		];

		const turnA = compiler.compile({
			character,
			preset,
			lorebooks: [lorebook],
			history,
			userInput: "Have you heard rumors of a dragon near the cliffs?",
			variables: createScopedVariables({ chat: { mood: "calm", turn: 1 } }),
			authorsNote: "[Tone: mysterious]",
			dynamicInjections: [{ content: "Remember the lantern is flickering." }],
		});

		const turnB = compiler.compile({
			character,
			preset,
			lorebooks: [lorebook],
			history,
			userInput: "Actually, let's inspect the brass relic instead.",
			variables: createScopedVariables({ chat: { mood: "urgent", turn: 99, hp: 42 } }),
			authorsNote: "[Tone: tense action]",
			dynamicInjections: [{ content: "A storm breaks outside." }],
		});

		// Tier 0 and Tier 0+1 hashes and canonical strings MUST be 100% identical
		expect(turnA.tier0.prefixHash).toBe(turnB.tier0.prefixHash);
		expect(turnA.tier0.canonicalText).toBe(turnB.tier0.canonicalText);
		expect(turnA.stablePrefixHash).toBe(turnB.stablePrefixHash);
		expect(turnA.stablePrefixCanonical).toBe(turnB.stablePrefixCanonical);

		// Dynamic lorebooks triggered differently in Tier 2 only
		expect(turnA.tier2.triggeredLorebookIds).toContain("dyn-dragon");
		expect(turnB.tier2.triggeredLorebookIds).toContain("dyn-relic");
		expect(turnB.tier2.triggeredLorebookIds).not.toContain("dyn-dragon");

		// Constant lorebook is strictly in Tier 0
		expect(turnA.tier0.blocks.some((b) => b.source === "lorebook.constant.const-spire")).toBe(true);
		expect(turnA.tier2.blocks.some((b) => b.source?.startsWith("lorebook.constant"))).toBe(false);
	});

	it("preserves append-only Tier 1 prefix across multi-turn growth and strips reasoning tags", () => {
		const character = makeCharacter();
		const history1: ChatMessage[] = [
			msg("m1", "user", "Hello Lyra."),
			msg("m2", "assistant", "<think>Internal reasoning that must not leak</think>Greetings, traveler."),
		];
		const history2: ChatMessage[] = [
			...history1,
			msg("m3", "user", "Show me the archives."),
			msg("m4", "assistant", "Right this way.", 1, ["Draft one.", "Right this way — mind the steps."]),
		];

		const compiled1 = compiler.compile({ character, history: history1 });
		const compiled2 = compiler.compile({ character, history: history2 });

		expect(compiled1.tier0.prefixHash).toBe(compiled2.tier0.prefixHash);
		// Reasoning stripped from assistant history
		expect(compiled1.tier1.messages[1].content).toBe("Greetings, traveler.");
		// Active swipe selected
		expect(compiled2.tier1.messages[3].content).toBe("Right this way — mind the steps.");
		// First two Tier 1 messages are identical
		expect(compiled2.tier1.messages.slice(0, 2)).toEqual(compiled1.tier1.messages);
	});

	it("performs prefix-preserving checkpoint compaction only when exceeding maxContextTokens", () => {
		const character = makeCharacter();
		const longHistory: ChatMessage[] = Array.from({ length: 16 }, (_, i) =>
			msg(`m-${i}`, i % 2 === 0 ? "user" : "assistant", `Turn ${i}: ${"lorem ipsum ".repeat(25)}`),
		);

		const compacted = compiler.compile({
			character,
			history: longHistory,
			userInput: "What happened last?",
			options: {
				maxContextTokens: 600,
				compactToRatio: 0.7,
				minPreservedTurns: 4,
			},
		});

		expect(compacted.tier1.compacted).toBe(true);
		expect(compacted.tier1.checkpointIndex).toBeGreaterThan(0);
		expect(compacted.tier1.messages.length).toBeGreaterThanOrEqual(4);
		expect(compacted.tier1.messages.length).toBeLessThan(longHistory.length);
		expect(compacted.warnings.some((w) => w.includes("compacted at checkpoint index"))).toBe(true);
	});

	it("preserves sticky checkpointIndex and Tier 1 prefix across turns after compaction until active window exceeds maxContextTokens again", () => {
		const character = makeCharacter();
		const makeTurnMsg = (idx: number) =>
			msg(`m-${idx}`, idx % 2 === 0 ? "user" : "assistant", `Turn ${idx}: ${"archive telemetry log ".repeat(14)}`);

		const initialHistory: ChatMessage[] = Array.from({ length: 14 }, (_, i) => makeTurnMsg(i));

		// Turn 1: crosses maxContextTokens -> compacts once down to ~70%
		const turn1 = compiler.compile({
			character,
			history: initialHistory,
			userInput: "Next update?",
			options: {
				maxContextTokens: 900,
				compactToRatio: 0.65,
				minPreservedTurns: 4,
			},
		});

		expect(turn1.tier1.compacted).toBe(true);
		expect(turn1.tier1.checkpointIndex).toBeGreaterThan(0);
		const stickyCheckpoint = turn1.tier1.checkpointIndex;

		// Turn 2: append 1 small message, pass previousCheckpointIndex -> stays below maxContextTokens, no re-eviction
		const historyTurn2: ChatMessage[] = [...initialHistory, msg("m-14", "user", "Short follow-up question.")];
		const turn2 = compiler.compile({
			character,
			history: historyTurn2,
			userInput: "Still within budget?",
			options: {
				maxContextTokens: 900,
				compactToRatio: 0.65,
				minPreservedTurns: 4,
				previousCheckpointIndex: stickyCheckpoint,
			},
		});

		const analyzer = new PromptCacheAnalyzer();
		expect(turn2.tier1.compacted).toBe(false);
		expect(turn2.tier1.checkpointIndex).toBe(stickyCheckpoint);
		// Exact Tier 1 prefix preserved byte-for-byte with identical prefix hash
		expect(turn2.tier1.messages.slice(0, turn1.tier1.messages.length)).toEqual(turn1.tier1.messages);
		expect(sha256Hex(canonicalizeMessages(turn2.tier1.messages.slice(0, turn1.tier1.messages.length)))).toBe(
			turn1.tier1.historyHash,
		);
		expect(analyzer.compare(turn1, turn2).tier1PrefixPreserved).toBe(true);

		// Turn 3: append another small assistant reply -> still preserves the exact same checkpointIndex
		const historyTurn3: ChatMessage[] = [...historyTurn2, msg("m-15", "assistant", "Short reply.")];
		const turn3 = compiler.compile({
			character,
			history: historyTurn3,
			userInput: "Another quick question?",
			options: {
				maxContextTokens: 900,
				compactToRatio: 0.65,
				minPreservedTurns: 4,
				previousCheckpointIndex: turn2.tier1.checkpointIndex,
			},
		});

		expect(turn3.tier1.compacted).toBe(false);
		expect(turn3.tier1.checkpointIndex).toBe(stickyCheckpoint);
		expect(turn3.tier1.messages.slice(0, turn2.tier1.messages.length)).toEqual(turn2.tier1.messages);
		expect(sha256Hex(canonicalizeMessages(turn3.tier1.messages.slice(0, turn2.tier1.messages.length)))).toBe(
			turn2.tier1.historyHash,
		);
		expect(analyzer.compare(turn2, turn3).tier1PrefixPreserved).toBe(true);

		// Turn 4: grow active window past maxContextTokens again -> advances checkpointIndex to a new sticky point
		const historyTurn4: ChatMessage[] = [...historyTurn3, ...Array.from({ length: 8 }, (_, j) => makeTurnMsg(16 + j))];
		const turn4 = compiler.compile({
			character,
			history: historyTurn4,
			userInput: "Now exceed again.",
			options: {
				maxContextTokens: 900,
				compactToRatio: 0.65,
				minPreservedTurns: 4,
				previousCheckpointIndex: turn3.tier1.checkpointIndex,
			},
		});

		expect(turn4.tier1.compacted).toBe(true);
		expect(turn4.tier1.checkpointIndex).toBeGreaterThan(stickyCheckpoint);
	});

	it("warns if volatile macros leak into Tier 0", () => {
		const character = makeCharacter({
			systemPrompt: "Current time is {{time}}. Stay in character.",
		});

		const compiled = compiler.compile({ character, history: [] });
		expect(compiled.warnings.some((w) => w.includes("time/random macro"))).toBe(true);
	});

	it("supports recursive lorebook chains, /regex/flags keys, and composite lorebookId:uid deduplication", () => {
		const bookA: Lorebook = {
			id: "book-a",
			name: "Book A",
			recursiveScanning: true,
			entries: [
				{
					uid: "1",
					keys: ["/astral\\s+gate/i"],
					secondaryKeys: [],
					comment: "Gate",
					content: "The Astral Gate leads directly to the Obsidian Citadel.",
					constant: false,
					selective: false,
					insertionOrder: 10,
					enabled: true,
				},
				{
					uid: "2",
					keys: ["Obsidian Citadel"],
					secondaryKeys: [],
					comment: "Citadel",
					content: "The Obsidian Citadel floats above the void.",
					constant: false,
					selective: false,
					insertionOrder: 20,
					enabled: true,
				},
			],
		};
		const bookB: Lorebook = {
			id: "book-b",
			name: "Book B",
			entries: [
				{
					uid: "1",
					keys: ["astral"],
					secondaryKeys: [],
					comment: "Same UID in different book",
					content: "Book B entry with uid 1 must not collide with Book A uid 1.",
					constant: false,
					selective: false,
					insertionOrder: 30,
					enabled: true,
				},
			],
		};

		const compiled = compiler.compile({
			character: makeCharacter({ characterBook: bookA }),
			lorebooks: [bookA, bookB],
			history: [],
			userInput: "We approach the Astral Gate.",
		});

		const tier2Text = compiled.tier2.blocks.map((b) => b.content).join("\n");
		expect(tier2Text).toContain("The Astral Gate leads directly to the Obsidian Citadel.");
		expect(tier2Text).toContain("The Obsidian Citadel floats above the void.");
		expect(tier2Text).toContain("Book B entry with uid 1 must not collide with Book A uid 1.");
		// bookA passed both as characterBook and in lorebooks must be deduplicated
		expect(
			compiled.tier2.blocks.filter((b) => b.content.includes("leads directly to the Obsidian Citadel")),
		).toHaveLength(1);
	});

	it("achieves >= 80% cumulative cache hit rate over a 30-turn 8k-budget benchmark", () => {
		const character = makeCharacter({
			description: "Detailed world bible entry. ".repeat(180),
			personality: "Complex character profile. ".repeat(80),
		});
		const history: ChatMessage[] = [];
		const analyzer = new PromptCacheAnalyzer();
		let checkpointIndex = 0;
		let prevCompiled: ReturnType<PromptCompiler["compile"]> | undefined;
		let totalInputTokens = 0;
		let totalCachedTokens = 0;

		for (let turn = 1; turn <= 30; turn++) {
			const userText = `Turn ${turn}: Tell me what happens next in the archives. ${"detail ".repeat(15)}`;
			const compiled = compiler.compile({
				character,
				history,
				userInput: userText,
				variables: createScopedVariables({ chat: { turn, hp: 100 - turn } }),
				options: {
					maxContextTokens: 8192,
					compactToRatio: 0.7,
					minPreservedTurns: 4,
					previousCheckpointIndex: checkpointIndex,
				},
			});

			checkpointIndex = compiled.tier1.checkpointIndex;
			totalInputTokens += compiled.totalEstimatedTokens;

			if (prevCompiled) {
				const diff = analyzer.compare(prevCompiled, compiled);
				if (diff.tier1PrefixPreserved) {
					totalCachedTokens += prevCompiled.cacheablePrefixTokens;
				} else if (diff.tier0Preserved) {
					totalCachedTokens += compiled.tier0.estimatedTokens;
				}
			}
			prevCompiled = compiled;

			history.push(msg(`u-${turn}`, "user", userText));
			history.push(msg(`a-${turn}`, "assistant", `Turn ${turn} reply: ${"narrative response ".repeat(20)}`));
		}

		const cumulativeHitRate = totalCachedTokens / totalInputTokens;
		expect(cumulativeHitRate).toBeGreaterThanOrEqual(0.8);
	});

	it("skips disabled embedded and external lorebooks without shadowing enabled books with the same id", () => {
		const disabledEmbedded: Lorebook = {
			id: "shared-book-id",
			name: "Disabled Embedded",
			enabled: false,
			entries: [
				{
					uid: "emb-const",
					keys: [],
					secondaryKeys: [],
					comment: "Disabled embedded constant",
					content: "DISABLED_EMBEDDED_CONST",
					constant: true,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};
		const enabledExternalSameId: Lorebook = {
			id: "shared-book-id",
			name: "Enabled External",
			enabled: true,
			entries: [
				{
					uid: "ext-kw",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "Enabled external keyword",
					content: "ENABLED_EXTERNAL_CRYSTAL",
					constant: false,
					selective: false,
					insertionOrder: 2,
					enabled: true,
				},
			],
		};
		const disabledExternal: Lorebook = {
			id: "disabled-ext",
			name: "Disabled External",
			enabled: false,
			entries: [
				{
					uid: "dis-ext-kw",
					keys: ["crystal"],
					secondaryKeys: [],
					comment: "Disabled external keyword",
					content: "DISABLED_EXTERNAL_CRYSTAL",
					constant: false,
					selective: false,
					insertionOrder: 3,
					enabled: true,
				},
			],
		};

		const character = makeCharacter({ characterBook: disabledEmbedded });
		const compiled = compiler.compile({
			character,
			lorebooks: [enabledExternalSameId, disabledExternal],
			history: [msg("m1", "user", "Tell me about the crystal.")],
		});

		const allText = compiled.allMessages.map((m) => m.content).join("\n");
		expect(allText).not.toContain("DISABLED_EMBEDDED_CONST");
		expect(allText).not.toContain("DISABLED_EXTERNAL_CRYSTAL");
		expect(allText).toContain("ENABLED_EXTERNAL_CRYSTAL");
	});
});
