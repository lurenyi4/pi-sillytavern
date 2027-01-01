import { type CharacterCard, createScopedVariables, EventBus, type Lorebook, type Preset } from "@pi-sillytavern/core";
import { formatForDeepSeek, formatForGemini } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it } from "vitest";
import {
	expandVariableMacros,
	InMemoryTavernHost,
	PromptTemplatePlugin,
	parseInitialVariablesContent,
	seedInitialVariables,
	stripDollarMetaKeys,
	TavernHelper,
	tavern_events,
} from "../src/index.ts";

function createTestCharacter(characterBook?: Lorebook): CharacterCard {
	return {
		id: "char-pipeline",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Lyra",
		description: "Archivist of the Starlight Library.",
		personality: "Analytical and warm.",
		scenario: "Late evening in the archive.",
		firstMes: "Welcome back.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Always stay in character.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		characterBook,
		extensions: {},
	};
}

describe("ST-Prompt-Template Lifecycle Pipeline & Cache-First Guarantees", () => {
	it("parses [InitialVariables] in both JSON and YAML and seeds only missing keys", () => {
		const yamlVars = parseInitialVariablesContent("hp: 100\nmana: 40\ninventory:\n  - Lantern\n");
		expect(yamlVars).toEqual({ hp: 100, mana: 40, inventory: ["Lantern"] });

		const jsonVars = parseInitialVariablesContent('{"gold": 25, "hp": 999}');
		expect(jsonVars).toEqual({ gold: 25, hp: 999 });

		const scoped = createScopedVariables({ chat: { hp: 75 } });
		const book: Lorebook = {
			id: "lb-init",
			name: "InitBook",
			entries: [
				{
					uid: "init-1",
					keys: [],
					secondaryKeys: [],
					comment: "[InitialVariables]",
					content: "hp: 100\nmana: 50\nlocation: Archive",
					constant: true,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};

		const result = seedInitialVariables({ lorebooks: [book] }, scoped);
		expect(result.changed).toBe(true);
		// Existing key `hp` must NOT be overwritten
		expect(scoped.chat.hp).toBe(75);
		expect(scoped.chat.mana).toBe(50);
		expect(scoped.chat.location).toBe("Archive");
	});

	it("keeps Tier 0 prefixHash byte-identical across turns while dynamic EJS variables update in Tier 2", async () => {
		const lorebook: Lorebook = {
			id: "lb-cache",
			name: "CacheTestBook",
			entries: [
				{
					uid: "init",
					keys: [],
					secondaryKeys: [],
					comment: "[InitialVariables]",
					content: "turn: 1\nhp: 100",
					constant: true,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
				{
					uid: "static-lore",
					keys: [],
					secondaryKeys: [],
					comment: "Static World Rules",
					content: "@@cache_tier 0\nThe Archive exists outside linear time for <%= getchar('name') %>.",
					constant: true,
					selective: false,
					insertionOrder: 10,
					enabled: true,
				},
				{
					uid: "dynamic-hud",
					keys: [],
					secondaryKeys: [],
					comment: "Dynamic HUD",
					content: "Current Turn: <%= getvar('turn') %>, HP: <%= getvar('hp') %>",
					constant: true,
					selective: false,
					insertionOrder: 20,
					enabled: true,
				},
				{
					uid: "gen-before",
					keys: [],
					secondaryKeys: [],
					comment: "[GENERATE:BEFORE]",
					content: "<% setvar('computedStatus', getvar('hp') > 50 ? 'Healthy' : 'Wounded'); %>",
					constant: false,
					selective: false,
					insertionOrder: 5,
					enabled: true,
				},
				{
					uid: "gen-after",
					keys: [],
					secondaryKeys: [],
					comment: "[GENERATE:AFTER]",
					content: "Status Summary: <%= getvar('computedStatus') %>",
					constant: false,
					selective: false,
					insertionOrder: 30,
					enabled: true,
				},
				{
					uid: "cond-wounded",
					keys: [],
					secondaryKeys: [],
					comment: "Wounded Reminder",
					content: "@@activate\n@@if getvar('hp') <= 50\nCharacter is wounded!",
					constant: false,
					selective: false,
					insertionOrder: 40,
					enabled: true,
				},
			],
		};

		const character = createTestCharacter(lorebook);
		const plugin = new PromptTemplatePlugin();
		const variables = createScopedVariables();

		// Turn 1: hp = 100, turn = 1
		const turn1 = await plugin.compileWithTemplates({
			character,
			history: [],
			userInput: "Hello Lyra",
			variables,
		});

		// Turn 2: hp drops to 30, turn advances to 2
		variables.chat.turn = 2;
		variables.chat.hp = 30;
		const turn2 = await plugin.compileWithTemplates({
			character,
			history: [],
			userInput: "Check my wounds",
			variables,
		});

		// CRITICAL CACHE-FIRST INVARIANT: Tier 0 prefixHash MUST be identical!
		expect(turn1.tier0.prefixHash).toBe(turn2.tier0.prefixHash);
		expect(turn1.warnings).toHaveLength(0);
		expect(turn2.warnings).toHaveLength(0);

		// Static EJS block stayed in Tier 0
		expect(turn1.tier0.canonicalText).toContain("The Archive exists outside linear time for Lyra.");
		// Dynamic EJS HUD was routed into Tier 2 and updated between turns
		expect(turn1.tier2.blocks.some((b) => b.content.includes("Current Turn: 1, HP: 100"))).toBe(true);
		expect(turn2.tier2.blocks.some((b) => b.content.includes("Current Turn: 2, HP: 30"))).toBe(true);
		// [GENERATE:BEFORE] + [GENERATE:AFTER] computed status accurately
		expect(turn1.tier2.blocks.some((b) => b.content.includes("Status Summary: Healthy"))).toBe(true);
		expect(turn2.tier2.blocks.some((b) => b.content.includes("Status Summary: Wounded"))).toBe(true);
		// @@if conditional entry only activated on Turn 2
		expect(turn1.tier2.blocks.some((b) => b.content.includes("Character is wounded!"))).toBe(false);
		expect(turn2.tier2.blocks.some((b) => b.content.includes("Character is wounded!"))).toBe(true);
	});

	it("emits a cache warning when a dynamic EJS block is forced into Tier 0 via @@cache_tier 0", async () => {
		const preset: Preset = {
			id: "preset-1",
			name: "WarnPreset",
			promptBlocks: [
				{
					identifier: "bad-tier0",
					name: "Forced Static Dynamic Block",
					role: "system",
					content: "@@cache_tier 0\nHP is <%= getvar('hp') %>",
					enabled: true,
					tier: 0,
				},
			],
		};

		const plugin = new PromptTemplatePlugin();
		const compiled = await plugin.compileWithTemplates({
			character: createTestCharacter(),
			preset,
			history: [],
			variables: createScopedVariables({ chat: { hp: 42 } }),
		});

		expect(compiled.tier0.canonicalText).toContain("HP is 42");
		expect(compiled.warnings.some((w) => w.includes("Cache warning"))).toBe(true);
	});

	it("runs [RENDER:BEFORE] and [RENDER:AFTER] hooks and integrates with EventBus", async () => {
		const lorebook: Lorebook = {
			id: "lb-render",
			name: "RenderBook",
			entries: [
				{
					uid: "r-before",
					keys: [],
					secondaryKeys: [],
					comment: "[RENDER:BEFORE]",
					content: "<header>Start</header>",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
				{
					uid: "r-after",
					keys: [],
					secondaryKeys: [],
					comment: "[RENDER:AFTER]",
					content: "@@iframe height=120\n<footer>End</footer>",
					constant: false,
					selective: false,
					insertionOrder: 2,
					enabled: true,
				},
			],
		};

		const character = createTestCharacter(lorebook);
		const eventBus = new EventBus();
		const plugin = new PromptTemplatePlugin({
			getCharacter: () => character,
		});
		const unregister = plugin.register(eventBus);

		const renderedPayload = await eventBus.emit("MESSAGE_RENDERED", {
			sessionId: "s-1",
			messageId: "m-1",
			renderedContent: "Hello <%= getchar('name') %>",
		});

		// Untrusted chat message bodies must NOT execute EJS markers by default;
		// trusted [RENDER:BEFORE] / [RENDER:AFTER] hooks still run.
		expect(renderedPayload.renderedContent).toBe(
			"<header>Start</header>\nHello <%= getchar('name') %>\n<footer>End</footer>",
		);

		const directRender = await plugin.renderMessage("Body", { character });
		expect(directRender.isIframe).toBe(true);
		expect(directRender.iframeOptions).toBe("height=120");

		// Untrusted message body with side-effectful EJS + MVU macro + @@iframe must remain inert literal text
		const vars = createScopedVariables({ chat: { secret: "top-secret", mutated: false } });
		const untrustedRender = await plugin.renderMessage(
			"@@iframe\n<% setvar('mutated', true); %>Leaked=<%= getvar('secret') %> {{get_chat_variable::secret}}",
			{ variables: vars },
		);
		expect(untrustedRender.isIframe).toBe(false);
		expect(vars.chat.mutated).toBe(false);
		expect(untrustedRender.content).toContain("<% setvar('mutated', true); %>");
		expect(untrustedRender.content).toContain("{{get_chat_variable::secret}}");
		expect(untrustedRender.content).not.toContain("top-secret");

		unregister();
		expect(eventBus.listenerCount()).toBe(0);
	});

	it("expands MVU variable macros, strips $-prefixed meta keys, and demotes dynamic macros out of Tier 0", async () => {
		const vars = createScopedVariables({
			global: { theme: "noir" },
			chat: {
				stats: {
					hp: 100,
					$meta: { extensible: true },
					nested: { $internal: 1, armor: "plate" },
				},
			},
			message: { 0: { mood: "calm" } },
		});

		expect(stripDollarMetaKeys(vars.chat.stats)).toEqual({
			hp: 100,
			nested: { armor: "plate" },
		});

		const expanded = expandVariableMacros(
			[
				"Theme={{get_global_variable::theme}}",
				"HP={{get_chat_variable::stats.hp}}",
				"Mood={{get_message_variable::mood}}",
				"Quoted={{format_chat_variable_quoted::stats.nested.armor}}",
				"Yaml={{format_chat_variable::stats}}",
			].join("\n"),
			vars,
			{ messageVariables: { mood: "calm" } },
		);
		expect(expanded.usedMutableScope).toBe(true);
		expect(expanded.text).toContain("Theme=noir");
		expect(expanded.text).toContain("HP=100");
		expect(expanded.text).toContain("Mood=calm");
		expect(expanded.text).toContain('Quoted="plate"');
		expect(expanded.text).toContain("hp: 100");
		expect(expanded.text).toContain("armor: plate");
		expect(expanded.text).not.toContain("$meta");
		expect(expanded.text).not.toContain("$internal");

		// Integration with PromptTemplatePlugin: dynamic variable macros are demoted to Tier 2
		const preset: Preset = {
			id: "preset-mvu",
			name: "MVU Preset",
			promptBlocks: [
				{
					identifier: "mvu-block",
					name: "MVU Status",
					role: "system",
					content: "HP={{get_chat_variable::stats.hp}}",
					enabled: true,
					tier: 0,
				},
			],
		};

		const plugin = new PromptTemplatePlugin();
		const turn1 = await plugin.compileWithTemplates({
			character: createTestCharacter(),
			preset,
			history: [],
			variables: vars,
		});
		(vars.chat.stats as Record<string, unknown>).hp = 45;
		const turn2 = await plugin.compileWithTemplates({
			character: createTestCharacter(),
			preset,
			history: [],
			variables: vars,
		});

		// Tier 0 prefixHash stays identical across turns!
		expect(turn1.tier0.prefixHash).toBe(turn2.tier0.prefixHash);
		expect(turn1.tier2.blocks.some((b) => b.content.includes("HP=100"))).toBe(true);
		expect(turn2.tier2.blocks.some((b) => b.content.includes("HP=45"))).toBe(true);
	});

	it("synchronizes matched @INJECT directives back into tier arrays, hashes, tokens, and Gemini/DeepSeek formatters", async () => {
		const basePreset: Preset = {
			id: "preset-inject-sync-base",
			name: "InjectSyncBasePreset",
			promptBlocks: [
				{
					identifier: "base-rules",
					name: "Base Rules",
					role: "system",
					content: "Follow the rules.",
					enabled: true,
					tier: 0,
				},
			],
		};
		const preset: Preset = {
			id: "preset-inject-sync",
			name: "InjectSyncPreset",
			promptBlocks: [
				...basePreset.promptBlocks,
				{
					identifier: "injector",
					name: "Rule Injector",
					role: "system",
					content: [
						'@INJECT pos=after target="preset.block.base-rules" role=system',
						"ALWAYS_VERIFIED",
						"@END_INJECT",
					].join("\n"),
					enabled: true,
					tier: 2,
				},
			],
		};

		const plugin = new PromptTemplatePlugin();
		const history = [{ id: "m1", role: "user" as const, content: "Hello", createdAt: 1, swipes: [], swipeId: 0 }];
		const baseline = await plugin.compileWithTemplates({
			character: createTestCharacter(),
			preset: basePreset,
			history,
		});
		const compiled = await plugin.compileWithTemplates({
			character: createTestCharacter(),
			preset,
			history,
		});

		// Matched @INJECT must inherit targetBlock.tier (Tier 0) and appear immediately after preset.block.base-rules
		const baseIdx = compiled.tier0.blocks.findIndex((b) => b.source === "preset.block.base-rules");
		expect(baseIdx).toBeGreaterThanOrEqual(0);
		expect(compiled.tier0.blocks[baseIdx + 1]?.content).toContain("ALWAYS_VERIFIED");
		expect(compiled.tier0.blocks[baseIdx + 1]?.tier).toBe(0);
		expect(compiled.tier2.blocks.some((b) => b.content.includes("ALWAYS_VERIFIED"))).toBe(false);

		// Hashes and token counts must reflect the injected Tier 0 block
		expect(compiled.tier0.prefixHash).not.toBe(baseline.tier0.prefixHash);
		expect(compiled.stablePrefixHash).not.toBe(baseline.stablePrefixHash);
		expect(compiled.tier0.estimatedTokens).toBeGreaterThan(baseline.tier0.estimatedTokens);
		expect(compiled.cacheablePrefixTokens).toBe(compiled.tier0.estimatedTokens + compiled.tier1.estimatedTokens);
		expect(compiled.totalEstimatedTokens).toBe(
			compiled.tier0.estimatedTokens + compiled.tier1.estimatedTokens + compiled.tier2.estimatedTokens,
		);

		const gemini = formatForGemini(compiled);
		const deepseek = formatForDeepSeek(compiled);

		const geminiSysText = (gemini.systemInstruction?.parts.map((p) => p.text) ?? []).join("\n");
		expect(geminiSysText).toContain("Follow the rules.");
		expect(geminiSysText).toContain("ALWAYS_VERIFIED");
		expect(geminiSysText.indexOf("Follow the rules.")).toBeLessThan(geminiSysText.indexOf("ALWAYS_VERIFIED"));

		const deepseekSysText = deepseek.messages
			.filter((m) => m.role === "system")
			.map((m) => m.content)
			.join("\n");
		expect(deepseekSysText).toContain("ALWAYS_VERIFIED");
		expect(deepseekSysText.indexOf("Follow the rules.")).toBeLessThan(deepseekSysText.indexOf("ALWAYS_VERIFIED"));
	});

	it("marks SillyTavern.getContext() access in Tier 0 templates as dynamic so Tier 0 prefixHash stays cache-safe", async () => {
		const preset: Preset = {
			id: "preset-st-ctx-dynamic",
			name: "STContextDynamicPreset",
			promptBlocks: [
				{
					identifier: "static-block",
					name: "Static",
					role: "system",
					content: "Static world rules.",
					enabled: true,
					tier: 0,
				},
				{
					identifier: "st-ctx-block",
					name: "STContext",
					role: "system",
					content: "ChatLen=<%= SillyTavern.getContext().chat.length %>",
					enabled: true,
					tier: 0,
				},
			],
		};

		const plugin = new PromptTemplatePlugin();
		const turn1 = await plugin.compileWithTemplates({
			character: createTestCharacter(),
			preset,
			history: [{ id: "m1", role: "user", content: "Hi", createdAt: 1, swipes: [], swipeId: 0 }],
		});
		const turn2 = await plugin.compileWithTemplates({
			character: createTestCharacter(),
			preset,
			history: [
				{ id: "m1", role: "user", content: "Hi", createdAt: 1, swipes: [], swipeId: 0 },
				{ id: "m2", role: "assistant", content: "Hello", createdAt: 2, swipes: [], swipeId: 0 },
			],
		});

		expect(turn1.tier0.prefixHash).toBe(turn2.tier0.prefixHash);
		expect(turn1.tier2.blocks.some((b) => b.content.includes("ChatLen=1"))).toBe(true);
		expect(turn2.tier2.blocks.some((b) => b.content.includes("ChatLen=2"))).toBe(true);
	});

	it("passes messages, chatId, messageIndex, swipeId, and swipes into EJS [RENDER:*] hooks", async () => {
		const lorebook: Lorebook = {
			id: "lb-render-history",
			name: "RenderHistoryBook",
			entries: [
				{
					uid: "r-meta",
					keys: [],
					secondaryKeys: [],
					comment: "[RENDER:AFTER]",
					content:
						"Chat=<%= chatId %>|Idx=<%= messageIndex %>|Swipe=<%= swipeId %>/<%= swipes.length %>|LastUser=<%= lastUserMessage %>|Count=<%= getChatMessages().length %>",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};

		const plugin = new PromptTemplatePlugin();
		const rendered = await plugin.renderMessage("Assistant reply", {
			character: createTestCharacter(lorebook),
			chatId: "chat-99",
			messageIndex: 1,
			swipeId: 2,
			swipes: ["v0", "v1", "v2"],
			messages: [
				{ id: "m0", role: "user", content: "First user line", createdAt: 1, swipes: [], swipeId: 0 },
				{
					id: "m1",
					role: "assistant",
					content: "Assistant reply",
					createdAt: 2,
					swipes: [
						{ id: "s0", content: "v0", createdAt: 2 },
						{ id: "s1", content: "v1", createdAt: 2 },
						{ id: "s2", content: "v2", createdAt: 2 },
					],
					swipeId: 2,
				},
			],
		});

		expect(rendered.content).toContain("Chat=chat-99|Idx=1|Swipe=2/3|LastUser=First user line|Count=2");
	});

	it("invokes cross-plugin hooks (onPrepareContext, beforeEval, afterEval, beforeRender, afterRender) and bridges EventBus with session isolation", async () => {
		const lorebook: Lorebook = {
			id: "lb-hooks",
			name: "HooksBook",
			entries: [
				{
					uid: "gen-before-hook",
					keys: [],
					secondaryKeys: [],
					comment: "[GENERATE:BEFORE]",
					content: "Injected=<%= pluginTag %>|run=<%= runType %>|vis=<%= isVisual %>",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};

		const eventBus = new EventBus();
		const eventsSeen: string[] = [];
		eventBus.on("PROMPT_TEMPLATE_PREPARE_CONTEXT", (p) => {
			eventsSeen.push(`bus:prepare:${p.runType}:${p.isVisual}`);
			p.globals.pluginTag = "from-bus";
		});
		eventBus.on("PROMPT_TEMPLATE_BEFORE_EVAL", (p) => {
			eventsSeen.push(`bus:beforeEval:${p.label}`);
		});
		eventBus.on("PROMPT_TEMPLATE_AFTER_EVAL", (p) => {
			eventsSeen.push(`bus:afterEval:${p.label}`);
			p.content = `${p.content}|post`;
		});

		const plugin = new PromptTemplatePlugin({ eventBus });
		plugin.onPrepareContext((ctx) => {
			eventsSeen.push(`hook:prepare:${ctx.runType}`);
		});
		plugin.beforeRender((p) => {
			p.content = `[pre]${p.content}`;
		});
		plugin.afterRender((p) => {
			p.content = `${p.content}[post]`;
		});

		const compiled = await plugin.compileWithTemplates({
			character: createTestCharacter(lorebook),
			history: [],
			userInput: "Hi",
			chatId: "chat-hooks-1",
		});

		expect(compiled.tier2.blocks.some((b) => b.content.includes("Injected=from-bus|run=generate|vis=false|post"))).toBe(
			true,
		);
		expect(eventsSeen).toEqual([
			"hook:prepare:generate",
			"bus:prepare:generate:false",
			"bus:beforeEval:[GENERATE:BEFORE]",
			"bus:afterEval:[GENERATE:BEFORE]",
		]);

		const rendered = await plugin.renderMessage("Body", { character: createTestCharacter() });
		expect(rendered.content).toBe("[pre]Body[post]");

		// Verify TavernHelper bridges new core events (MESSAGE_RENDERED, BEFORE_PROMPT_BUILD, AFTER_PROMPT_BUILD) with session isolation
		const hostA = new InMemoryTavernHost({
			session: { id: "s-A", characterId: "c1", createdAt: 1, updatedAt: 1, messages: [], variables: {} },
			eventBus,
		});
		const hostB = new InMemoryTavernHost({
			session: { id: "s-B", characterId: "c1", createdAt: 1, updatedAt: 1, messages: [], variables: {} },
			eventBus,
		});
		const helperA = new TavernHelper(hostA);
		const helperB = new TavernHelper(hostB);
		const receivedA: string[] = [];
		const receivedB: string[] = [];
		helperA.eventOn(tavern_events.MESSAGE_RENDERED, () => {
			receivedA.push("rendered");
		});
		helperB.eventOn(tavern_events.MESSAGE_RENDERED, () => {
			receivedB.push("rendered");
		});
		await eventBus.emit("MESSAGE_RENDERED", { sessionId: "s-A", messageId: "m1", renderedContent: "hi" });
		expect(receivedA).toEqual(["rendered"]);
		expect(receivedB).toEqual([]);
		helperA.dispose();
		helperB.dispose();
	});

	it("applies beforeEval content mutations across beforeHooks, afterHooks, and register() BEFORE_PROMPT_BUILD", async () => {
		const lorebook: Lorebook = {
			id: "lb-mutate",
			name: "MutateBook",
			entries: [
				{
					uid: "gb-1",
					keys: [],
					secondaryKeys: [],
					comment: "[GENERATE:BEFORE]",
					content: "OriginalBefore",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
				{
					uid: "ga-1",
					keys: [],
					secondaryKeys: [],
					comment: "[GENERATE:AFTER]",
					content: "OriginalAfter",
					constant: false,
					selective: false,
					insertionOrder: 2,
					enabled: true,
				},
			],
		};

		const eventBus = new EventBus();
		const plugin = new PromptTemplatePlugin({
			eventBus,
			getCharacter: () => createTestCharacter(lorebook),
		});
		plugin.beforeEval((p) => {
			if (p.label === "[GENERATE:BEFORE]") {
				p.content = "MutatedBefore=<%= 2 + 2 %>";
			}
			if (p.label === "[GENERATE:AFTER]") {
				p.content = "MutatedAfter=<%= 3 + 3 %>";
			}
		});
		plugin.afterEval((p) => {
			p.content = `${p.content}|afterHook`;
		});

		const compiled = await plugin.compileWithTemplates({
			character: createTestCharacter(lorebook),
			history: [],
			userInput: "Hello",
			chatId: "chat-mutate-1",
		});

		expect(compiled.tier2.blocks.some((b) => b.content === "MutatedBefore=4|afterHook")).toBe(true);
		expect(compiled.tier2.blocks.some((b) => b.content === "MutatedAfter=6|afterHook")).toBe(true);

		// Also verify register()'s BEFORE_PROMPT_BUILD path applies beforeEval/afterEval mutations
		const unregister = plugin.register(eventBus);
		const dynamicInjections: Array<{ role?: "system" | "user" | "assistant"; content: string; source?: string }> = [];
		await eventBus.emit("BEFORE_PROMPT_BUILD", {
			sessionId: "chat-mutate-1",
			variables: createScopedVariables(),
			dynamicInjections,
		});
		unregister();

		expect(dynamicInjections.some((d) => d.content === "MutatedBefore=4|afterHook")).toBe(true);
		expect(dynamicInjections.some((d) => d.content === "MutatedAfter=6|afterHook")).toBe(true);
	});

	it("isolates per-message variables in renderPreparedMessage without mutating persisted message or swipe variables", async () => {
		const lorebook: Lorebook = {
			id: "lb-render-per-msg",
			name: "RenderPerMsgBook",
			entries: [
				{
					uid: "ra-1",
					keys: [],
					secondaryKeys: [],
					comment: "[RENDER:AFTER]",
					content: "[HP=<%= getvar('hp', { scope: 'message' }) %>]",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};
		const char = createTestCharacter(lorebook);
		const msg0Vars = { hp: 100 };
		const msg1Vars = { hp: 35 };
		const messages = [
			{
				id: "m0",
				role: "assistant" as const,
				content: "Turn 0",
				swipes: [{ id: "s0", content: "Turn 0", createdAt: 1, variables: msg0Vars }],
				swipeId: 0,
				variables: msg0Vars,
				createdAt: 1,
			},
			{
				id: "m1",
				role: "assistant" as const,
				content: "Turn 1",
				swipes: [{ id: "s1", content: "Turn 1", createdAt: 2, variables: msg1Vars }],
				swipeId: 0,
				variables: msg1Vars,
				createdAt: 2,
			},
		];

		const plugin = new PromptTemplatePlugin();
		const prepared = plugin.prepareRenderContext({
			character: char,
			messages,
			variables: createScopedVariables({ message: { hp: 999 } }),
		});

		const r0 = await plugin.renderPreparedMessage(prepared, messages[0].content, { messageIndex: 0 });
		const r1 = await plugin.renderPreparedMessage(prepared, messages[1].content, { messageIndex: 1 });

		expect(r0.content).toContain("[HP=100]");
		expect(r1.content).toContain("[HP=35]");
		// Original prepared.variables.message and persisted message vars remain untouched
		expect(prepared.variables.message).toEqual({ hp: 999 });
		expect(msg0Vars).toEqual({ hp: 100 });
		expect(msg1Vars).toEqual({ hp: 35 });
	});

	it("forwards context.messageVariables in renderMessage with deep-clone isolation and empty {} override", async () => {
		const lorebook: Lorebook = {
			id: "lb-render-msg-vars",
			name: "Render Msg Vars",
			entries: [
				{
					uid: "r-after",
					keys: [],
					secondaryKeys: [],
					comment: "[RENDER:AFTER]",
					content: `<%_ setvar("hp", 1, { scope: "message" }); _%>[HP=<%= getvar("hp", { scope: "message", defaults: "none" }) %>]`,
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};
		const char = createTestCharacter(lorebook);
		const callerMsgVars = { hp: 77 };
		const scopedVars = createScopedVariables({ message: { hp: 500 } });
		const messages = [
			{
				id: "m0",
				role: "assistant" as const,
				content: "Body",
				swipes: [{ id: "s0", content: "Body", createdAt: 1, variables: { hp: 42 } }],
				swipeId: 0,
				variables: { hp: 42 },
				createdAt: 1,
			},
		];

		const plugin = new PromptTemplatePlugin();

		// 1. Explicit messageVariables overrides both variables.message and messages[messageIndex]
		const rExplicit = await plugin.renderMessage("Trusted <%= getvar('hp', { scope: 'message' }) %>", {
			character: char,
			messages,
			variables: scopedVars,
			messageIndex: 0,
			messageVariables: callerMsgVars,
			trustMessageTemplates: true,
		});
		expect(rExplicit.content).toContain("Trusted 77");
		// Hook mutated message-scoped hp to 1 inside render, but caller objects must remain untouched
		expect(rExplicit.content).toContain("[HP=1]");
		expect(callerMsgVars).toEqual({ hp: 77 });
		expect(scopedVars.message).toEqual({ hp: 500 });

		// 2. Passing empty {} overrides message scope with empty object instead of falling back to messageIndex
		const rEmpty = await plugin.renderMessage("Trusted <%= getvar('hp', { scope: 'message', defaults: 'empty' }) %>", {
			character: char,
			messages,
			variables: scopedVars,
			messageIndex: 0,
			messageVariables: {},
			trustMessageTemplates: true,
		});
		expect(rEmpty.content).toContain("Trusted empty");

		// 3. Omitting messageVariables falls back to messages[messageIndex]
		const rFallback = await plugin.renderMessage("Trusted <%= getvar('hp', { scope: 'message' }) %>", {
			character: char,
			messages,
			variables: scopedVars,
			messageIndex: 0,
			trustMessageTemplates: true,
		});
		expect(rFallback.content).toContain("Trusted 42");
	});

	it("skips disabled lorebooks across seedInitialVariables, hooks, and @@always_enabled/@@activate decorators", async () => {
		const disabledBook: Lorebook = {
			id: "lb-disabled-tpl",
			name: "Disabled Template Book",
			enabled: false,
			entries: [
				{
					uid: "init-vars",
					keys: [],
					secondaryKeys: [],
					comment: "[InitialVariables]",
					content: "secretSeed: 999",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
				{
					uid: "gen-after",
					keys: [],
					secondaryKeys: [],
					comment: "[GENERATE:AFTER]",
					content: "DISABLED_GENERATE_HOOK",
					constant: false,
					selective: false,
					insertionOrder: 2,
					enabled: true,
				},
				{
					uid: "render-after",
					keys: [],
					secondaryKeys: [],
					comment: "[RENDER:AFTER]",
					content: "DISABLED_RENDER_HOOK",
					constant: false,
					selective: false,
					insertionOrder: 3,
					enabled: true,
				},
				{
					uid: "decorated",
					keys: [],
					secondaryKeys: [],
					comment: "Decorated entry",
					content: "@@always_enabled\n@@activate\nDISABLED_DECORATED_ENTRY",
					constant: false,
					selective: false,
					insertionOrder: 4,
					enabled: false,
				},
			],
		};

		const vars = createScopedVariables();
		const seeded = seedInitialVariables({ lorebooks: [disabledBook] }, vars);
		expect(seeded.changed).toBe(false);
		expect(vars.chat).not.toHaveProperty("secretSeed");

		const char = createTestCharacter(disabledBook);
		const plugin = new PromptTemplatePlugin();
		const compiled = await plugin.compileWithTemplates({
			character: char,
			lorebooks: [disabledBook],
			history: [],
			variables: vars,
			userInput: "Hello",
		});
		const compiledText = compiled.allMessages.map((m) => m.content).join("\n");
		expect(compiledText).not.toContain("DISABLED_GENERATE_HOOK");
		expect(compiledText).not.toContain("DISABLED_DECORATED_ENTRY");
		expect(vars.chat).not.toHaveProperty("secretSeed");

		const rendered = await plugin.renderMessage("Hello", {
			character: char,
			lorebooks: [disabledBook],
			variables: vars,
		});
		expect(rendered.content).toBe("Hello");
		expect(rendered.content).not.toContain("DISABLED_RENDER_HOOK");
	});

	it("preserves depth-spliced positions in allMessages when @INJECT directives run in compileWithTemplates", async () => {
		const lorebook: Lorebook = {
			id: "lb-inject-depth",
			name: "Inject + Depth",
			entries: [
				{
					uid: "depth-2",
					keys: ["signal"],
					secondaryKeys: [],
					comment: "Depth 2",
					content: "DEPTH_2_SPLICED",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
					position: "at_depth",
					depth: 2,
					role: "system",
				},
				{
					uid: "gen-inject",
					keys: [],
					secondaryKeys: [],
					comment: "[GENERATE:AFTER]",
					content: `<%_ _%>@INJECT position=after target=character.definition\nINJECTED_NOTE\n@END`,
					constant: false,
					selective: false,
					insertionOrder: 2,
					enabled: true,
				},
			],
		};
		const char = createTestCharacter(lorebook);
		const history = [
			{
				id: "h1",
				role: "user" as const,
				content: "Msg 1",
				swipes: [{ id: "s1", content: "Msg 1", createdAt: 1 }],
				swipeId: 0,
				createdAt: 1,
			},
			{
				id: "h2",
				role: "assistant" as const,
				content: "Msg 2",
				swipes: [{ id: "s2", content: "Msg 2", createdAt: 2 }],
				swipeId: 0,
				createdAt: 2,
			},
			{
				id: "h3",
				role: "user" as const,
				content: "Msg 3",
				swipes: [{ id: "s3", content: "Msg 3", createdAt: 3 }],
				swipeId: 0,
				createdAt: 3,
			},
			{
				id: "h4",
				role: "assistant" as const,
				content: "Msg 4",
				swipes: [{ id: "s4", content: "Msg 4", createdAt: 4 }],
				swipeId: 0,
				createdAt: 4,
			},
		];

		const plugin = new PromptTemplatePlugin();
		const compiled = await plugin.compileWithTemplates({
			character: char,
			history,
			userInput: "Send the signal now.",
		});

		const contents = compiled.allMessages.map((m) => m.content);
		const idxDepth2 = contents.findIndex((c) => c.includes("DEPTH_2_SPLICED"));
		const idxMsg4 = contents.findIndex((c) => c === "Msg 4");
		const idxUser = contents.findIndex((c) => c === "Send the signal now.");
		expect(idxDepth2).toBeGreaterThan(-1);
		expect(idxDepth2).toBeLessThan(idxMsg4);
		expect(idxMsg4).toBeLessThan(idxUser);
		expect(compiled.stablePrefixEndIndex).toBeLessThanOrEqual(idxDepth2);
	});
});
