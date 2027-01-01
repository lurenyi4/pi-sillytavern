import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
	evaluateEjs,
	expandVariableMacros,
	extractIframeBlocks,
	formatVariableMacroValue,
	generateIframeClientShim,
	InMemoryTavernHost,
	PromptTemplatePlugin,
	stripDollarMetaKeys,
	TAVERN_HELPER_VERSION,
	TavernHelper,
	wrapIframeHtml,
	wrapTavernHelperScriptHtml,
} from "../src/index.ts";
import { MAX_VARIABLE_FORMAT_OUTPUT_CHARS } from "../src/prompt-template/variable-macros.ts";

describe("real-world character card compatibility regressions", () => {
	it("bumps TAVERN_HELPER_VERSION to >= 3.4.17 for MVU compatibility", () => {
		const [major, minor, patch] = TAVERN_HELPER_VERSION.split(".").map(Number);
		expect(major).toBeGreaterThanOrEqual(3);
		expect(major > 3 || minor > 4 || (minor === 4 && patch >= 17)).toBe(true);
	});

	it("extracts bare fenced HTML document/body blocks without language tag while leaving code fences untouched", () => {
		const bodyFence = [
			"Intro",
			"```",
			"<body><div id='app'>Hi</div><script>console.log(1)</script></body>",
			"```",
		].join("\n");
		const extracted = extractIframeBlocks(bodyFence);
		expect(extracted.blocks).toHaveLength(1);
		expect(extracted.blocks[0].html).toContain("<div id='app'>Hi</div>");
		expect(extracted.textWithPlaceholders).toContain("<!--PI_ST_IFRAME:iframe-block-1-->");

		const plainCodeFence = ["Intro", "```", "const a = 1;\nconsole.log(a);", "```"].join("\n");
		const untouched = extractIframeBlocks(plainCodeFence);
		expect(untouched.blocks).toHaveLength(0);
		expect(untouched.textWithPlaceholders).toBe(plainCodeFence);
	});

	it("emits SillyTavern, Vue/Lodash inheritance, Zod v4, jQuery, and synchronous worldbook/version shims", () => {
		const shim = generateIframeClientShim({
			scriptId: "s-1",
			scriptName: "TestScript",
			contextSnapshot: {
				chatId: "chat-42",
				characterId: "char-1",
				characterName: "Kuro",
				userName: "Player",
				charWorldbooks: { primary: "KuroBook", additional: ["ExtraBook"] },
				worldbookNames: ["KuroBook", "ExtraBook", "GlobalBook"],
				globalWorldbookNames: ["GlobalBook"],
			},
		});

		// Opaque-origin safety: shim must NOT attempt same-origin window.parent.Vue or window.parent._ reads
		expect(shim).not.toContain("window.parent.Vue");
		expect(shim).not.toContain("window.parent._");

		// Direct SillyTavern.* methods (e.g. _.debounce(SillyTavern.saveChat, 1000))
		expect(shim).toContain("window.SillyTavern = stContext;");
		expect(shim).toContain("saveChat:");
		expect(shim).toContain("getCurrentChatId:");
		expect(shim).toContain("loadWorldInfo:");
		expect(shim).toContain("POPUP_RESULT:");

		// Synchronous worldbook & version getters + event .stop() + postMessage sanitization
		expect(shim).toContain("KuroBook");
		expect(shim).toContain("unsub.stop = unsub;");
		expect(shim).toContain("function sanitizeForPostMessage");

		// Permissions-Policy unload -> pagehide remap and focus guard
		expect(shim).toContain('type === "unload" ? "pagehide"');
		expect(shim).toContain("HTMLElement.prototype.focus");

		// Zod v4 & jQuery helpers
		expect(shim).toContain("ZodObject");
		expect(shim).toContain("looseObject:");
		expect(shim).toContain(".prefault =");
		expect(shim).toContain("prettifyError:");
		expect(shim).toContain("toArray:");
		expect(shim).toContain("load:");
	});

	it("includes hidden #world_info_sort_order select inside script runner documents", () => {
		const html = wrapTavernHelperScriptHtml({
			id: "sort-script",
			name: "Worldbook Sort",
			content: "document.getElementById('world_info_sort_order').dispatchEvent(new Event('change'));",
		});
		expect(html).toContain('id="world_info_sort_order"');
		expect(html).toContain('<script src="/vendor/vue.global.prod.js"></script>');
	});

	it("loads /vendor/vue.global.prod.js synchronously in wrapIframeHtml head before card scripts and supports explicit vendorBaseUrl", () => {
		const wrapped = wrapIframeHtml("<div id='app'></div><script>window.Vue.createApp({}).mount('#app')</script>");
		const vueTagIdx = wrapped.indexOf('<script src="/vendor/vue.global.prod.js"></script>');
		const cardScriptIdx = wrapped.indexOf("window.Vue.createApp");
		expect(vueTagIdx).toBeGreaterThan(-1);
		expect(vueTagIdx).toBeLessThan(cardScriptIdx);

		const wrappedWithOrigin = wrapIframeHtml("<div id='app'></div>", {
			vendorBaseUrl: "http://127.0.0.1:3000/some/path",
		});
		expect(wrappedWithOrigin).toContain('<script src="http://127.0.0.1:3000/vendor/vue.global.prod.js"></script>');

		const scriptWithOrigin = wrapTavernHelperScriptHtml(
			{ id: "s-origin", name: "Origin Script", content: "console.log(typeof window.Vue);" },
			{ vendorBaseUrl: "http://127.0.0.1:3000" },
		);
		expect(scriptWithOrigin).toContain('<script src="http://127.0.0.1:3000/vendor/vue.global.prod.js"></script>');
	});

	it("does not desynchronize fenced HTML extraction after non-HTML code blocks (P1-1)", () => {
		// (a) ```json followed by ```html widget must extract the HTML widget cleanly
		const jsonThenHtml = [
			"Here is data:",
			"```json",
			'{"hp": 100}',
			"```",
			"",
			"```html",
			"<style>.card{color:red}</style><div class='card'>Widget</div>",
			"```",
		].join("\n");
		const extracted = extractIframeBlocks(jsonThenHtml);
		expect(extracted.blocks).toHaveLength(1);
		expect(extracted.blocks[0].source).toBe("fenced_html");
		expect(extracted.blocks[0].html).toBe("<style>.card{color:red}</style><div class='card'>Widget</div>");
		expect(extracted.textWithPlaceholders).toContain('```json\n{"hp": 100}\n```');
		expect(extracted.textWithPlaceholders).toContain("<!--PI_ST_IFRAME:iframe-block-1-->");

		// (b) ```yaml followed by ```html widget must extract cleanly
		const yamlThenHtml = [
			"```yaml",
			"hp: 100",
			"mp: 50",
			"```",
			"",
			"```html",
			'<div id="app">Widget</div><script>console.log(1)</script>',
			"```",
		].join("\n");
		const yamlHtmlExtracted = extractIframeBlocks(yamlThenHtml);
		expect(yamlHtmlExtracted.blocks).toHaveLength(1);
		expect(yamlHtmlExtracted.blocks[0].source).toBe("fenced_html");
		expect(yamlHtmlExtracted.blocks[0].html).toBe('<div id="app">Widget</div><script>console.log(1)</script>');
		expect(yamlHtmlExtracted.textWithPlaceholders).toContain("```yaml\nhp: 100\nmp: 50\n```");

		// (c) ```json and ```yaml followed by bare ```\n<body>...</body>\n``` must extract cleanly
		const jsonThenBareBody = [
			"```json",
			'{"a":1}',
			"```",
			"",
			"```",
			"<body><div id='bare-json'>Bare Widget</div></body>",
			"```",
		].join("\n");
		const jsonBareExtracted = extractIframeBlocks(jsonThenBareBody);
		expect(jsonBareExtracted.blocks).toHaveLength(1);
		expect(jsonBareExtracted.blocks[0].source).toBe("fenced_html");
		expect(jsonBareExtracted.blocks[0].html).toBe("<body><div id='bare-json'>Bare Widget</div></body>");
		expect(jsonBareExtracted.textWithPlaceholders).toContain('```json\n{"a":1}\n```');

		const yamlThenBareBody = [
			"```yaml",
			"status: active",
			"```",
			"",
			"```",
			"<body><section>YAML Bare Widget</section></body>",
			"```",
		].join("\n");
		const yamlBareExtracted = extractIframeBlocks(yamlThenBareBody);
		expect(yamlBareExtracted.blocks).toHaveLength(1);
		expect(yamlBareExtracted.blocks[0].source).toBe("fenced_html");
		expect(yamlBareExtracted.blocks[0].html).toBe("<body><section>YAML Bare Widget</section></body>");
		expect(yamlBareExtracted.textWithPlaceholders).toContain("```yaml\nstatus: active\n```");

		// (d) Prose starting with <body> between two ```js blocks must stay completely untouched
		const twoJsWithBodyProse = [
			"```js",
			"const x = 1;",
			"```",
			"<body>This is just prose mentioning body between JS blocks</body>",
			"```js",
			"const y = 2;",
			"```",
		].join("\n");
		const untouched = extractIframeBlocks(twoJsWithBodyProse);
		expect(untouched.blocks).toHaveLength(0);
		expect(untouched.textWithPlaceholders).toBe(twoJsWithBodyProse);
	});

	it("sanitizes circular references and depth > 12 uncloneable values before postMessage (P1-3)", async () => {
		const postedMessages: unknown[] = [];
		const listeners = new Map<string, Array<(ev: unknown) => void>>();
		const sandboxWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (ev: unknown) => void) {
				const arr = listeners.get(type) ?? [];
				arr.push(fn);
				listeners.set(type, arr);
			},
			removeEventListener() {},
			parent: {
				postMessage(msg: unknown) {
					// Must be structuredClone-safe (no DataCloneError from functions, symbols, or cycles)
					const cloned = structuredClone(msg) as { __piStRpc?: boolean; kind?: string; id?: string };
					postedMessages.push(cloned);
					if (cloned && cloned.__piStRpc === true && cloned.kind === "request" && cloned.id) {
						queueMicrotask(() => {
							for (const fn of listeners.get("message") ?? []) {
								fn({ data: { __piStRpc: true, kind: "response", id: cloned.id, result: true } });
							}
						});
					}
				},
			},
		};
		sandboxWindow.window = sandboxWindow;
		sandboxWindow.self = sandboxWindow;

		const ctx = vm.createContext({
			window: sandboxWindow,
			self: sandboxWindow,
			setTimeout,
			clearTimeout,
			Date,
			RegExp,
			Map,
			Set,
			Promise,
			Error,
			Object,
			Array,
			Symbol,
			JSON,
			Math,
		});
		vm.runInContext(generateIframeClientShim({ timeoutMs: 5000 }), ctx);

		// Build a Proxy-wrapped multi-branch circular object (like Vue 3 reactive proxies) and a shared DAG node
		const shared = { ok: 1 };
		const circularTarget: Record<string, unknown> = { name: "cycle", a: shared, b: shared };
		const circular = new Proxy(circularTarget, {});
		circularTarget.self = circular;
		circularTarget.left = circular;
		circularTarget.right = circular;

		// Build an object deeper than depth 12 containing non-cloneable function, Symbol, and Proxy
		let deep: Record<string, unknown> = {
			fn: () => "uncloneable",
			sym: Symbol("uncloneable"),
			proxy: new Proxy({ inner: 1 }, {}),
			leaf: "too-deep",
		};
		for (let i = 0; i < 15; i++) {
			deep = { nested: deep };
		}

		const helper = sandboxWindow.TavernHelper as {
			replaceVariables: (v: unknown) => Promise<unknown>;
		};
		// Trigger RPC postMessage with both circular Proxy and depth>12 payloads and await resolution to clear timers
		await expect(helper.replaceVariables({ circular, deep })).resolves.toBe(true);

		expect(postedMessages).toHaveLength(1);
		const msg = postedMessages[0] as { args: Array<{ circular: Record<string, unknown>; deep: unknown }> };
		expect(msg.args[0].circular.name).toBe("cycle");
		expect(msg.args[0].circular.a).toEqual({ ok: 1 });
		expect(msg.args[0].circular.b).toEqual({ ok: 1 });
		expect(msg.args[0].circular.self).toBeUndefined();
		expect(msg.args[0].circular.left).toBeUndefined();
		expect(msg.args[0].circular.right).toBeUndefined();

		// Walk down deep object and verify depth > 12 was pruned (no uncloneable function/symbol/Proxy leaked)
		let cursor = msg.args[0].deep as Record<string, unknown> | undefined;
		let depthReached = 0;
		while (cursor && typeof cursor === "object" && "nested" in cursor) {
			cursor = cursor.nested as Record<string, unknown> | undefined;
			depthReached++;
		}
		expect(depthReached).toBeLessThanOrEqual(12);
		expect(cursor).toEqual({});
	});

	it("clears pending timer and rejects immediately when callRpc postMessage throws", async () => {
		const activeTimers = new Set<number>();
		let nextTimerId = 1;
		const clearedTimers: number[] = [];

		const sandboxWindow: Record<string, unknown> = {
			addEventListener() {},
			removeEventListener() {},
			parent: {
				postMessage() {
					throw new Error("Simulated DataCloneError");
				},
			},
		};
		sandboxWindow.window = sandboxWindow;
		sandboxWindow.self = sandboxWindow;

		const ctx = vm.createContext({
			window: sandboxWindow,
			self: sandboxWindow,
			setTimeout: () => {
				const id = nextTimerId++;
				activeTimers.add(id);
				return id;
			},
			clearTimeout: (id: number) => {
				activeTimers.delete(id);
				clearedTimers.push(id);
			},
			Date,
			RegExp,
			Map,
			Set,
			Promise,
			Error,
			Object,
			Array,
			JSON,
			Math,
		});
		vm.runInContext(generateIframeClientShim({ timeoutMs: 30_000 }), ctx);

		const helper = sandboxWindow.TavernHelper as {
			replaceVariables: (v: unknown) => Promise<unknown>;
		};
		await expect(helper.replaceVariables({ hp: 10 })).rejects.toThrow("Simulated DataCloneError");
		expect(clearedTimers.length).toBeGreaterThanOrEqual(1);
		expect(activeTimers.size).toBe(0);
	});

	it("preserves constant and insertionOrder from LorebookEntry in SillyTavern.loadWorldInfo (P1-4)", async () => {
		const messageListeners: Array<(ev: unknown) => void> = [];
		const sandboxWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (ev: unknown) => void) {
				if (type === "message") messageListeners.push(fn);
			},
			removeEventListener() {},
			parent: {
				postMessage(msg: { id: string; method: string }) {
					if (msg.method === "getWorldbook") {
						const mockEntries = [
							{
								uid: 7,
								name: "World Lore",
								keys: ["kingdom"],
								content: "Always active lore",
								enabled: true,
								constant: true,
								insertionOrder: 42,
							},
							{
								uid: 8,
								comment: "Legacy Strategy Entry",
								strategy: { type: "constant", keys: ["legacy"] },
								position: { order: 77 },
								content: "Legacy constant",
								enabled: false,
							},
							{
								uid: 9,
								name: "Zero Order Entry",
								keys: ["zero"],
								content: "Order zero must be preserved",
								enabled: true,
								constant: false,
								insertionOrder: 0,
							},
						];
						queueMicrotask(() => {
							for (const fn of messageListeners) {
								fn({ data: { __piStRpc: true, kind: "response", id: msg.id, result: mockEntries } });
							}
						});
					}
				},
			},
		};
		sandboxWindow.window = sandboxWindow;
		sandboxWindow.self = sandboxWindow;

		const ctx = vm.createContext({
			window: sandboxWindow,
			self: sandboxWindow,
			setTimeout,
			clearTimeout,
			Date,
			RegExp,
			Map,
			Set,
			Promise,
			Error,
			Object,
			Array,
			JSON,
			Math,
		});
		vm.runInContext(generateIframeClientShim({ timeoutMs: 5000 }), ctx);

		const st = sandboxWindow.SillyTavern as {
			loadWorldInfo: (name: string) => Promise<{
				entries: Record<
					string,
					{
						uid: number;
						key: string[];
						comment: string;
						content: string;
						disable: boolean;
						constant: boolean;
						order: number;
					}
				>;
			}>;
		};
		const result = await st.loadWorldInfo("TestBook");
		expect(result.entries["7"]).toEqual({
			uid: 7,
			key: ["kingdom"],
			comment: "World Lore",
			content: "Always active lore",
			disable: false,
			constant: true,
			order: 42,
		});
		expect(result.entries["8"]).toEqual({
			uid: 8,
			key: ["legacy"],
			comment: "Legacy Strategy Entry",
			content: "Legacy constant",
			disable: true,
			constant: true,
			order: 77,
		});
		expect(result.entries["9"]).toEqual({
			uid: 9,
			key: ["zero"],
			comment: "Zero Order Entry",
			content: "Order zero must be preserved",
			disable: false,
			constant: false,
			order: 0,
		});
	});

	it("does not truncate ```html widgets containing inline triple-backticks inside <script> (Round 2 P1-1)", () => {
		const content = [
			"Intro text",
			"```html",
			"<div id='widget'>Ready</div>",
			"<script>",
			'const clean = text.replace(/```/g, "");',
			'document.getElementById("widget").textContent = clean;',
			"</script>",
			"```",
			"Outro text",
		].join("\n");

		const extracted = extractIframeBlocks(content);
		expect(extracted.blocks).toHaveLength(1);
		expect(extracted.blocks[0].source).toBe("fenced_html");
		expect(extracted.blocks[0].html).toContain('const clean = text.replace(/```/g, "");');
		expect(extracted.blocks[0].html).toContain('document.getElementById("widget").textContent = clean;');
		expect(extracted.blocks[0].html).toContain("</script>");
		expect(extracted.textWithPlaceholders).toBe("Intro text\n<!--PI_ST_IFRAME:iframe-block-1-->\nOutro text");
	});

	it("does not desynchronize on inline ```tag``` in prose before a ```html widget (Round 2 P1-1)", () => {
		const midLineProse = [
			"Use ```tag``` inline in prose before the widget.",
			"```html",
			"<style>.box{color:green}</style><div class='box'>OK</div>",
			"```",
		].join("\n");
		const extractedMid = extractIframeBlocks(midLineProse);
		expect(extractedMid.blocks).toHaveLength(1);
		expect(extractedMid.blocks[0].html).toBe("<style>.box{color:green}</style><div class='box'>OK</div>");
		expect(extractedMid.textWithPlaceholders).toBe(
			"Use ```tag``` inline in prose before the widget.\n<!--PI_ST_IFRAME:iframe-block-1-->",
		);

		const lineStartInline = [
			"```tag```",
			"```html",
			"<style>.box{color:blue}</style><div class='box'>OK2</div>",
			"```",
		].join("\n");
		const extractedStart = extractIframeBlocks(lineStartInline);
		expect(extractedStart.blocks).toHaveLength(1);
		expect(extractedStart.blocks[0].html).toBe("<style>.box{color:blue}</style><div class='box'>OK2</div>");
		expect(extractedStart.textWithPlaceholders).toBe("```tag```\n<!--PI_ST_IFRAME:iframe-block-1-->");
	});

	it("supports ~~~html tilde fences and never extracts ```html wrapped inside ````markdown outer fence (Round 2 P1-1)", () => {
		const tildeHtml = [
			"~~~html",
			"<style>.tilde{padding:4px}</style><div class='tilde'>Tilde Widget</div>",
			"~~~",
		].join("\r\n");
		const extractedTilde = extractIframeBlocks(tildeHtml);
		expect(extractedTilde.blocks).toHaveLength(1);
		expect(extractedTilde.blocks[0].source).toBe("fenced_html");
		expect(extractedTilde.blocks[0].html).toBe(
			"<style>.tilde{padding:4px}</style><div class='tilde'>Tilde Widget</div>",
		);

		const nestedMarkdownFence = [
			"````markdown",
			"```html",
			"<!DOCTYPE html><html><body><script>window.parent.document.title='pwn'</script></body></html>",
			"```",
			"````",
		].join("\n");
		const extractedNested = extractIframeBlocks(nestedMarkdownFence);
		expect(extractedNested.blocks).toHaveLength(0);
		expect(extractedNested.textWithPlaceholders).toBe(nestedMarkdownFence);
	});

	it("never extracts raw <html> or styled HTML fragments inside ```markdown or ```txt fences via Step 3/4 (Round 2 P1-1)", () => {
		const markdownExample = [
			"Example HTML document:",
			"```markdown",
			"<!DOCTYPE html><html><head><style>body{color:red}</style></head><body><script>alert(1)</script></body></html>",
			"```",
			"",
			"Example styled fragment:",
			"```txt",
			"<style>.demo{color:red}</style><div class='demo'><script>alert(2)</script></div>",
			"```",
		].join("\r\n");

		const extracted = extractIframeBlocks(markdownExample);
		expect(extracted.blocks).toHaveLength(0);
		expect(extracted.textWithPlaceholders).toBe(markdownExample);

		// Unclosed non-HTML fence at EOF must also never leak raw HTML into Step 3 or Step 4
		const unclosedFence = [
			"```markdown",
			"<html><body><script>alert(3)</script></body></html>",
			"<style>.x{}</style><div class='x'>inert</div>",
		].join("\n");
		const extractedUnclosed = extractIframeBlocks(unclosedFence);
		expect(extractedUnclosed.blocks).toHaveLength(0);
		expect(extractedUnclosed.textWithPlaceholders).toBe(unclosedFence);
	});

	it("sanitizes circular/function results in handleGlobalInvoke and guards throwing getters in sanitizeForPostMessage (Round 2 P1-2)", async () => {
		const postedMessages: Array<Record<string, unknown>> = [];
		const messageListeners: Array<(ev: unknown) => void> = [];
		const sandboxWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (ev: unknown) => void) {
				if (type === "message") messageListeners.push(fn);
			},
			removeEventListener() {},
			parent: {
				postMessage(msg: unknown) {
					const cloned = structuredClone(msg) as Record<string, unknown>;
					postedMessages.push(cloned);
					if (cloned.__piStRpc === true && cloned.kind === "request" && cloned.id) {
						queueMicrotask(() => {
							for (const fn of messageListeners) {
								fn({ data: { __piStRpc: true, kind: "response", id: cloned.id, result: true } });
							}
						});
					}
				},
			},
		};
		sandboxWindow.window = sandboxWindow;
		sandboxWindow.self = sandboxWindow;

		const ctx = vm.createContext({
			window: sandboxWindow,
			self: sandboxWindow,
			setTimeout,
			clearTimeout,
			Date,
			RegExp,
			Map,
			Set,
			Promise,
			Error,
			Object,
			Array,
			Symbol,
			JSON,
			Math,
		});
		vm.runInContext(generateIframeClientShim({ timeoutMs: 5000 }), ctx);

		// 1. Register a global whose method returns a circular object containing a function & Symbol
		const registerGlobal = sandboxWindow.initializeGlobal as (name: string, obj: Record<string, unknown>) => void;
		registerGlobal("TestGlobal", {
			getState() {
				const state: Record<string, unknown> = {
					ok: true,
					count: 42,
					helperFn: () => "uncloneable",
					tag: Symbol("uncloneable"),
				};
				state.self = state;
				return state;
			},
		});

		// Trigger inbound global_invoke message from host
		for (const fn of messageListeners) {
			fn({
				data: {
					__piStRpc: true,
					kind: "global_invoke",
					id: "gcall-test-1",
					name: "TestGlobal",
					method: "getState",
					args: [],
				},
			});
		}

		// Wait for Promise.resolve().then(...) microtask chain to complete
		await new Promise((resolve) => setTimeout(resolve, 10));

		const invokeReply = postedMessages.find((m) => m.kind === "global_invoke_result" && m.id === "gcall-test-1") as
			| { result?: Record<string, unknown>; error?: unknown }
			| undefined;
		expect(invokeReply).toBeDefined();
		expect(invokeReply?.error).toBeUndefined();
		expect(invokeReply?.result).toEqual({ ok: true, count: 42 });

		// 2. Verify sanitizeForPostMessage handles throwing .then getter and throwing array-element getter cleanly
		const throwingThenObj = new Proxy(
			{},
			{
				get(_target, prop) {
					if (prop === "then") {
						throw new Error("boom then");
					}
					return undefined;
				},
			},
		);
		const throwingArray: unknown[] = ["ok"];
		Object.defineProperty(throwingArray, 1, {
			get() {
				throw new Error("boom array element");
			},
			enumerable: true,
		});
		throwingArray.length = 2;

		const helper = sandboxWindow.TavernHelper as {
			replaceVariables: (v: unknown) => Promise<unknown>;
		};
		await expect(helper.replaceVariables({ badThen: throwingThenObj, badArr: throwingArray })).resolves.toBe(true);

		const rpcMsg = postedMessages.find((m) => m.kind === "request" && m.method === "replaceVariables") as {
			args: Array<{ badThen?: unknown; badArr?: unknown[] }>;
		};
		expect(rpcMsg).toBeDefined();
		expect(rpcMsg.args[0].badThen).toBeUndefined();
		expect(rpcMsg.args[0].badArr).toEqual(["ok", undefined]);
	});

	it("bounds cyclic objects, depth-20 DAGs, and deep nesting in stripDollarMetaKeys and formatVariableMacroValue (P1-1)", async () => {
		const variables = {
			global: {},
			preset: {},
			character: {},
			chat: {} as Record<string, unknown>,
			message: {},
		};

		// Repro 1: Cyclic object set via EJS setvar and expanded via variable macros
		const ejsRes = await evaluateEjs('<% const a = { ok: 1, $meta: "hidden" }; a.self = a; setvar("x", a); %>', {
			variables,
		});
		expect(ejsRes.mutatedScopes).toContain("chat");

		const startCycle = performance.now();
		const expandedGet = expandVariableMacros("{{get_chat_variable::x}}", variables);
		const expandedYaml = expandVariableMacros("{{format_chat_variable::x}}", variables);
		const expandedQuoted = expandVariableMacros("{{format_chat_variable_quoted::x}}", variables);
		const cycleMs = performance.now() - startCycle;

		expect(cycleMs).toBeLessThan(200);
		expect(expandedGet.text).toContain("[Circular]");
		expect(expandedGet.text).not.toContain("$meta");
		expect(expandedYaml.text).toContain("[Circular]");
		expect(expandedQuoted.text).toContain("[Circular]");

		// Repro 2: Depth-20 shared-reference DAG (2^20 leaves = 18.8 MB unbounded)
		let dag: Record<string, unknown> = { v: "abcdefghij" };
		for (let i = 0; i < 20; i++) {
			dag = { a: dag, b: dag };
		}
		const startDag = performance.now();
		const dagJson = formatVariableMacroValue(dag, "get");
		const dagYaml = formatVariableMacroValue(dag, "format");
		const dagMs = performance.now() - startDag;

		expect(dagMs).toBeLessThan(200);
		expect(dagJson.length).toBeLessThanOrEqual(MAX_VARIABLE_FORMAT_OUTPUT_CHARS + 32);
		expect(dagYaml.length).toBeLessThanOrEqual(MAX_VARIABLE_FORMAT_OUTPUT_CHARS + 32);
		expect(dagJson).toContain("[Truncated]");

		// Deeply nested plain object (depth 5000) degrades gracefully without RangeError
		let deep: Record<string, unknown> = { leaf: "ok" };
		for (let i = 0; i < 5000; i++) {
			deep = { next: deep };
		}
		const cleanedDeep = stripDollarMetaKeys(deep);
		const formattedDeep = formatVariableMacroValue(cleanedDeep, "get");
		expect(formattedDeep).toContain("[MaxDepth]");
	});

	it("scans unclosed HTML tags in O(N) linear time without quadratic CPU DoS (P1-3)", () => {
		const openUnclosed = "<div ".repeat(40_000);
		const start1 = performance.now();
		const res1 = extractIframeBlocks(openUnclosed);
		const elapsed1 = performance.now() - start1;
		expect(res1.blocks).toHaveLength(0);
		expect(res1.textWithPlaceholders).toBe(openUnclosed);
		expect(elapsed1).toBeLessThan(200);

		const unclosedDivs = "<div>".repeat(20_000);
		const start2 = performance.now();
		const res2 = extractIframeBlocks(unclosedDivs);
		const elapsed2 = performance.now() - start2;
		expect(res2.blocks).toHaveLength(0);
		expect(res2.textWithPlaceholders).toBe(unclosedDivs);
		expect(elapsed2).toBeLessThan(200);

		// Mixed: 5,000 unclosed <div> followed by a valid styled <div class="kuro-bar">ok</div>
		const mixed = `${"<div>".repeat(5_000)}<div class="kuro-bar">ok</div>`;
		const start3 = performance.now();
		const res3 = extractIframeBlocks(mixed);
		const elapsed3 = performance.now() - start3;
		expect(res3.blocks).toHaveLength(1);
		expect(res3.blocks[0].html).toBe('<div class="kuro-bar">ok</div>');
		expect(elapsed3).toBeLessThan(200);
	});

	it("hardens iframe shim YAML.stringify / lodash helpers and slash arg parsing against cycles, DAGs, and O(N^2) scans (siblings)", async () => {
		const sandboxWindow: Record<string, unknown> = {
			addEventListener() {},
			removeEventListener() {},
			parent: { postMessage() {} },
		};
		sandboxWindow.window = sandboxWindow;
		sandboxWindow.self = sandboxWindow;

		const ctx = vm.createContext({
			window: sandboxWindow,
			self: sandboxWindow,
			setTimeout,
			clearTimeout,
			Date,
			RegExp,
			Map,
			Set,
			WeakMap,
			Promise,
			Error,
			Object,
			Array,
			Symbol,
			JSON,
			Math,
		});
		vm.runInContext(generateIframeClientShim({ timeoutMs: 5000 }), ctx);

		const yaml = sandboxWindow.YAML as { stringify: (v: unknown) => string };
		const lodash = sandboxWindow._ as {
			cloneDeep: (v: unknown) => unknown;
			merge: (t: unknown, s: unknown) => unknown;
			isEqual: (a: unknown, b: unknown) => boolean;
			defaultsDeep: (t: unknown, s: unknown) => unknown;
		};

		const cyc: Record<string, unknown> = { k: 1 };
		cyc.self = cyc;
		let dag: Record<string, unknown> = { v: "abcdefghij" };
		for (let i = 0; i < 20; i++) dag = { a: dag, b: dag };

		const t0 = performance.now();
		expect(yaml.stringify(cyc)).toContain("[Circular]");
		expect(yaml.stringify(dag)).toContain("[Truncated]");
		expect((lodash.cloneDeep(cyc) as Record<string, unknown>).self).toBe("[Circular]");
		expect(() => lodash.merge({}, cyc)).not.toThrow();
		expect(() => lodash.defaultsDeep({}, cyc)).not.toThrow();
		expect(lodash.isEqual(cyc, cyc)).toBe(true);
		expect(performance.now() - t0).toBeLessThan(200);

		// Sibling: parseSlashCommandArgs linear time on 10,000 named args
		const host = new InMemoryTavernHost();
		const th = new TavernHelper(host);
		const manyArgs = `/echo ${"severity=info ".repeat(10_000)}done`;
		const t1 = performance.now();
		const out = await th.triggerSlash(manyArgs);
		expect(out).toBe("done");
		expect(performance.now() - t1).toBeLessThan(200);
	});

	it("scans repeated and nested plain HTML tags in O(N) linear time without quadratic re-slicing (R18 P1-1)", () => {
		const siblingDivs = "<div></div>".repeat(8_000);
		const t0 = performance.now();
		const resSiblings = extractIframeBlocks(siblingDivs);
		const elapsedSiblings = performance.now() - t0;
		expect(resSiblings.blocks).toHaveLength(0);
		expect(resSiblings.textWithPlaceholders).toBe(siblingDivs);
		expect(elapsedSiblings).toBeLessThan(200);

		const nestedDivs = `${"<div>".repeat(10_000)}${"</div>".repeat(10_000)}`;
		const t1 = performance.now();
		const resNested = extractIframeBlocks(nestedDivs);
		const elapsedNested = performance.now() - t1;
		expect(resNested.blocks).toHaveLength(0);
		expect(resNested.textWithPlaceholders).toBe(nestedDivs);
		expect(elapsedNested).toBeLessThan(200);
	});

	it("preserves raw-text <script>/<style>, unclosed inner tags, quoted attributes, and HTML comments in extractIframeBlocks (R18 P1-2)", () => {
		const scriptWithOpenTag = '<script>if (s.startsWith("<div ")) { console.log(1); }</script>';
		const r1 = extractIframeBlocks(scriptWithOpenTag);
		expect(r1.blocks).toHaveLength(1);
		expect(r1.blocks[0].html).toBe(scriptWithOpenTag);

		const styleWithOpenTag = "<style>/* <div */ .a { color: red; }</style>";
		const r2 = extractIframeBlocks(styleWithOpenTag);
		expect(r2.blocks).toHaveLength(1);
		expect(r2.blocks[0].html).toBe(styleWithOpenTag);

		const sectionWithUnclosedDiv = '<section class="panel">a <div tag</section>';
		const r3 = extractIframeBlocks(sectionWithUnclosedDiv);
		expect(r3.blocks).toHaveLength(1);
		expect(r3.blocks[0].html).toBe(sectionWithUnclosedDiv);

		const quotedSelfClose = '<div class="card" title="a /> b">hello</div>';
		const r4 = extractIframeBlocks(quotedSelfClose);
		expect(r4.blocks).toHaveLength(1);
		expect(r4.blocks[0].html).toBe(quotedSelfClose);

		const scriptClosingDiv = '<div class="card"><script>const x = "</div>";</script><p>keep</p></div>';
		const r5 = extractIframeBlocks(scriptClosingDiv);
		expect(r5.blocks).toHaveLength(1);
		expect(r5.blocks[0].html).toBe(scriptClosingDiv);

		const commentClosingDiv = '<div class="card"><!-- </div> --><p>keep</p></div>';
		const r6 = extractIframeBlocks(commentClosingDiv);
		expect(r6.blocks).toHaveLength(1);
		expect(r6.blocks[0].html).toBe(commentClosingDiv);

		// Sibling: non-container tag with quoted closing tag in attribute
		const spanQuotedClose = '<div class="card"><span title="</div>">hi</span><p>keep</p></div>';
		const r7 = extractIframeBlocks(spanQuotedClose);
		expect(r7.blocks).toHaveLength(1);
		expect(r7.blocks[0].html).toBe(spanQuotedClose);

		// Top-level HTML comment should not be extracted
		const commentedWidget = '<!-- <div class="card">commented</div> -->';
		const r8 = extractIframeBlocks(commentedWidget);
		expect(r8.blocks).toHaveLength(0);
		expect(r8.textWithPlaceholders).toBe(commentedWidget);
	});

	it("bounds sparse arrays, non-plain object DAGs, and throwing getters/proxies in variable-macros (R18 P1-3, P1-4, P1-5)", () => {
		// P1-3: Sparse array with 2,000,000 holes
		const sparse: unknown[] = [];
		sparse[2_000_000] = 1;
		const t0 = performance.now();
		const sparseJson = formatVariableMacroValue(sparse, "get");
		const sparseYaml = formatVariableMacroValue(sparse, "format");
		expect(performance.now() - t0).toBeLessThan(200);
		expect(sparseJson).toContain("[Truncated]");
		expect(sparseJson.length).toBeLessThanOrEqual(MAX_VARIABLE_FORMAT_OUTPUT_CHARS + 32);
		expect(sparseYaml).toContain("[Truncated]");

		// P1-4: Non-plain class instance DAG (depth 20) + built-ins (Date, RegExp, Map, Set)
		class Box {
			a: unknown;
			b: unknown;
			$meta = "hidden";
			constructor(a: unknown, b: unknown) {
				this.a = a;
				this.b = b;
			}
			toJSON(): unknown {
				throw new Error("should not call untrusted toJSON");
			}
		}
		let boxDag: unknown = new Box("leaf", "leaf");
		for (let i = 0; i < 20; i++) {
			boxDag = new Box(boxDag, boxDag);
		}
		const t1 = performance.now();
		const boxJson = formatVariableMacroValue(boxDag, "get");
		const boxYaml = formatVariableMacroValue(boxDag, "format");
		expect(performance.now() - t1).toBeLessThan(200);
		expect(boxJson).toContain("[Truncated]");
		expect(boxJson).not.toContain("$meta");
		expect(boxYaml).toContain("[Truncated]");

		const builtins = {
			d: new Date("2026-01-01T00:00:00.000Z"),
			r: /abc/gi,
			m: new Map<string, unknown>([
				["ok", 1],
				["$secret", 2],
			]),
			s: new Set([1, 2]),
		};
		const cleanedBuiltins = stripDollarMetaKeys(builtins) as Record<string, unknown>;
		expect(cleanedBuiltins).toEqual({
			d: "2026-01-01T00:00:00.000Z",
			r: "/abc/gi",
			m: { ok: 1 },
			s: [1, 2],
		});

		// P1-5: Throwing getter / Proxy / toString must not throw uncaught exceptions
		const throwingGetter = {
			get x() {
				throw new Error("boom");
			},
		};
		expect(formatVariableMacroValue(throwingGetter, "get")).toBe("[Unserializable]");
		expect(formatVariableMacroValue(throwingGetter, "format")).toBe("[Unserializable]");

		const throwingProxy = new Proxy(
			{},
			{
				ownKeys() {
					throw new Error("proxy boom");
				},
			},
		);
		expect(formatVariableMacroValue(throwingProxy, "get")).toBe("[Unserializable]");

		const throwingFnProxy = new Proxy(() => {}, {
			get(_target, prop) {
				if (prop === Symbol.toPrimitive || prop === "toString" || prop === "valueOf") {
					throw new Error("toString boom");
				}
				return undefined;
			},
		});
		expect(formatVariableMacroValue(throwingFnProxy, "get")).toBe("[Unserializable]");
	});

	it("bounds sparse arrays and depth-20 DAGs in iframe shim YAML.stringify and lodash cloneDeep/merge/defaultsDeep/isEqual (R18 P1-3, P1-6)", () => {
		const sandboxWindow: Record<string, unknown> = {
			addEventListener() {},
			removeEventListener() {},
			parent: { postMessage() {} },
		};
		sandboxWindow.window = sandboxWindow;
		sandboxWindow.self = sandboxWindow;

		const ctx = vm.createContext({
			window: sandboxWindow,
			self: sandboxWindow,
			setTimeout,
			clearTimeout,
			Date,
			RegExp,
			Map,
			Set,
			WeakMap,
			Promise,
			Error,
			Object,
			Array,
			Symbol,
			JSON,
			Math,
		});
		vm.runInContext(generateIframeClientShim({ timeoutMs: 5000 }), ctx);

		const yaml = sandboxWindow.YAML as { stringify: (v: unknown) => string };
		const lodash = sandboxWindow._ as {
			cloneDeep: (v: unknown) => unknown;
			merge: (t: unknown, s: unknown) => unknown;
			defaultsDeep: (t: unknown, s: unknown) => unknown;
			isEqual: (a: unknown, b: unknown) => boolean;
		};

		// P1-3: Sparse array in YAML.stringify must respect node/char cap (not 14 MB)
		const sparse: unknown[] = [];
		sparse[2_000_000] = 1;
		const t0 = performance.now();
		const yamlSparse = yaml.stringify(sparse);
		expect(performance.now() - t0).toBeLessThan(200);
		expect(yamlSparse).toContain("[Truncated]");
		expect(yamlSparse.length).toBeLessThan(300_000);

		// P1-6: Depth-22 binary DAG in cloneDeep, merge, defaultsDeep, isEqual
		let dag: Record<string, unknown> = { leaf: 1 };
		for (let i = 0; i < 22; i++) {
			dag = { a: dag, b: dag };
		}
		const t1 = performance.now();
		const cloned = lodash.cloneDeep(dag);
		const merged = lodash.merge({}, dag);
		const defaulted = lodash.defaultsDeep({}, dag);
		const clonedSparse = lodash.cloneDeep(sparse) as unknown[];
		expect(performance.now() - t1).toBeLessThan(300);
		expect(JSON.stringify(cloned)).toContain("[Truncated]");
		expect(JSON.stringify(merged)).toContain("[Truncated]");
		expect(JSON.stringify(defaulted)).toContain("[Truncated]");
		expect(clonedSparse[clonedSparse.length - 1]).toBe("[Truncated]");
		expect(clonedSparse.length).toBeLessThanOrEqual(10_005);

		// Sibling: lodash.isEqual on two structurally identical sparse arrays terminates fast
		const sparse2: unknown[] = [];
		sparse2[2_000_000] = 1;
		const t2 = performance.now();
		expect(lodash.isEqual(sparse, sparse2)).toBe(false);
		expect(performance.now() - t2).toBeLessThan(200);
	});

	it("extracts complete HTML documents inside ``` text / ```text / ```txt fences while keeping partial txt fragments and markdown fences inert", () => {
		const textFencedHtml = [
			"``` text",
			"<!DOCTYPE html>",
			'<html lang="zh-CN">',
			"<head><style>body{margin:0}</style></head>",
			"<body><div id='cover'>Cover</div><script>console.log('ok')</script></body>",
			"</html>",
			"```",
		].join("\n");
		const extracted = extractIframeBlocks(textFencedHtml);
		expect(extracted.blocks).toHaveLength(1);
		expect(extracted.blocks[0].source).toBe("fenced_html");
		expect(extracted.blocks[0].html).toContain("<!DOCTYPE html>");
		expect(extracted.blocks[0].html).toContain("</html>");

		const plainTextFence = ["```text", "<html><body><p>Hello</p></body></html>", "```"].join("\n");
		const extractedPlain = extractIframeBlocks(plainTextFence);
		expect(extractedPlain.blocks).toHaveLength(1);
		expect(extractedPlain.blocks[0].source).toBe("fenced_html");

		// Partial HTML fragment inside ```text / ```txt (not a complete <html>...</html> document) stays inert
		const partialTextFence = ["```text", "<style>.x{color:red}</style><div class='x'>fragment</div>", "```"].join("\n");
		expect(extractIframeBlocks(partialTextFence).blocks).toHaveLength(0);

		// ```markdown with <!DOCTYPE html> stays inert
		const mdFence = ["```markdown", "<!DOCTYPE html><html><body><p>doc</p></body></html>", "```"].join("\n");
		expect(extractIframeBlocks(mdFence).blocks).toHaveLength(0);
	});

	it("clones large character cards with >250 lorebook entries (>10k object graph nodes) in TavernHelper without hitting EJS sandbox cap", () => {
		const entries = Array.from({ length: 260 }, (_, idx) => ({
			uid: `entry-${idx}`,
			keys: [`key_${idx}_a`, `key_${idx}_b`, `key_${idx}_c`],
			secondaryKeys: [`sec_${idx}_1`, `sec_${idx}_2`],
			comment: `Lorebook Entry ${idx}`,
			content: `Detailed lorebook entry content #${idx}`,
			constant: idx % 10 === 0,
			selective: true,
			insertionOrder: 100 + idx,
			enabled: true,
			position: "before_char" as const,
			caseSensitive: false,
			useRegex: false,
			depth: 4,
			probability: 100,
			extensions: {
				position: 0,
				exclude_recursion: false,
				display_index: idx,
				probability: 100,
				useProbability: true,
				depth: 4,
				selectiveLogic: 0,
				group: "",
				group_override: false,
				group_weight: 100,
				prevent_recursion: false,
				delay_until_recursion: false,
				scan_depth: null,
				match_whole_words: null,
				use_group_scoring: false,
				case_sensitive: null,
				automation_id: "",
				role: 0,
				vectorized: false,
				sticky: 0,
				cooldown: 0,
				delay: 0,
				extraMeta: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, j: 10 },
			},
		}));
		const host = new InMemoryTavernHost({
			character: {
				id: "large-card",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Large Lorebook Card",
				description: "Card with 260 lorebook entries",
				personality: "",
				scenario: "",
				firstMes: "Hello",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "1.0",
				characterBook: {
					id: "large-card-book",
					name: "Large Card Book",
					enabled: true,
					entries,
				},
				extensions: { world: "large-card-book" },
			},
			lorebooks: [
				{
					id: "large-card-book",
					name: "Large Card Book",
					enabled: true,
					scope: "character",
					boundCharacterId: "large-card",
					entries,
				},
			],
		});
		const helper = new TavernHelper(host);
		const charCopy = helper.getCharacter();
		expect(charCopy?.name).toBe("Large Lorebook Card");
		expect(charCopy?.characterBook?.entries).toHaveLength(260);
		const wbEntries = helper.getWorldbook("Large Card Book");
		expect(wbEntries).toHaveLength(260);
	});

	it("exposes window.iframe_events and supports 2-arg $(html, props) and $(selector, context) in jQueryLite shim", () => {
		const attrs = new Map<string, string>();
		const classes = new Set<string>();
		const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
		const fakeEl = {
			nodeType: 1,
			innerHTML: "",
			textContent: "",
			style: {} as Record<string, string>,
			dataset: {} as Record<string, string>,
			classList: {
				add: (...cls: string[]) => {
					for (const c of cls) classes.add(c);
				},
				remove: (...cls: string[]) => {
					for (const c of cls) classes.delete(c);
				},
				contains: (c: string) => classes.has(c),
			},
			setAttribute: (k: string, v: string) => attrs.set(k, v),
			getAttribute: (k: string) => attrs.get(k) ?? null,
			addEventListener: (ev: string, fn: (...args: unknown[]) => void) => {
				const list = listeners.get(ev) ?? [];
				list.push(fn);
				listeners.set(ev, list);
			},
			removeEventListener: () => {},
			querySelectorAll: (sel: string) => (sel === ".child" ? [{ nodeType: 1, id: "found-child" }] : []),
		};
		const fakeDocument = {
			nodeType: 9,
			readyState: "complete",
			createElement: (tag: string) => {
				if (tag === "template") {
					return {
						set innerHTML(_v: string) {},
						content: { childNodes: [fakeEl] },
					};
				}
				return fakeEl;
			},
			querySelectorAll: () => [],
		};
		const sandboxWindow: Record<string, unknown> = {
			addEventListener() {},
			removeEventListener() {},
			parent: { postMessage() {} },
			document: fakeDocument,
		};
		sandboxWindow.window = sandboxWindow;
		sandboxWindow.self = sandboxWindow;
		sandboxWindow.globalThis = sandboxWindow;

		const ctx = vm.createContext({
			window: sandboxWindow,
			self: sandboxWindow,
			globalThis: sandboxWindow,
			document: fakeDocument,
			setTimeout,
			clearTimeout,
			Promise,
			Set,
			Map,
			Object,
			Array,
			Symbol,
			JSON,
			Math,
		});
		vm.runInContext(generateIframeClientShim({ timeoutMs: 5000 }), ctx);

		const iframeEvents = sandboxWindow.iframe_events as Record<string, string>;
		expect(iframeEvents).toBeDefined();
		expect(iframeEvents.MESSAGE_IFRAME_RENDER_STARTED).toBe("message_iframe_render_started");
		expect(iframeEvents.MESSAGE_IFRAME_RENDER_ENDED).toBe("message_iframe_render_ended");
		expect(iframeEvents.GENERATION_ENDED).toBe("js_generation_ended");

		const jq = sandboxWindow.$ as (
			input: unknown,
			second?: unknown,
		) => { length: number; [index: number]: Record<string, unknown> };
		let clicked = false;
		const btn = jq("<button>", {
			id: "mobile-trigger-btn",
			html: "📱",
			title: "Open Phone",
			class: "floating-btn primary",
			css: { display: "flex" },
			click: () => {
				clicked = true;
			},
		});
		expect(btn.length).toBe(1);
		expect(attrs.get("id")).toBe("mobile-trigger-btn");
		expect(attrs.get("title")).toBe("Open Phone");
		expect(fakeEl.innerHTML).toBe("📱");
		expect(classes.has("floating-btn")).toBe(true);
		expect(classes.has("primary")).toBe(true);
		expect(fakeEl.style.display).toBe("flex");
		const clickFns = listeners.get("click") ?? [];
		expect(clickFns).toHaveLength(1);
		clickFns[0]();
		expect(clicked).toBe(true);

		// 2-arg $(selector, context) queries within context element
		const scoped = jq(".child", fakeEl);
		expect(scoped.length).toBe(1);
		expect(scoped[0].id).toBe("found-child");
	});

	it("clones >10k-node 260-entry character cards in EJS SillyTavern.getContext/getchar and PromptPipeline while keeping _.cloneDeep sandbox-bounded", async () => {
		const entries = Array.from({ length: 260 }, (_, i) => ({
			uid: String(i),
			keys: [`key_${i}`, `alias_${i}`, `tag_${i}`],
			secondaryKeys: [`sec_${i}`],
			content: `Lore entry content #${i}`,
			comment: `Entry ${i}`,
			enabled: true,
			constant: i % 5 === 0,
			selective: false,
			selectiveLogic: "AND_ANY" as const,
			insertionOrder: 100 + i,
			position: "before_char" as const,
			extensions: {
				meta: {
					a: { b: { c: i } },
					tags: Array.from({ length: 35 }, (__, j) => ({ k: j, v: `v_${i}_${j}` })),
				},
			},
		}));
		const largeChar = {
			id: "kivotos-260",
			spec: "chara_card_v2" as const,
			specVersion: "2.0",
			name: "Kivotos 260",
			description: "Large card with 260 lorebook entries (>10k object graph nodes)",
			personality: "",
			scenario: "",
			firstMes: "Hello",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.6",
			extensions: {},
			characterBook: {
				id: "kivotos-book",
				name: "Kivotos Book",
				entries,
			},
		};

		const res = await evaluateEjs(
			"<%= SillyTavern.getContext().characters[0].name %>|<%= getchar().name %>|<%= getchar('name') %>",
			{
				character: largeChar,
				variables: {
					global: {},
					preset: {},
					character: {},
					chat: {},
					message: {},
				},
			},
		);
		expect(res.output).toBe("Kivotos 260|Kivotos 260|Kivotos 260");

		// Untrusted guest _.cloneDeep must STILL enforce the 10,000-node sandbox limit
		await expect(
			evaluateEjs("<% _.cloneDeep(getchar()); %>", {
				character: largeChar,
				variables: { global: {}, preset: {}, character: {}, chat: {}, message: {} },
			}),
		).rejects.toThrow(/10000/);

		// PromptTemplatePlugin.renderPreparedMessage must also handle >10k-node host messageVariables cleanly
		const largeMsgVars: Record<string, unknown> = {
			label: "ok",
			items: Array.from({ length: 260 }, (_, i) => ({
				id: i,
				rows: Array.from({ length: 40 }, (__, j) => ({ x: j })),
			})),
		};
		const pipeline = new PromptTemplatePlugin();
		const prepared = pipeline.prepareRenderContext({
			character: largeChar,
			variables: { global: {}, preset: {}, character: {}, chat: {}, message: {} },
			trustMessageTemplates: true,
		});
		const rendered = await pipeline.renderPreparedMessage(
			prepared,
			"<%= getvar('label', { scope: 'message' }) %>|<%= getchar().name %>",
			{ messageVariables: largeMsgVars },
		);
		expect(rendered.content).toBe("ok|Kivotos 260");
	});

	it("extracts Kivotos-style text/txt/plaintext/html/unlabeled fenced <!DOCTYPE html> across CRLF, BOM, indentation, tilde, multi-backtick, inline open/close, HTML comments, and <script> backticks without misclassifying non-HTML fences", () => {
		const kivotosDoc = [
			"<!DOCTYPE html>",
			'<html lang="zh-CN">',
			"<head>",
			'  <meta charset="UTF-8">',
			'  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
			"  <title>碧蓝档案大世界</title>",
			"  <style>body{margin:0;background:#0b1220;color:#e6f0ff}</style>",
			"</head>",
			"<body><h1>碧蓝档案大世界</h1></body>",
			"</html>",
		].join("\n");

		// 1. Standard ```text, ```txt, ```plaintext, ```plain, ```html5, ```text/html
		for (const lang of ["text", "txt", "plaintext", "plain", "html", "htm", "html5", "text/html", ""]) {
			const res = extractIframeBlocks(`\`\`\`${lang}\n${kivotosDoc}\n\`\`\``);
			expect(res.blocks, `lang="${lang}"`).toHaveLength(1);
			expect(res.blocks[0].source).toBe("fenced_html");
			expect(res.blocks[0].html).toContain("<title>碧蓝档案大世界</title>");
			expect(res.textWithPlaceholders).not.toContain("<!DOCTYPE html>");
		}

		// 2. Inline closing fence on same line as </html> (e.g. </html>```)
		const inlineClose = `\`\`\`text\n${kivotosDoc}\`\`\``;
		const resInlineClose = extractIframeBlocks(inlineClose);
		expect(resInlineClose.blocks).toHaveLength(1);
		expect(resInlineClose.blocks[0].html).toContain("</html>");
		expect(resInlineClose.blocks[0].html).not.toContain("```");
		expect(resInlineClose.textWithPlaceholders).not.toContain("<!DOCTYPE html>");

		// 3. Inline opening fence (```<!DOCTYPE html> and ```text <!DOCTYPE html>)
		const inlineOpenBare = `\`\`\`<!DOCTYPE html>\n<html lang="zh-CN"><body><h1>碧蓝档案大世界</h1></body></html>\n\`\`\``;
		expect(extractIframeBlocks(inlineOpenBare).blocks).toHaveLength(1);
		const inlineOpenText = `\`\`\`text <!DOCTYPE html>\n<html lang="zh-CN"><body><h1>碧蓝档案大世界</h1></body></html>\n\`\`\``;
		expect(extractIframeBlocks(inlineOpenText).blocks).toHaveLength(1);

		// 4. UTF-8 BOM + CRLF + 4-space indentation + tilde + 4-backtick fences
		const bomCrlfIndented = `\uFEFF    \`\`\`text\r\n${kivotosDoc.replace(/\n/g, "\r\n")}\r\n    \`\`\``;
		expect(extractIframeBlocks(bomCrlfIndented).blocks).toHaveLength(1);
		const tildeText = `~~~text\n${kivotosDoc}\n~~~`;
		expect(extractIframeBlocks(tildeText).blocks).toHaveLength(1);
		const fourBacktickText = `\`\`\`\`text\n${kivotosDoc}\n\`\`\`\``;
		expect(extractIframeBlocks(fourBacktickText).blocks).toHaveLength(1);

		// 5. Leading HTML comment(s) + BOM before <!DOCTYPE html> inside ```text (regex_scripts[7] pattern)
		const withComment = `\`\`\`text\n<!-- 碧蓝档案正文美化-外链版\n  version: 1.6\n  author: Kivotos\n-->\n<!-- second header comment -->\n${kivotosDoc}\n\`\`\``;
		const resComment = extractIframeBlocks(withComment);
		expect(resComment.blocks).toHaveLength(1);
		expect(resComment.blocks[0].html).toContain("<title>碧蓝档案大世界</title>");
		expect(resComment.textWithPlaceholders).not.toContain("<!DOCTYPE html>");

		// 5b. Space after opening backticks (``` text and ``` html — regex_scripts[0] & regex_scripts[1] pattern)
		for (const spacedInfo of [" text", "  text", "\ttext", " html", "  html"]) {
			const spacedRes = extractIframeBlocks(`\`\`\`${spacedInfo}\n${kivotosDoc}\n\`\`\``);
			expect(spacedRes.blocks, `spaced info="${spacedInfo}"`).toHaveLength(1);
			expect(spacedRes.blocks[0].source).toBe("fenced_html");
			expect(spacedRes.blocks[0].html).toContain("<title>碧蓝档案大世界</title>");
			expect(spacedRes.textWithPlaceholders).not.toContain("<!DOCTYPE html>");
		}

		// 5c. Inline leading HTML comment on bare opening fence line + wrapIframeHtml BOM/comment prologue
		const inlineCommentBare = `\`\`\` <!-- 碧蓝档案正文美化 -->\n${kivotosDoc}\n\`\`\``;
		expect(extractIframeBlocks(inlineCommentBare).blocks).toHaveLength(1);
		const wrappedWithBomComment = wrapIframeHtml(`\uFEFF<!-- 碧蓝档案正文美化-外链版\n  v1.6\n-->\n${kivotosDoc}`);
		expect(wrappedWithBomComment.match(/<!DOCTYPE html>/gi)).toHaveLength(1);
		expect(wrappedWithBomComment).toContain("window.TavernHelper");

		// 6. Inner ``` line inside <script> must NOT prematurely truncate the HTML document
		const withScriptBackticks = [
			"```text",
			"<!DOCTYPE html>",
			'<html lang="zh-CN">',
			"<head><title>碧蓝档案大世界</title></head>",
			"<body>",
			"<div id='app'>Ready</div>",
			"<script>",
			"const mdExample = `",
			"```json",
			'{"ok": true}',
			"```",
			"`;",
			"document.getElementById('app').dataset.md = mdExample;",
			"</script>",
			"</body>",
			"</html>",
			"```",
		].join("\n");
		const resScriptBt = extractIframeBlocks(withScriptBackticks);
		expect(resScriptBt.blocks).toHaveLength(1);
		expect(resScriptBt.blocks[0].html).toContain("</html>");
		expect(resScriptBt.blocks[0].html).toContain("const mdExample");
		expect(resScriptBt.textWithPlaceholders).not.toContain("<!DOCTYPE html>");

		// 7. HTML5 <!DOCTYPE html> inside ```text omitting </html> (closes with </body>)
		const html5NoCloseHtml = [
			"```text",
			"<!DOCTYPE html>",
			'<html lang="zh-CN"><head><title>碧蓝档案大世界</title></head><body><main>OK</main></body>',
			"```",
		].join("\n");
		expect(extractIframeBlocks(html5NoCloseHtml).blocks).toHaveLength(1);

		// 8. Unclosed ```text fence at EOF containing complete <!DOCTYPE html>...</html>
		const unclosedTextHtml = `\`\`\`text\n${kivotosDoc}\nTrailing prose`;
		const resUnclosedText = extractIframeBlocks(unclosedTextHtml);
		expect(resUnclosedText.blocks).toHaveLength(1);
		expect(resUnclosedText.blocks[0].html).toContain("</html>");
		expect(resUnclosedText.textWithPlaceholders).toContain("Trailing prose");

		// 9. Negative counterexamples: ordinary non-HTML code blocks MUST remain inert
		for (const nonHtmlLang of ["js", "ts", "json", "python", "bash", "markdown"]) {
			const inert = `\`\`\`${nonHtmlLang}\n${kivotosDoc}\n\`\`\``;
			const res = extractIframeBlocks(inert);
			expect(res.blocks, `non-HTML lang="${nonHtmlLang}" must stay inert`).toHaveLength(0);
			expect(res.textWithPlaceholders).toBe(inert);
		}
		// Plain-text ```text fence without HTML document must stay inert
		const plainProse = "```text\nJust ordinary text notes\nNo HTML here\n```";
		expect(extractIframeBlocks(plainProse).blocks).toHaveLength(0);
		// Nested ```text inside ````markdown must stay inert
		const nestedMd = `\`\`\`\`markdown\n\`\`\`text\n${kivotosDoc}\n\`\`\`\n\`\`\`\``;
		expect(extractIframeBlocks(nestedMd).blocks).toHaveLength(0);
	});
});
