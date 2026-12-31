import { type CharacterCard, createScopedVariables, type Lorebook } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { EjsTemplate, evaluateEjs, jsonPatch, lodashLite, matchKeys, parseJSON } from "../src/index.ts";

const sampleCharacter: CharacterCard = {
	id: "char-1",
	spec: "chara_card_v3",
	specVersion: "3.0",
	name: "Seraphina",
	description: "A wandering chronomancer.",
	personality: "Curious and calm.",
	scenario: "The Observatory of Glass",
	firstMes: "Time flows strangely here.",
	mesExample: "",
	creatorNotes: "",
	systemPrompt: "Stay in character.",
	postHistoryInstructions: "",
	alternateGreetings: [],
	tags: ["fantasy"],
	creator: "tester",
	characterVersion: "1.0",
	extensions: {},
};

const sampleLorebook: Lorebook = {
	id: "lb-1",
	name: "Chronicle",
	entries: [
		{
			uid: "wi-1",
			keys: ["clocktower"],
			secondaryKeys: [],
			comment: "Clocktower Lore",
			content: "The Clocktower strikes thirteen at dusk.",
			constant: false,
			selective: false,
			insertionOrder: 100,
			enabled: true,
		},
	],
};

describe("ST-Prompt-Template EJS Engine", () => {
	it("renders scriptlets, escaped output, raw output, comments, and whitespace trimming", async () => {
		const tpl = [
			"<%# comment that should disappear -%>",
			"<% const items = ['<b>a</b>', 'c']; -%>",
			"Escaped: <%= items[0] %>",
			"Raw: <%- items[0] %>",
			"  <%_ const joined = items.join(','); _%>  ",
			"Joined: <%- joined %>",
			"Literal: <%%= notEvaluated %%>",
		].join("\n");

		const res = await evaluateEjs(tpl);
		expect(res.hasEjsTags).toBe(true);
		expect(res.output).toContain("Escaped: &lt;b&gt;a&lt;/b&gt;");
		expect(res.output).toContain("Raw: <b>a</b>");
		expect(res.output).toContain("Joined: <b>a</b>,c");
		expect(res.output).toContain("Literal: <%= notEvaluated %>");
		expect(res.output).not.toContain("comment that should disappear");
	});

	it("preserves literal EJS tags inside <#escape-ejs> blocks", async () => {
		const tpl =
			"Before <%= 1 + 1 %> <#escape-ejs>Literal <%= 2 + 2 %> <% const x = 1; %></#escape-ejs> After <%= 3 + 3 %>";
		const res = await evaluateEjs(tpl);
		expect(res.output).toBe("Before 2 Literal <%= 2 + 2 %> <% const x = 1; %> After 6");
	});

	it("supports async/await inside templates and enforces timeout + sandbox isolation", async () => {
		const asyncTpl = "<% const val = await Promise.resolve(42); %>Answer=<%= val %>";
		const res = await evaluateEjs(asyncTpl);
		expect(res.output).toBe("Answer=42");

		// Sandbox must not expose Node.js `process`
		const sandboxCheck = await evaluateEjs("<%= typeof process %>");
		expect(sandboxCheck.output).toBe("undefined");

		// Sync infinite loop must terminate via step limit or timeout
		await expect(evaluateEjs("<% while (true) {} %>", { timeoutMs: 50 })).rejects.toThrow(/timed out|step limit/i);

		// Async hanging promise must time out
		await expect(evaluateEjs("<% await new Promise(() => {}); %>", { timeoutMs: 50 })).rejects.toThrow(/timed out/i);
	});

	it("supports getvar, setvar, variables proxy, getwi, getchar, injectPrompt, matchKeys, and _ helpers", async () => {
		const variables = createScopedVariables({
			global: { worldName: "Aethelgard" },
			character: { stats: { hp: 100, mp: 50 } },
			chat: { gold: 10 },
		});

		const tpl = [
			"<% setvar('stats.hp', getvar('stats.hp') - 15); -%>",
			"<% variables.gold = variables.gold + 5; -%>",
			"<% injectPrompt('Keep status bar updated.', { id: 'status-rule', role: 'system' }); -%>",
			"Char: <%= getchar('name') %> | First: <%= getchar('first_mes') %>",
			"World: <%= getvar('worldName') %> | Missing: <%= getvar('nope', { defaults: 'fallback' }) %>",
			"HP: <%= getvar('stats.hp', { scope: 'chat' }) %> | Gold: <%= variables.gold %>",
			"Lore: <%= getwi('Chronicle', 'Clocktower Lore') %>",
			"Match: <%= matchKeys('The Clocktower rings', ['/clocktower/i']) %>",
			"Clamp: <%= _.clamp(150, 0, 100) %> | Uniq: <%= _.uniq([1, 2, 2, 3]).join('-') %>",
			"InjectedCount: <%= getPromptsInjected().length %>",
		].join("\n");

		const res = await evaluateEjs(tpl, {
			variables,
			character: sampleCharacter,
			lorebooks: [sampleLorebook],
		});

		expect(res.output).toContain("Char: Seraphina | First: Time flows strangely here.");
		expect(res.output).toContain("World: Aethelgard | Missing: fallback");
		expect(res.output).toContain("HP: 85 | Gold: 15");
		expect(res.output).toContain("Lore: The Clocktower strikes thirteen at dusk.");
		expect(res.output).toContain("Match: true");
		expect(res.output).toContain("Clamp: 100 | Uniq: 1-2-3");
		expect(res.output).toContain("InjectedCount: 1");

		expect(res.usedDynamicFeatures).toBe(true);
		expect(res.mutatedScopes).toContain("chat");
		expect(res.injections).toHaveLength(1);
		expect(res.injections[0].tier).toBe(2);
		expect(res.injections[0].id).toBe("status-rule");
		expect(variables.chat.gold).toBe(15);
		expect((variables.chat.stats as Record<string, unknown>).hp).toBe(85);
	});

	it("provides safe lodash-lite helpers and blocks prototype pollution paths", () => {
		const target: Record<string, unknown> = { a: { b: 1 } };
		lodashLite.merge(target, { a: { c: 2 }, d: [3, 4] });
		expect(lodashLite.get(target, "a.c")).toBe(2);
		expect(lodashLite.has(target, "a.b")).toBe(true);
		expect(lodashLite.isEmpty({})).toBe(true);
		expect(lodashLite.isEmpty([1])).toBe(false);
		expect(lodashLite.sample(["only"])).toBe("only");
		expect(matchKeys("hello world", ["WORLD"])).toBe(true);
		expect(matchKeys("hello world", ["nope"])).toBe(false);

		expect(() => lodashLite.set({}, "__proto__.polluted", true)).toThrow(/Forbidden property path segment/);
		expect(() => lodashLite.get({}, "constructor.prototype")).toThrow(/Forbidden property path segment/);
	});

	it("supports incvar, decvar, delvar, insvar, scope aliases, patchVariables, chat helpers, activewi, define, and evalTemplate", async () => {
		const variables = createScopedVariables({
			global: { count: 10 },
			chat: { hp: 50, temp: "remove-me", tags: ["a"] },
			message: { 0: { turn: 1 } },
		});

		const tpl = [
			"<% incvar('hp', 20); decvar('hp', 5); -%>",
			"<% insvar('hp', 999); insvar('mana', 30); -%>",
			"<% delvar('temp'); -%>",
			"<% incGlobalVar('count', 2); -%>",
			"<% patchVariables([{ op: 'add', path: '/tags/-', value: 'b' }]); -%>",
			"<% define('double', (n) => n * 2); -%>",
			"<% activewi('Chronicle', 'Clocktower Lore'); -%>",
			"HP=<%= getLocalVar('hp') %> Mana=<%= getvar('mana') %> Temp=<%= getvar('temp', { defaults: 'gone' }) %>",
			"Count=<%= getGlobalVar('count') %> Tags=<%= getvar('tags').join(',') %>",
			"Double=<%= double(7) %> Nested=<%= await evalTemplate('<%= 3 * 4 %>') %>",
			"LastMsg=<%= getChatMessage(-1).mes %> CountMsgs=<%= getChatMessages().length %>",
			"HasInjected=<%= hasPromptsInjected() %>",
			"User=<%= userName %> Char=<%= charName %> Asm=<%= assistantName %>",
			"LastUser=<%= lastUserMessage %>@<%= lastUserMessageId %> LastChar=<%= lastCharMessage %>@<%= lastCharMessageId %> LastId=<%= lastMessageId %>",
			"STRead=<%= SillyTavern.getContext().name1 %>/<%= SillyTavern.getContext().name2 %> NoJQuery=<%= typeof SillyTavern.$ %>",
		].join("\n");

		const res = await evaluateEjs(tpl, {
			variables,
			character: sampleCharacter,
			lorebooks: [sampleLorebook],
			userName: "Traveler",
			chatId: "chat-42",
			messages: [
				{ id: "m0", role: "assistant", content: "Welcome!", createdAt: 1, swipes: [], swipeId: 0 },
				{ id: "m1", role: "user", content: "Hello Seraphina", createdAt: 2, swipes: [], swipeId: 0 },
				{ id: "m2", role: "assistant", content: "Greetings Traveler", createdAt: 3, swipes: [], swipeId: 0 },
			],
		});

		expect(res.output).toContain("HP=65 Mana=30 Temp=gone");
		expect(res.output).toContain("Count=12 Tags=a,b");
		expect(res.output).toContain("Double=14 Nested=12");
		expect(res.output).toContain("LastMsg=Greetings Traveler CountMsgs=3");
		expect(res.output).toContain("HasInjected=true");
		expect(res.output).toContain("User=Traveler Char=Seraphina Asm=Seraphina");
		expect(res.output).toContain("LastUser=Hello Seraphina@1 LastChar=Greetings Traveler@2 LastId=2");
		expect(res.output).toContain("STRead=Traveler/Seraphina NoJQuery=undefined");
		expect(res.injections.some((i) => i.content.includes("The Clocktower strikes thirteen at dusk."))).toBe(true);

		// Read-only SillyTavern proxy ignores mutations and keeps original values intact
		const roCheck = await evaluateEjs(
			"<% SillyTavern.getContext().name1 = 'hacked'; %><%= SillyTavern.getContext().name1 %>",
			{ userName: "Traveler" },
		);
		expect(roCheck.output).toBe("Traveler");
	});

	it("supports RFC 6902 jsonPatch, parseJSON, and EjsTemplate facade", async () => {
		const doc = { a: 1, b: [10, 20], c: { x: "old" } };
		const patched = jsonPatch(doc, [
			{ op: "test", path: "/a", value: 1 },
			{ op: "replace", path: "/c/x", value: "new" },
			{ op: "add", path: "/b/-", value: 30 },
			{ op: "copy", from: "/a", path: "/aCopy" },
			{ op: "move", from: "/aCopy", path: "/movedA" },
			{ op: "remove", path: "/a" },
		]);
		expect(patched).toEqual({ b: [10, 20, 30], c: { x: "new" }, movedA: 1 });
		// Original doc untouched (immutable clone)
		expect(doc.a).toBe(1);

		// Prototype pollution guard
		expect(() => jsonPatch({}, [{ op: "add", path: "/__proto__/polluted", value: true }])).toThrow(
			/Forbidden JSON Pointer segment/,
		);

		expect(parseJSON('{"ok":true}')).toEqual({ ok: true });
		expect(parseJSON("invalid-json", { fallback: 1 })).toEqual({ fallback: 1 });

		const scoped = createScopedVariables({ global: { g: 1 }, chat: { c: 2 } });
		const ctx = { variables: scoped, character: sampleCharacter };
		expect(EjsTemplate.prepareContext(ctx).character?.name).toBe("Seraphina");
		expect(EjsTemplate.allVariables(scoped)).toEqual({ g: 1, c: 2 });
		expect(await EjsTemplate.evalTemplate("Val=<%= getvar('c') %>", ctx)).toBe("Val=2");
	});

	it("blocks prototype pollution, host Function constructor escapes, and RCE payloads without node:vm", async () => {
		const variables = createScopedVariables({ chat: { hp: 100 } });

		// Attempting to pollute Object.prototype / Array.prototype must be blocked and NOT affect host or subsequent runs
		await expect(
			evaluateEjs("<% Object.prototype.stPolluted = 'yes'; Array.prototype.stArrPolluted = 'yes'; %>", {
				variables,
			}),
		).rejects.toThrow();
		expect((Object.prototype as Record<string, unknown>).stPolluted).toBeUndefined();
		expect((Array.prototype as unknown as Record<string, unknown>).stArrPolluted).toBeUndefined();

		// Attempting __proto__ mutation must be blocked
		await expect(evaluateEjs("<% ({}).__proto__.stProtoPolluted = 'yes'; %>", { variables })).rejects.toThrow();
		expect((Object.prototype as Record<string, unknown>).stProtoPolluted).toBeUndefined();

		const secondRun = await evaluateEjs("<%= ({}).stPolluted ?? 'clean' %>|<%= ([]).stArrPolluted ?? 'clean' %>", {
			variables,
		});
		expect(secondRun.output).toBe("clean|clean");

		// Attempting to reach host Function via exposed host functions/objects must be blocked
		const escapeChecks = await evaluateEjs(
			[
				"fnCtor=<%= typeof getvar.constructor %>",
				"lodashCtor=<%= typeof _.clamp.constructor %>",
				"stCtor=<%= typeof SillyTavern.getContext.constructor %>",
				"stCtxCtor=<%= typeof SillyTavern.getContext().constructor %>",
				"varsCtor=<%= typeof variables.constructor %>",
				"arrowCtor=<%= typeof (() => {}).constructor %>",
				"globalThis=<%= typeof globalThis %>",
				"Function=<%= typeof Function %>",
				"eval=<%= typeof eval %>",
				"require=<%= typeof require %>",
			].join("|"),
			{ variables, character: sampleCharacter },
		);
		expect(escapeChecks.output).toBe(
			"fnCtor=undefined|lodashCtor=undefined|stCtor=undefined|stCtxCtor=undefined|varsCtor=undefined|arrowCtor=undefined|globalThis=undefined|Function=undefined|eval=undefined|require=undefined",
		);

		// Known RCE / constructor-chain sandbox escape payloads must all fail
		await expect(evaluateEjs("<%= ({}).constructor.constructor('return 1')() %>")).rejects.toThrow();
		await expect(evaluateEjs("<%= this.constructor.constructor('return process')().env %>")).rejects.toThrow();
		await expect(evaluateEjs("<%= (() => {}).constructor('return process')() %>")).rejects.toThrow();
		await expect(evaluateEjs("<%= getvar.constructor('return process')() %>", { variables })).rejects.toThrow();
		await expect(evaluateEjs("<%= (function f() { return f(); })() %>")).rejects.toThrow(/call stack/i);
	});

	it("hardens ObjectPattern destructuring, nested evalTemplate budgets, allocation caps, getchar immutability, and Error.stack", async () => {
		const variables = createScopedVariables({ chat: { hp: 100 } });
		const card = structuredClone(sampleCharacter);

		// 1. ObjectPattern destructuring must block forbidden properties
		const destructured = await evaluateEjs(
			"<% const { call, bind, constructor: ctor } = getvar; %><%= typeof call %>|<%= typeof bind %>|<%= typeof ctor %>",
			{ variables },
		);
		expect(destructured.output).toBe("undefined|undefined|undefined");

		// 2. Shared execution budget across nested evalTemplate() calls
		await expect(
			evaluateEjs(
				"<% setvar('boom', '<' + '%- await evalTemplate(getvar(\"boom\")) %' + '>'); %><%- await evalTemplate(getvar('boom')) %>",
				{ variables },
			),
		).rejects.toThrow(/call stack|step limit|nesting depth|timeout/i);

		// 3. Array(N) and String.prototype.repeat / padStart / padEnd caps
		await expect(evaluateEjs("<%= Array(1e9).length %>")).rejects.toThrow(/RangeError|exceeds sandbox limit/i);
		await expect(evaluateEjs("<%= new Array(1e8).length %>")).rejects.toThrow(/RangeError|exceeds sandbox limit/i);
		await expect(evaluateEjs("<%= 'a'.repeat(1e8).length %>")).rejects.toThrow(/RangeError|exceeds sandbox limit/i);
		await expect(evaluateEjs("<%= 'a'.padStart(1e7, 'b').length %>")).rejects.toThrow(
			/RangeError|exceeds sandbox limit/i,
		);

		// 4. getchar() returns deep-frozen clone — host CharacterCard cannot be mutated
		await expect(
			evaluateEjs("<% Object.assign(getchar(), { name: 'PWNED' }); %>", { character: card }),
		).rejects.toThrow(/read-only/i);
		await expect(evaluateEjs("<% _.set(getchar(), 'name', 'PWNED'); %>", { character: card })).rejects.toThrow(
			/read-only/i,
		);
		await expect(evaluateEjs("<% _.merge(getchar(), { name: 'PWNED' }); %>", { character: card })).rejects.toThrow(
			/read-only/i,
		);
		expect(card.name).toBe("Seraphina");

		// 5. Error().stack must not leak host filesystem paths
		const stackRes = await evaluateEjs("<%= String(new Error('boom').stack || '') %>");
		expect(stackRes.output).not.toMatch(/\/app\/|node_modules|packages\/plugin-compat|\.ts:\d+/);
	});

	it("handles logical assignment short-circuiting, pre-declared for-of/for-in vars, try/finally control flow, and safe instanceof", async () => {
		// Logical assignments must short-circuit RHS side effects
		const logicRes = await evaluateEjs(
			[
				"<% let calls = 0; const bump = (v) => { calls++; return v; }; %>",
				"<% let a = 1; a ||= bump(99); %>",
				"<% let b = 0; b &&= bump(99); %>",
				"<% let c = 0; c ??= bump(99); %>",
				"<% let d = null; d ??= bump(42); %>",
				"<%= a %>|<%= b %>|<%= c %>|<%= d %>|<%= calls %>",
			].join(""),
		);
		expect(logicRes.output).toBe("1|0|0|42|1");

		// Pre-declared loop variables in for-of and for-in
		const loopRes = await evaluateEjs(
			[
				"<% let item; const out = []; for (item of ['x', 'y']) out.push(item); %>",
				"<% let key; const keys = []; for (key in { p: 1, q: 2 }) keys.push(key); %>",
				"<%= out.join(',') %>|<%= item %>|<%= keys.join(',') %>|<%= key %>",
			].join(""),
		);
		expect(loopRes.output).toBe("x,y|y|p,q|q");

		// try / finally control-flow semantics
		const tryFinallyRes = await evaluateEjs(
			[
				"<% let log = []; %>",
				"<% function f1() { try { return 'from-try'; } finally { log.push('fin1'); } } %>",
				"<% function f2() { try { return 'from-try'; } finally { return 'from-finally'; } } %>",
				"<% function f3() { for (let i = 0; i < 3; i++) { try { if (i === 1) break; } finally { log.push('b' + i); } } return log.join(','); } %>",
				"<%= f1() %>|<%= f2() %>|<%= f3() %>",
			].join(""),
		);
		expect(tryFinallyRes.output).toBe("from-try|from-finally|fin1,b0,b1");

		// Safe instanceof
		const instRes = await evaluateEjs(
			[
				"<%= ([] instanceof Array) %>",
				"<%= (new Date() instanceof Date) %>",
				"<%= (/abc/ instanceof RegExp) %>",
				"<%= (new Error('x') instanceof Error) %>",
				"<%= (new Map() instanceof Map) %>",
				"<%= (new Set() instanceof Set) %>",
				"<%= ({} instanceof Object) %>",
				"<%= (null instanceof Object) %>",
			].join("|"),
		);
		expect(instRes.output).toBe("true|true|true|true|true|true|true|false");
	});

	it("supports negative from/to indices in lookupOriginalTurns and returns empty array when start > end (P2.1)", async () => {
		const messages = [
			{ id: "m0", role: "assistant" as const, content: "Zero", createdAt: 1, swipes: [], swipeId: 0 },
			{ id: "m1", role: "user" as const, content: "One", createdAt: 2, swipes: [], swipeId: 0 },
			{ id: "m2", role: "assistant" as const, content: "Two", createdAt: 3, swipes: [], swipeId: 0 },
			{ id: "m3", role: "user" as const, content: "Three", createdAt: 4, swipes: [], swipeId: 0 },
		];

		const res = await evaluateEjs(
			[
				"<%= lookupOriginalTurns({ from: -2 }).map((t) => t.content).join(',') %>",
				"|",
				"<%= lookupOriginalTurns({ from: -3, to: -2 }).map((t) => t.content).join(',') %>",
				"|",
				"<%= lookupOriginalTurns({ from: -1, to: -3 }).length %>",
			].join(""),
			{ messages },
		);

		expect(res.output).toBe("Two,Three|One,Two|0");
	});

	it("rejects catastrophic-backtracking ReDoS regexes in EJS SafeInterpreter immediately (<50ms)", async () => {
		const evilInput = `${"a".repeat(24)}!`;

		// 1. Regex literal
		const t0 = performance.now();
		await expect(evaluateEjs(`<%= /(a+)+$/.test('${evilInput}') %>`)).rejects.toThrow(/unsafe regular expression/i);
		expect(performance.now() - t0).toBeLessThan(50);

		// 2. new RegExp(...)
		const t1 = performance.now();
		await expect(evaluateEjs(`<%= new RegExp('(a+)+$').test('${evilInput}') %>`)).rejects.toThrow(
			/unsafe regular expression/i,
		);
		expect(performance.now() - t1).toBeLessThan(50);

		// 3. RegExp(...) builtin call
		const t2 = performance.now();
		await expect(evaluateEjs(`<%= RegExp('(a+)+$').test('${evilInput}') %>`)).rejects.toThrow(
			/unsafe regular expression/i,
		);
		expect(performance.now() - t2).toBeLessThan(50);

		// 4. String.prototype.match with unsafe string pattern
		const t3 = performance.now();
		await expect(evaluateEjs(`<%= '${evilInput}'.match('(a+)+$') %>`)).rejects.toThrow(/unsafe regular expression/i);
		expect(performance.now() - t3).toBeLessThan(50);

		// 5. Legitimate EJS regexes still work normally
		const ok = await evaluateEjs(
			`<%= /^(?:foo|bar)+$/.test('foobarfoo') %>|<%= new RegExp('\\\\d+').exec('hp=42')[0] %>`,
		);
		expect(ok.output).toBe("true|42");
	});

	it("closes all 5 post-PR#9 ReDoS bypasses (grouped quantifiers, fixed-count alt, detached String.prototype, toString TOCTOU, matchKeys)", async () => {
		const evilInput = `${"a".repeat(26)}?`;

		// Bypass 1: grouped adjacent quantifiers & fixed-count overlapping alternations
		const t0 = performance.now();
		await expect(evaluateEjs(`<%= /(.*){5}!/.test('${evilInput}') %>`)).rejects.toThrow(/unsafe regular expression/i);
		await expect(evaluateEjs(`<%= /(.*)(.*)(.*)(.*)(.*)!/.test('${evilInput}') %>`)).rejects.toThrow(
			/unsafe regular expression/i,
		);
		await expect(evaluateEjs(`<%= /(a|aa){22}!/.test('${evilInput}') %>`)).rejects.toThrow(
			/unsafe regular expression/i,
		);
		expect(performance.now() - t0).toBeLessThan(50);

		// Bypass 2: detached String.prototype.match / search / matchAll via non-string receivers & .call/.apply/.bind
		const t1 = performance.now();
		await expect(
			evaluateEjs(
				`<% const obj = { match: "".match, toString() { return "${evilInput}"; } }; %><%= obj.match("(a+)+$") %>`,
			),
		).rejects.toThrow(/unsafe regular expression/i);
		await expect(
			evaluateEjs(
				`<% const obj = { search: "".search, toString() { return "${evilInput}"; } }; %><%= obj.search("(a+)+$") %>`,
			),
		).rejects.toThrow(/unsafe regular expression/i);
		await expect(
			evaluateEjs(
				`<% const obj = { matchAll: "".matchAll, toString() { return "${evilInput}"; } }; %><%= obj.matchAll("(a+)+$") %>`,
			),
		).rejects.toThrow(/unsafe regular expression/i);
		await expect(evaluateEjs(`<% const m = "".match; %><%= m.call("${evilInput}", "(a+)+$") %>`)).rejects.toThrow(
			/not a function|unsafe regular expression/i,
		);
		await expect(evaluateEjs(`<% const s = "".search; %><%= s.apply("${evilInput}", ["(a+)+$"]) %>`)).rejects.toThrow(
			/not a function|unsafe regular expression/i,
		);
		await expect(evaluateEjs(`<% const b = "".match.bind("${evilInput}"); %><%= b("(a+)+$") %>`)).rejects.toThrow(
			/not a function|unsafe regular expression/i,
		);
		expect(performance.now() - t1).toBeLessThan(50);

		// Bypass 3: stateful toString() TOCTOU bypass (coerced once so native match sees the validated string "safe")
		const t2 = performance.now();
		const toctouRes = await evaluateEjs(
			`<% let calls = 0; const evil = { toString() { return calls++ === 0 ? "safe" : "(a+)+$"; } }; %><%= "${evilInput}".match(evil) === null ? "blocked-toctou:" + calls : "matched" %>`,
		);
		expect(toctouRes.output).toBe("blocked-toctou:1");
		expect(performance.now() - t2).toBeLessThan(50);

		// Bypass 4: matchKeys helper rejects ReDoS regex keys cleanly without hanging
		const t3 = performance.now();
		expect(matchKeys(evilInput, ["/(a+)+$/", "/(a|aa){22}!/", "/(.*){5}!/"])).toBe(false);
		expect(performance.now() - t3).toBeLessThan(50);
		expect(matchKeys("Hello Aria", ["/^hello\\s+\\w+$/i"])).toBe(true);

		// Bypass 5: native higher-order callbacks (.map, Array.from, Set.prototype.forEach) cannot bypass capability-wrapped methods
		const t4 = performance.now();
		await expect(evaluateEjs(`<%= ["(a+)+$"].map("".match, "a".repeat(35) + "!") %>`)).rejects.toThrow(
			/unsafe regular expression/i,
		);
		await expect(evaluateEjs(`<%= [100000000].map("a".repeat, "a") %>`)).rejects.toThrow(/exceeds sandbox limit/i);
		await expect(evaluateEjs(`<%= Array.from(["(a+)+$"], "".match, "a".repeat(35) + "!") %>`)).rejects.toThrow(
			/unsafe regular expression/i,
		);
		await expect(evaluateEjs(`<% new Set(["(a+)+$"]).forEach("".match, "a".repeat(35) + "!"); %>`)).rejects.toThrow(
			/unsafe regular expression/i,
		);
		expect(performance.now() - t4).toBeLessThan(50);

		// Bypass 6: SAFE_ARRAY_BUILTIN.from TOCTOU length getter and oversized iterable cannot bypass sandbox array cap
		const toctouArrayRes = await evaluateEjs(
			`<% let n = 0; const tricky = { length: { valueOf() { return n++ === 0 ? 1 : 50000000; } } }; const out = Array.from(tricky); %><%= out.length + ":" + n %>`,
		);
		expect(toctouArrayRes.output).toBe("1:1");

		await expect(evaluateEjs(`<%= Array.from({ length: 50000000 }).length %>`)).rejects.toThrow(
			/exceeds sandbox limit/i,
		);

		const mappedRes = await evaluateEjs(
			`<%= Array.from({ 0: "a", 1: "b", length: 2 }, (v, i) => "#" + v + i).join(",") %>`,
		);
		expect(mappedRes.output).toBe("#a0,#b1");

		const thisArgRes = await evaluateEjs(`<%= Array.from({ 0: "a", 1: "b", length: 2 }, "".concat, "!").join(",") %>`);
		expect(thisArgRes.output).toBe("!a0,!b1");

		const iterMappedRes = await evaluateEjs(`<%= Array.from(new Set([1, 2, 3]), (v) => v + 10).join(",") %>`);
		expect(iterMappedRes.output).toBe("11,12,13");
	});

	it("exposes all 7 ST-Prompt-Template globals (isDryRun, runType, isVisual, lastMessage, chat, allVariables, EjsTemplate) and getPreset", async () => {
		const variables = createScopedVariables({
			global: { theme: "dark" },
			chat: { hp: 85 },
		});
		const messages = [
			{ id: "m0", role: "user" as const, content: "First line", createdAt: 1, swipes: [], swipeId: 0 },
			{ id: "m1", role: "assistant" as const, content: "Latest reply", createdAt: 2, swipes: [], swipeId: 0 },
		];
		const res = await evaluateEjs(
			[
				"dry=<%= isDryRun %>",
				"run=<%= runType %>",
				"vis=<%= isVisual %>",
				"last=<%= lastMessage %>",
				"chatLen=<%= chat.length %>",
				"allHp=<%= allVariables().hp %>",
				"tpl=<%= await EjsTemplate.evalTemplate('nested:<%= getvar(\"theme\") %>') %>",
				"preset=<%= getPreset('name') %>",
			].join("|"),
			{
				variables,
				messages,
				preset: { id: "p-1", name: "MainPreset", promptBlocks: [] },
				isDryRun: true,
				runType: "swipe",
				isVisual: false,
			},
		);

		expect(res.output).toBe(
			"dry=true|run=swipe|vis=false|last=Latest reply|chatLen=2|allHp=85|tpl=nested:dark|preset=MainPreset",
		);
	});

	it("excludes disabled lorebooks and respects skipEmbeddedCharacterBook in EJS getwi()", async () => {
		const disabledBook = {
			id: "lb-disabled",
			name: "Secret Grimoire",
			enabled: false,
			scope: "character" as const,
			boundCharacterId: sampleCharacter.id,
			entries: [
				{
					uid: "sec-1",
					keys: ["secret"],
					secondaryKeys: [],
					comment: "HiddenSpell",
					content: "FORBIDDEN_SECRET_TEXT",
					constant: false,
					selective: false,
					insertionOrder: 10,
					enabled: true,
				},
			],
		};
		const activeBook = {
			id: "lb-active",
			name: "Active Codex",
			enabled: true,
			scope: "global" as const,
			entries: [
				{
					uid: "act-1",
					keys: ["codex"],
					secondaryKeys: [],
					comment: "PublicEntry",
					content: "ALLOWED_PUBLIC_TEXT",
					constant: false,
					selective: false,
					insertionOrder: 10,
					enabled: true,
				},
			],
		};

		// 1. Disabled lorebook passed in context.lorebooks AND on character.characterBook must NOT leak into getwi()
		const disabledRes = await evaluateEjs(
			`<%= await getwi("Secret Grimoire", "HiddenSpell") %>|<%= await getwi("Active Codex", "PublicEntry") %>`,
			{
				character: { ...sampleCharacter, characterBook: disabledBook },
				lorebooks: [disabledBook, activeBook],
			},
		);
		expect(disabledRes.output).toBe("|ALLOWED_PUBLIC_TEXT");

		// 2. skipEmbeddedCharacterBook: true must omit character.characterBook even if enabled
		const enabledEmbedded = { ...disabledBook, enabled: true };
		const skippedRes = await evaluateEjs(
			`<%= await getwi("Secret Grimoire", "HiddenSpell") %>|<%= await getwi("Active Codex", "PublicEntry") %>`,
			{
				character: { ...sampleCharacter, characterBook: enabledEmbedded },
				lorebooks: [activeBook],
				skipEmbeddedCharacterBook: true,
			},
		);
		expect(skippedRes.output).toBe("|ALLOWED_PUBLIC_TEXT");
	});
});
