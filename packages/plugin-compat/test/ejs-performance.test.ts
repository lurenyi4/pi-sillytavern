import { performance } from "node:perf_hooks";
import { type CharacterCard, createScopedVariables, type Lorebook } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { createPreparedEjsSandbox, PromptTemplatePlugin } from "../src/index.ts";

function makeCharacter(lorebook?: Lorebook): CharacterCard {
	return {
		id: "char-perf",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "Archivist of the Orbital Library.",
		personality: "Sharp and concise.",
		scenario: "Quiet observation deck.",
		firstMes: "Hello.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "bench",
		characterVersion: "1.0",
		characterBook: lorebook,
		extensions: {},
	};
}

describe("PreparedEjsSandbox reuse and AST caching", () => {
	it("isolates per-call define() and local bindings while sharing variables and lazy SillyTavern snapshot", async () => {
		const variables = createScopedVariables({ chat: { hp: 100 } });
		const sandbox = createPreparedEjsSandbox({
			variables,
			character: makeCharacter(),
			userName: "Traveler",
			chatId: "chat-iso",
		});

		// First call defines a helper and mutates chat variable
		const r1 = await sandbox.evaluateEjs(
			"<% define('secret', 42); const x = 1; setvar('hp', 80); %><%= secret %>-<%= x %>-<%= SillyTavern.getContext().chatMetadata.variables.hp %>",
		);
		expect(r1.output).toBe("42-1-80");
		expect(r1.mutatedScopes).toContain("chat");

		// Second call must NOT see `secret` or `x` from first call, and must see refreshed chat var
		const r2 = await sandbox.evaluateEjs(
			"<% const x = 2; %><%= typeof secret %>-<%= x %>-<%= SillyTavern.getContext().chatMetadata.variables.hp %>",
		);
		expect(r2.output).toBe("undefined-2-80");
		expect(r2.mutatedScopes).toHaveLength(0);

		// Shadowing a builtin like Math in one call must not affect subsequent calls
		const r3 = await sandbox.evaluateEjs("<% Math = 123; %><%= Math %>");
		expect(r3.output).toBe("123");
		const r4 = await sandbox.evaluateEjs("<%= Math.max(3, 9) %>");
		expect(r4.output).toBe("9");
	});

	it("evaluates 100 lorebook entries rapidly using a single prepared sandbox and cached ASTs", async () => {
		const entries = Array.from({ length: 100 }, (_, i) => ({
			uid: `e-${i}`,
			keys: [`k${i}`],
			secondaryKeys: [],
			comment: `Entry ${i}`,
			content: i % 2 === 0 ? "HP: <%= getvar('hp') %> / Char: <%= getchar('name') %>" : `Static lore entry ${i}`,
			constant: i < 10,
			selective: false,
			insertionOrder: i,
			enabled: true,
		}));

		const lorebook: Lorebook = { id: "lb-perf", name: "PerfBook", entries };
		const character = makeCharacter(lorebook);
		const plugin = new PromptTemplatePlugin({ userName: "Traveler" });
		const variables = createScopedVariables({ chat: { hp: 95 } });

		// Warmup
		await plugin.compileWithTemplates({ character, history: [], userInput: "hello", variables });

		const start = performance.now();
		const compiled = await plugin.compileWithTemplates({ character, history: [], userInput: "hello", variables });
		const elapsedMs = performance.now() - start;

		expect(compiled.allMessages.length).toBeGreaterThan(0);
		expect(elapsedMs).toBeLessThan(100);
	});

	it("isolates concurrent Promise.all evaluations on a shared PreparedEjsSandbox with zero cross-bleed", async () => {
		const variables = createScopedVariables({
			global: { gVal: "global-only" },
			chat: { cVal: "chat-only" },
		});
		const sandbox = createPreparedEjsSandbox({
			variables,
			character: makeCharacter(),
			userName: "Traveler",
		});

		// Interleave async ticks via await Promise.resolve() inside templates to force concurrent overlap
		const [staticRes, dynamicRes, injectRes] = await Promise.all([
			sandbox.evaluateEjs(
				"<% define('tag', 'A'); await Promise.resolve(); const v = getvar('gVal', { scope: 'global' }); %><%= tag %>:<%= v %>",
			),
			sandbox.evaluateEjs(
				"<% define('tag', 'B'); await Promise.resolve(); setvar('cVal', 'updated'); %><%= tag %>:<%= getvar('cVal') %>",
			),
			sandbox.evaluateEjs(
				"<% define('tag', 'C'); await Promise.resolve(); injectPrompt('injected-C', { id: 'inj-c' }); %><%= tag %>",
			),
		]);

		// Verify define() never cross-bled
		expect(staticRes.output).toBe("A:global-only");
		expect(dynamicRes.output).toBe("B:updated");
		expect(injectRes.output).toBe("C");

		// Verify accessedScopes / mutatedScopes / localInjections / Tier classification never cross-bled
		expect(staticRes.accessedScopes).toEqual(["global"]);
		expect(staticRes.mutatedScopes).toEqual([]);
		expect(staticRes.injections).toEqual([]);
		expect(staticRes.usedDynamicFeatures).toBe(false);

		expect(dynamicRes.mutatedScopes).toContain("chat");
		expect(dynamicRes.injections).toEqual([]);
		expect(dynamicRes.usedDynamicFeatures).toBe(true);

		expect(injectRes.mutatedScopes).toEqual([]);
		expect(injectRes.injections).toHaveLength(1);
		expect(injectRes.injections[0].id).toBe("inj-c");
		expect(injectRes.usedDynamicFeatures).toBe(true);
	});

	it("prevents process-global builtin and host-function poisoning across evaluations", async () => {
		const sandbox = createPreparedEjsSandbox({ character: makeCharacter() });

		await expect(sandbox.evaluateEjs("<% Date.now = () => 0; %><%= Date.now() %>")).rejects.toThrow();
		await expect(sandbox.evaluateEjs("<% String.leaked = 'pwn'; %><%= String.leaked %>")).rejects.toThrow();
		await expect(
			sandbox.evaluateEjs("<% encodeURIComponent.polluted = 1; %><%= encodeURIComponent.polluted %>"),
		).rejects.toThrow();

		// Process-global builtins and subsequent sandbox evaluations must remain completely intact
		expect(Date.now()).toBeGreaterThan(0);
		expect((encodeURIComponent as unknown as Record<string, unknown>).polluted).toBeUndefined();

		const clean = await sandbox.evaluateEjs(
			"<%= Date.now() > 0 %>|<%= typeof String.leaked %>|<%= typeof encodeURIComponent.polluted %>|<%= encodeURIComponent('a b') %>",
		);
		expect(clean.output).toBe("true|undefined|undefined|a%20b");
	});

	it("propagates child localInjections and parent extraGlobals through nested evalTemplate()", async () => {
		const sandbox = createPreparedEjsSandbox({
			character: makeCharacter(),
			variables: createScopedVariables({ chat: { mood: "calm" } }),
		});

		const res = await sandbox.evaluateEjs(
			"<%- await evalTemplate('msg=<%= message %> idx=<%= messageIndex %> extra=<%= childOnly %><% injectPrompt(\"from-child\", { id: \"child-inj\" }) %>', { childOnly: 'ok' }) %>",
			{ message: "hello-parent", messageIndex: 7, swipeId: 2, swipes: ["s0", "s1", "s2"] },
		);

		expect(res.output).toBe("msg=hello-parent idx=7 extra=ok");
		expect(res.injections).toHaveLength(1);
		expect(res.injections[0].id).toBe("child-inj");
		expect(res.injections[0].content).toBe("from-child");
		expect(res.usedDynamicFeatures).toBe(true);
	});

	it("returns immutable, always-fresh SillyTavern.getContext() snapshots across nested variable mutations", async () => {
		const variables = createScopedVariables({ chat: { stats: { hp: 100 } } });
		const sandbox = createPreparedEjsSandbox({
			variables,
			character: makeCharacter(),
			messages: [
				{
					id: "m1",
					role: "user",
					content: "hi",
					swipes: [{ id: "s1", content: "hi", createdAt: 1 }],
					swipeId: 0,
					createdAt: 1,
				},
			],
		});

		// Mutating cached snapshot via Object.assign or array push must throw
		await expect(
			sandbox.evaluateEjs("<% Object.assign(SillyTavern.getContext(), { name1: 'hacked' }); %>"),
		).rejects.toThrow();
		await expect(sandbox.evaluateEjs("<% SillyTavern.getContext().chat.push({ mes: 'evil' }); %>")).rejects.toThrow();

		// Nested variable mutation via _.set or direct nested object mutation must be reflected immediately
		const res = await sandbox.evaluateEjs(
			"<% const before = SillyTavern.getContext().chatMetadata.variables.stats.hp; _.set(variables.stats, 'hp', 42); const after = SillyTavern.getContext().chatMetadata.variables.stats.hp; %><%= before %>-><%= after %>",
		);
		expect(res.output).toBe("100->42");
	});

	it("supports dual-phase hooks and isolates swipes across render hooks", async () => {
		const lorebook: Lorebook = {
			id: "dual-hooks",
			name: "DualHooks",
			entries: [
				{
					uid: "dual-render",
					keys: [],
					secondaryKeys: [],
					comment: "Dual Render Hook",
					content: "@@render_before\n@@render_after\n<% swipes.push('mutated'); %>[len=<%= swipes.length %>]",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};

		const plugin = new PromptTemplatePlugin({ userName: "Traveler" });
		const rendered = await plugin.renderMessage("BODY", {
			lorebooks: [lorebook],
			swipes: ["orig"],
		});

		// Both before and after phases must run, and each must see isolated swipes length (1 -> 2 after push)
		expect(rendered.content).toBe("[len=2]\nBODY\n[len=2]");
	});
});
