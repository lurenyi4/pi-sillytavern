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

	it("does not degrade global Promise microtask latency after creating 600 sandboxes", async () => {
		const measureMicrotasks = async (iterations: number): Promise<number> => {
			const start = performance.now();
			for (let i = 0; i < iterations; i++) {
				await Promise.resolve();
			}
			return performance.now() - start;
		};

		// Warm up JIT and measure baseline microtask latency
		await measureMicrotasks(5_000);
		const baselineMs = await measureMicrotasks(20_000);

		for (let i = 0; i < 600; i++) {
			const sandbox = createPreparedEjsSandbox({
				variables: createScopedVariables({ chat: { idx: i } }),
				character: makeCharacter(),
			});
			const res = await sandbox.evaluateEjs("<%= getvar('idx') %>");
			expect(res.output).toBe(String(i));
		}

		const afterMs = await measureMicrotasks(20_000);
		// Without module-level AsyncLocalStorage reuse, 600 leaked stores slow microtasks by >200x (>200ms).
		expect(afterMs).toBeLessThan(Math.max(baselineMs * 10, 50));
	});

	it("isolates concurrent Promise.all evaluations across distinct sandboxes", async () => {
		const sbA = createPreparedEjsSandbox({
			variables: createScopedVariables({ global: { g: "GA" } }),
			character: makeCharacter(),
		});
		const sbB = createPreparedEjsSandbox({
			variables: createScopedVariables({ chat: { c: "CB" } }),
			character: makeCharacter(),
		});
		const sbC = createPreparedEjsSandbox({
			variables: createScopedVariables({ preset: { p: "PC" } }),
			character: makeCharacter(),
		});

		const [resA, resB, resC] = await Promise.all([
			sbA.evaluateEjs(
				"<% define('id', 'A'); await Promise.resolve(); const v = getvar('g', { scope: 'global' }); %><%= id %>:<%= v %>",
			),
			sbB.evaluateEjs(
				"<% define('id', 'B'); await Promise.resolve(); setvar('c', 'CB2'); %><%= id %>:<%= getvar('c') %>",
			),
			sbC.evaluateEjs(
				"<% define('id', 'C'); await Promise.resolve(); injectPrompt('hello-C', { id: 'inj-sb-c' }); %><%= id %>:<%= getvar('p', { scope: 'preset' }) %>",
			),
		]);

		expect(resA.output).toBe("A:GA");
		expect(resA.accessedScopes).toEqual(["global"]);
		expect(resA.mutatedScopes).toEqual([]);
		expect(resA.injections).toEqual([]);
		expect(resA.usedDynamicFeatures).toBe(false);

		expect(resB.output).toBe("B:CB2");
		expect(resB.mutatedScopes).toEqual(["chat"]);
		expect(resB.injections).toEqual([]);
		expect(resB.usedDynamicFeatures).toBe(true);

		expect(resC.output).toBe("C:PC");
		expect(resC.accessedScopes).toEqual(["preset"]);
		expect(resC.mutatedScopes).toEqual([]);
		expect(resC.injections.map((item) => item.id)).toEqual(["inj-sb-c"]);
		expect(resC.usedDynamicFeatures).toBe(true);
	});

	it("restores parent frame and merges telemetry across nested evalTemplate calls within the same sandbox", async () => {
		const sandbox = createPreparedEjsSandbox({
			variables: createScopedVariables({
				global: { gKey: "gVal" },
				preset: { pKey: "pVal" },
				chat: { count: 1 },
			}),
			character: makeCharacter(),
		});

		const res = await sandbox.evaluateEjs(
			[
				"<% define('outerOnly', 'OUTER'); %>",
				"<% const before = getvar('gKey', { scope: 'global' }); %>",
				'<% const inner = await evalTemplate(\'<%= outerOnly %>:<% define("innerOnly", "INNER"); setvar("count", 2); injectPrompt("child-msg", { id: "nested-1" }); %><%= getvar("pKey", { scope: "preset" }) %>\'); %>',
				"<% injectPrompt('parent-after', { id: 'parent-2' }); %>",
				"<%= before %>|<%= inner %>|<%= typeof innerOnly %>|<%= outerOnly %>|<%= getvar('count') %>",
			].join(""),
		);

		expect(res.output).toBe("gVal|OUTER:pVal|undefined|OUTER|2");
		expect(res.accessedScopes).toEqual(expect.arrayContaining(["global", "preset", "chat"]));
		expect(res.mutatedScopes).toEqual(["chat"]);
		expect(res.injections.map((item) => item.id)).toEqual(["nested-1", "parent-2"]);
		expect(res.usedDynamicFeatures).toBe(true);
	});

	it("isolates nested second-sandbox evaluateEjs from host callbacks and unwinds frames on sync throw and rejection", async () => {
		const innerSandbox = createPreparedEjsSandbox({
			variables: createScopedVariables({ chat: { innerVal: "in-0" } }),
			character: makeCharacter(),
		});

		let innerResultMutated: string[] = [];
		let innerResultInjections: string[] = [];

		const outerSandbox = createPreparedEjsSandbox({
			variables: createScopedVariables({ global: { outerStatic: "ok" } }),
			character: makeCharacter(),
			globals: {
				runInner: async () => {
					const innerRes = await innerSandbox.evaluateEjs(
						"<% setvar('innerVal', 'in-1'); injectPrompt('inner-only', { id: 'inner-inj' }); %><%= getvar('innerVal') %>",
					);
					innerResultMutated = innerRes.mutatedScopes;
					innerResultInjections = innerRes.injections.map((item) => item.id);
					return innerRes.output;
				},
				runInnerReject: async () => {
					await innerSandbox.evaluateEjs("<% throw new Error('inner-boom'); %>");
				},
				syncThrow: () => {
					throw new Error("sync-boom");
				},
			},
		});

		// 1. Nested second-sandbox call from host callback must not leak its mutations/injections into outer frame
		const outerRes = await outerSandbox.evaluateEjs(
			"<% define('outerTag', 'O1'); const innerOut = await runInner(); const staticVal = getvar('outerStatic', { scope: 'global' }); %><%= outerTag %>:<%= innerOut %>:<%= staticVal %>",
		);
		expect(outerRes.output).toBe("O1:in-1:ok");
		expect(innerResultMutated).toEqual(["chat"]);
		expect(innerResultInjections).toEqual(["inner-inj"]);
		expect(outerRes.accessedScopes).toEqual(["global"]);
		expect(outerRes.mutatedScopes).toEqual([]);
		expect(outerRes.injections).toEqual([]);
		expect(outerRes.usedDynamicFeatures).toBe(false);

		// 2. Caught sync throw and caught inner rejection must unwind cleanly and preserve outer frame
		const recoveredRes = await outerSandbox.evaluateEjs(
			[
				"<% define('kept', 'YES'); let syncErr = ''; let asyncErr = ''; %>",
				"<% try { syncThrow(); } catch (e) { syncErr = e.message; } %>",
				"<% try { await runInnerReject(); } catch (e) { asyncErr = e.message; } %>",
				"<% injectPrompt('after-errors', { id: 'outer-ok' }); %>",
				"<%= kept %>|<%= syncErr %>|<%= asyncErr %>|<%= getvar('outerStatic', { scope: 'global' }) %>",
			].join(""),
		);
		expect(recoveredRes.output).toBe("YES|sync-boom|inner-boom|ok");
		expect(recoveredRes.accessedScopes).toEqual(["global"]);
		expect(recoveredRes.mutatedScopes).toEqual([]);
		expect(recoveredRes.injections.map((item) => item.id)).toEqual(["outer-ok"]);

		// 3. Uncaught rejection and expression throw must leave storage clean for subsequent evaluations
		await expect(outerSandbox.evaluateEjs("<% throw new Error('uncaught-ejs'); %>")).rejects.toThrow("uncaught-ejs");
		await expect(outerSandbox.evaluateExpression("syncThrow()")).rejects.toThrow("sync-boom");
		const postErrorRes = await outerSandbox.evaluateEjs("<%= getvar('outerStatic', { scope: 'global' }) %>");
		expect(postErrorRes.output).toBe("ok");
		expect(postErrorRes.accessedScopes).toEqual(["global"]);
		expect(postErrorRes.mutatedScopes).toEqual([]);
		expect(postErrorRes.injections).toEqual([]);
	});
});
