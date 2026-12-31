import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
	extractIframeBlocks,
	generateIframeClientShim,
	IFRAME_RPC_ALLOWED_METHODS,
	IframeRpcHost,
	InMemoryTavernHost,
	type PostMessageTarget,
	TavernHelper,
	wrapIframeHtml,
} from "../src/index.ts";

describe("Sandboxed Iframe RPC Bridge & HTML Block Extractor", () => {
	it("executes a full round-trip between generated client shim and IframeRpcHost including event push", async () => {
		const host = new InMemoryTavernHost({ userName: "Alice" });
		const helper = new TavernHelper(host);
		helper.insertOrAssignVariables({ hp: 88, location: "Tavern" });

		const rpcHost = new IframeRpcHost(helper);

		// Simulate an isolated iframe window inside node:vm
		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-1", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(msg, iframeTarget, { targetId: "iframe-1" });
				},
			},
		};

		const iframeCtx = vm.createContext({
			window: fakeWindow,
			Map,
			Array,
			Promise,
			Error,
			Date,
			setTimeout,
			clearTimeout,
		});

		// Install the generated zero-dependency client shim inside the simulated iframe
		vm.runInContext(generateIframeClientShim(), iframeCtx);

		// Verify window.TavernHelper and global aliases work via postMessage Promises
		const vars = await vm.runInContext("window.getVariables()", iframeCtx);
		expect(vars).toEqual({ hp: 88, location: "Tavern" });

		const macroResult = await vm.runInContext('window.TavernHelper.substitudeMacros("Hello {{user}}")', iframeCtx);
		expect(macroResult).toBe("Hello Alice");

		const slashResult = await vm.runInContext('window.triggerSlash("/setvar key=hp 99 | /getvar hp")', iframeCtx);
		expect(slashResult).toBe("99");
		expect(helper.getVariables().hp).toBe("99");

		// Test host -> iframe event push via eventOn
		const eventPromise = vm.runInContext(
			`new Promise((resolve) => {
				window.eventOn("status_changed", (payload) => resolve(payload));
			})`,
			iframeCtx,
		);
		// Wait a tick for __subscribeEvent RPC to settle
		await new Promise((r) => setTimeout(r, 10));
		await helper.eventEmit("status_changed", { hp: 99, status: "buffed" });
		await expect(eventPromise).resolves.toEqual({ hp: 99, status: "buffed" });

		rpcHost.dispose();
		helper.dispose();
	});

	it("rejects non-allowlisted RPC methods and disallowed origins for security", async () => {
		const host = new InMemoryTavernHost();
		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper, {
			allowedOrigins: ["null"],
		});

		const posted: unknown[] = [];
		const target: PostMessageTarget = {
			postMessage(msg) {
				posted.push(msg);
			},
		};

		// Attempt to call `dispose` (not in allowlist)
		const deniedMethod = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-1", method: "dispose", args: [] },
			target,
			{ origin: "null" },
		);
		expect(deniedMethod?.error?.code).toBe("METHOD_NOT_ALLOWED");

		// Attempt prototype escape method
		const deniedProto = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-2", method: "constructor", args: [] },
			target,
			{ origin: "null" },
		);
		expect(deniedProto?.error?.code).toBe("METHOD_NOT_ALLOWED");

		// Attempt disallowed origin
		const deniedOrigin = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-3", method: "getVariables", args: [] },
			target,
			{ origin: "https://evil.example" },
		);
		expect(deniedOrigin?.error?.code).toBe("ORIGIN_DENIED");
		expect(posted).toHaveLength(3);
	});

	it("extracts fenced ```html, raw <html>, and @@iframe blocks and wraps them with the client shim", () => {
		const msgWithFencedAndRaw = [
			"Here is your status widget:",
			"```html",
			"<div id='hud'>HP: 100</div><script>getVariables()</script>",
			"```",
			"And a full document:",
			"<!DOCTYPE html><html><head><title>Map</title></head><body>Map UI</body></html>",
		].join("\n");

		const extracted = extractIframeBlocks(msgWithFencedAndRaw);
		expect(extracted.blocks).toHaveLength(2);
		expect(extracted.blocks[0].source).toBe("fenced_html");
		expect(extracted.blocks[1].source).toBe("raw_html");
		expect(extracted.textWithPlaceholders).toContain("<!--PI_ST_IFRAME:iframe-block-1-->");
		expect(extracted.textWithPlaceholders).toContain("<!--PI_ST_IFRAME:iframe-block-2-->");

		const decorated = extractIframeBlocks("@@iframe height=300\n<div>Status Bar</div>");
		expect(decorated.blocks).toHaveLength(1);
		expect(decorated.blocks[0].source).toBe("decorator_iframe");
		expect(decorated.blocks[0].iframeOptions).toBe("height=300");

		const wrapped = wrapIframeHtml(extracted.blocks[1].html);
		expect(wrapped).toContain("window.TavernHelper = helper;");
		expect(wrapped).toContain("<title>Map</title>");
	});

	it("exposes P2 RPC allowlist, initializeGlobal/waitGlobalInitialized, _, YAML, toastr, EjsTemplate, and Mvu shims in iframe", async () => {
		expect(IFRAME_RPC_ALLOWED_METHODS.includes("getAllVariables")).toBe(true);
		expect(IFRAME_RPC_ALLOWED_METHODS.includes("getTavernRegexes")).toBe(true);
		expect(IFRAME_RPC_ALLOWED_METHODS.includes("createWorldbook")).toBe(true);

		const host = new InMemoryTavernHost({ userName: "Alice" });
		const helper = new TavernHelper(host);
		await helper.createChatMessages([{ role: "assistant", message: "Hello!" }]);
		helper.insertOrAssignVariables({ stat_data: { hp: 77, $meta: "ignore" } }, { type: "chat" });

		const rpcHost = new IframeRpcHost(helper);
		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-p2", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(msg, iframeTarget, { targetId: "iframe-p2" });
				},
			},
		};

		const iframeCtx = vm.createContext({
			window: fakeWindow,
			Map,
			Array,
			Object,
			Promise,
			Error,
			Date,
			Math,
			JSON,
			RegExp,
			Number,
			String,
			Boolean,
			setTimeout,
			clearTimeout,
			console,
		});

		vm.runInContext(generateIframeClientShim(), iframeCtx);

		// initializeGlobal & waitGlobalInitialized (immediate, async, timeout)
		const mvuReady = await vm.runInContext('window.waitGlobalInitialized("Mvu", 500)', iframeCtx);
		expect(mvuReady).toBeDefined();

		const asyncInit = vm.runInContext(
			`(() => {
				const p = window.waitGlobalInitialized("CustomLib", 500);
				setTimeout(() => window.initializeGlobal("CustomLib", { ready: 42 }), 5);
				return p;
			})()`,
			iframeCtx,
		);
		await expect(asyncInit).resolves.toEqual({ ready: 42 });

		await expect(vm.runInContext('window.waitGlobalInitialized("NeverDefined", 25)', iframeCtx)).rejects.toThrow(
			/waitGlobalInitialized timeout/i,
		);

		// window._ lodash-lite shim
		const lodashRes = vm.runInContext(
			`({
				got: window._.get({ a: { b: 5 } }, "a.b"),
				clamped: window._.clamp(200, 0, 100),
				uniq: window._.uniq([1, 1, 2, 3]),
				eq: window._.isEqual({ x: [1, 2] }, { x: [1, 2] }),
			})`,
			iframeCtx,
		);
		expect(lodashRes).toEqual({ got: 5, clamped: 100, uniq: [1, 2, 3], eq: true });

		// window.YAML shim
		const yamlRes = vm.runInContext(
			`(() => {
				const text = window.YAML.stringify({ hp: 77, name: "Alice" });
				return { text, parsed: window.YAML.parse(text) };
			})()`,
			iframeCtx,
		);
		expect(yamlRes.text).toContain("hp: 77");
		expect(yamlRes.parsed).toEqual({ hp: 77, name: "Alice" });

		// window.toastr shim
		expect(
			vm.runInContext(
				'typeof window.toastr.info === "function" && typeof window.toastr.error === "function"',
				iframeCtx,
			),
		).toBe(true);

		// window.EjsTemplate shim (RPC-backed evalTemplate + allVariables + jsonPatch)
		const ejsEval = await vm.runInContext(
			"window.EjsTemplate.evalTemplate(\"HP=<%= getvar('stat_data.hp') %>\")",
			iframeCtx,
		);
		expect(ejsEval).toBe("HP=77");
		const allVars = await vm.runInContext("window.EjsTemplate.allVariables()", iframeCtx);
		expect((allVars.stat_data as Record<string, unknown>).hp).toBe(77);

		// window.Mvu shim
		const mvuData = await vm.runInContext('window.Mvu.getMvuData({ type: "chat" })', iframeCtx);
		expect((mvuData.stat_data as Record<string, unknown>).hp).toBe(77);
		await vm.runInContext(
			'window.Mvu.setMvuVariable(window.__mvuTmp = { stat_data: { hp: 77 } }, "stat_data.hp", 90)',
			iframeCtx,
		);
		expect(vm.runInContext("window.__mvuTmp.stat_data.hp", iframeCtx)).toBe(90);

		rpcHost.dispose();
		helper.dispose();
	});

	it("uses a longer RPC timeout for generate and generateRaw in the client shim", () => {
		const shim = generateIframeClientShim({ timeoutMs: 15_000 });
		expect(shim).toContain('method === "generate" || method === "generateRaw"');
		expect(shim).toContain("Math.max(TIMEOUT_MS, 120000)");
	});

	it("does not collide auto-assigned target IDs after unregisterTarget", async () => {
		const host = new InMemoryTavernHost();
		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper);

		const msgsA: unknown[] = [];
		const msgsB: unknown[] = [];
		const msgsC: unknown[] = [];
		const targetA: PostMessageTarget = { postMessage: (msg) => msgsA.push(msg) };
		const targetB: PostMessageTarget = { postMessage: (msg) => msgsB.push(msg) };
		const targetC: PostMessageTarget = { postMessage: (msg) => msgsC.push(msg) };

		await rpcHost.handleMessage(
			{ __piStRpc: true, kind: "request", id: "sub-a", method: "__subscribeEvent", args: ["ping"] },
			targetA,
		);
		await rpcHost.handleMessage(
			{ __piStRpc: true, kind: "request", id: "sub-b", method: "__subscribeEvent", args: ["ping"] },
			targetB,
		);

		// Unregister the first auto-assigned target ("iframe-1")
		rpcHost.unregisterTarget("iframe-1");

		// Subscribing targetC must allocate a fresh monotonic ID ("iframe-3"), never overwriting targetB ("iframe-2")
		await rpcHost.handleMessage(
			{ __piStRpc: true, kind: "request", id: "sub-c", method: "__subscribeEvent", args: ["ping"] },
			targetC,
		);

		await helper.eventEmit("ping", "hello");

		const eventsA = msgsA.filter((m) => (m as { kind?: string }).kind === "event");
		const eventsB = msgsB.filter((m) => (m as { kind?: string }).kind === "event");
		const eventsC = msgsC.filter((m) => (m as { kind?: string }).kind === "event");
		expect(eventsA).toHaveLength(0);
		expect(eventsB).toHaveLength(1);
		expect(eventsC).toHaveLength(1);

		// Unregistering targetB ("iframe-2") must leave targetC subscribed
		rpcHost.unregisterTarget("iframe-2");
		await helper.eventEmit("ping", "second");

		expect(msgsB.filter((m) => (m as { kind?: string }).kind === "event")).toHaveLength(1);
		expect(msgsC.filter((m) => (m as { kind?: string }).kind === "event")).toHaveLength(2);

		rpcHost.dispose();
		helper.dispose();
	});

	it("rejects in-flight RPC promises and cleans up message listeners, targets, and subscriptions on dispose/disconnect", async () => {
		const host = new InMemoryTavernHost();
		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper);

		// Track attached message listeners on a mock window
		const attachedListeners = new Set<
			(event: { data: unknown; origin?: string; source?: PostMessageTarget | null }) => void
		>();
		const mockEventSource = {
			addEventListener(
				_type: "message",
				fn: (event: { data: unknown; origin?: string; source?: PostMessageTarget | null }) => void,
			) {
				attachedListeners.add(fn);
			},
			removeEventListener(
				_type: "message",
				fn: (event: { data: unknown; origin?: string; source?: PostMessageTarget | null }) => void,
			) {
				attachedListeners.delete(fn);
			},
		};
		rpcHost.attachMessageTarget(mockEventSource);
		expect(attachedListeners.size).toBe(1);

		const postedA: unknown[] = [];
		const postedB: unknown[] = [];
		const targetA: PostMessageTarget = { postMessage: (msg) => postedA.push(msg) };
		const targetB: PostMessageTarget = { postMessage: (msg) => postedB.push(msg) };

		rpcHost.registerTarget("iframe-a", targetA);
		// Subscribe targetB with explicit targetId WITHOUT calling registerTarget (previously leaked on dispose)
		await rpcHost.handleMessage(
			{ __piStRpc: true, kind: "request", id: "sub-b", method: "__subscribeEvent", args: ["status_ping"] },
			targetB,
			{ targetId: "iframe-b" },
		);
		await rpcHost.handleMessage(
			{ __piStRpc: true, kind: "request", id: "sub-a", method: "__subscribeEvent", args: ["status_ping"] },
			targetA,
			{ targetId: "iframe-a" },
		);
		expect(rpcHost.targetCount).toBe(2);
		expect(rpcHost.subscriptionCount).toBe(2);

		// Start in-flight RPCs on both targetA and targetB
		const inFlightA = rpcHost.handleMessage(
			{ __piStRpc: true, kind: "request", id: "wait-a", method: "waitGlobalInitialized", args: ["NeverA", 30_000] },
			targetA,
			{ targetId: "iframe-a" },
		);
		const inFlightB = rpcHost.handleMessage(
			{ __piStRpc: true, kind: "request", id: "wait-b", method: "waitGlobalInitialized", args: ["NeverB", 30_000] },
			targetB,
			{ targetId: "iframe-b" },
		);
		expect(rpcHost.pendingRequestCount).toBe(2);

		// Disconnecting targetA must reject inFlightA cleanly while keeping targetB alive
		rpcHost.unregisterTarget("iframe-a");
		await expect(inFlightA).rejects.toMatchObject({ code: "TARGET_DISCONNECTED" });
		expect(rpcHost.targetCount).toBe(1);
		expect(rpcHost.subscriptionCount).toBe(1);
		expect(rpcHost.pendingRequestCount).toBe(1);

		// Disposing host must reject inFlightB, detach message listener, and clear all targets & subscriptions
		const postedBBeforeDispose = postedB.length;
		rpcHost.dispose();
		await expect(inFlightB).rejects.toMatchObject({ code: "HOST_DISPOSED" });
		expect(rpcHost.isDisposed).toBe(true);
		expect(attachedListeners.size).toBe(0);
		expect(rpcHost.targetCount).toBe(0);
		expect(rpcHost.subscriptionCount).toBe(0);
		expect(rpcHost.pendingRequestCount).toBe(0);

		// Emitting events after dispose must NOT deliver anything to disconnected targets
		await helper.eventEmit("status_ping", "after-dispose");
		expect(postedB.length).toBe(postedBBeforeDispose);

		// Calling handleMessage or registerTarget after dispose fails closed
		await expect(
			rpcHost.handleMessage(
				{ __piStRpc: true, kind: "request", id: "after", method: "getVariables", args: [] },
				targetB,
			),
		).rejects.toMatchObject({ code: "HOST_DISPOSED" });
		expect(() => rpcHost.registerTarget("late", targetB)).toThrow(/disposed/i);

		helper.dispose();
	});

	it("cleans up client shim message listeners and rejects pending promises on dispose", async () => {
		const messageListeners = new Set<(evt: { data: unknown }) => void>();
		const pagehideListeners = new Set<() => void>();
		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (...args: unknown[]) => void) {
				if (type === "message") messageListeners.add(fn as (evt: { data: unknown }) => void);
				if (type === "pagehide") pagehideListeners.add(fn as () => void);
			},
			removeEventListener(type: string, fn: (...args: unknown[]) => void) {
				if (type === "message") messageListeners.delete(fn as (evt: { data: unknown }) => void);
				if (type === "pagehide") pagehideListeners.delete(fn as () => void);
			},
			parent: {
				postMessage() {
					// Intentionally never respond to simulate an in-flight RPC
				},
			},
		};

		const iframeCtx = vm.createContext({
			window: fakeWindow,
			Map,
			Array,
			Promise,
			Error,
			Date,
			setTimeout,
			clearTimeout,
		});
		vm.runInContext(generateIframeClientShim({ timeoutMs: 30_000 }), iframeCtx);
		expect(messageListeners.size).toBe(1);
		expect(pagehideListeners.size).toBe(1);

		const pendingRpc = vm.runInContext("window.getVariables()", iframeCtx);
		vm.runInContext("window.__piStDispose()", iframeCtx);

		await expect(pendingRpc).rejects.toThrow(/disposed/i);
		expect(messageListeners.size).toBe(0);
		expect(pagehideListeners.size).toBe(0);
	});

	it("emits kind: ready with TARGET_ORIGIN strictly after widget load listeners and supports readyState === complete", async () => {
		// Case 1: document.readyState !== "complete" — widget registers its own `load` listener after the bridge
		const loadListeners: Array<() => void> = [];
		const posted1: Array<{ msg: unknown; origin: unknown }> = [];
		const fakeWindow1: Record<string, unknown> = {
			addEventListener(type: string, fn: () => void) {
				if (type === "load") loadListeners.push(fn);
			},
			removeEventListener(type: string, fn: () => void) {
				if (type === "load") {
					const idx = loadListeners.indexOf(fn);
					if (idx >= 0) loadListeners.splice(idx, 1);
				}
			},
			parent: {
				postMessage(msg: unknown, origin: unknown) {
					posted1.push({ msg, origin });
				},
			},
		};
		const ctx1 = vm.createContext({
			window: fakeWindow1,
			document: { readyState: "interactive" },
			Map,
			Array,
			Promise,
			Error,
			Date,
			setTimeout,
			clearTimeout,
		});
		vm.runInContext(generateIframeClientShim({ targetOrigin: "https://host.example" }), ctx1);
		// Widget registers a load listener AFTER the bridge
		vm.runInContext(
			`window.addEventListener("load", function () {
				window.TavernHelper.eventOn("generation_ended", function () {});
			});`,
			ctx1,
		);
		// Fire load event synchronously for all listeners
		for (const fn of [...loadListeners]) {
			fn();
		}
		// Wait one macrotask for deferred emitReady
		await new Promise((r) => setTimeout(r, 15));

		const subIdx = posted1.findIndex((p) => (p.msg as Record<string, unknown>)?.method === "__subscribeEvent");
		const readyIdx = posted1.findIndex((p) => (p.msg as Record<string, unknown>)?.kind === "ready");
		expect(subIdx).toBeGreaterThanOrEqual(0);
		expect(readyIdx).toBeGreaterThan(subIdx);
		expect(posted1[readyIdx].origin).toBe("https://host.example");

		// Case 2: document.readyState === "complete" — ready still fires via macrotask after sync subscriptions
		const posted2: Array<{ msg: unknown; origin: unknown }> = [];
		const fakeWindow2: Record<string, unknown> = {
			addEventListener() {},
			removeEventListener() {},
			parent: {
				postMessage(msg: unknown, origin: unknown) {
					posted2.push({ msg, origin });
				},
			},
		};
		const ctx2 = vm.createContext({
			window: fakeWindow2,
			document: { readyState: "complete" },
			Map,
			Array,
			Promise,
			Error,
			Date,
			setTimeout,
			clearTimeout,
		});
		vm.runInContext(generateIframeClientShim({ targetOrigin: "https://host.example" }), ctx2);
		vm.runInContext(`window.TavernHelper.eventOn("message_received", function () {});`, ctx2);
		await new Promise((r) => setTimeout(r, 15));

		const subIdx2 = posted2.findIndex((p) => (p.msg as Record<string, unknown>)?.method === "__subscribeEvent");
		const readyIdx2 = posted2.findIndex((p) => (p.msg as Record<string, unknown>)?.kind === "ready");
		expect(subIdx2).toBeGreaterThanOrEqual(0);
		expect(readyIdx2).toBeGreaterThan(subIdx2);
		expect(posted2[readyIdx2].origin).toBe("https://host.example");

		// Case 3: disposeBridge() before ready macrotask suppresses kind: ready
		const posted3: unknown[] = [];
		const fakeWindow3: Record<string, unknown> = {
			addEventListener() {},
			removeEventListener() {},
			parent: {
				postMessage(msg: unknown) {
					posted3.push(msg);
				},
			},
		};
		const ctx3 = vm.createContext({
			window: fakeWindow3,
			document: { readyState: "complete" },
			Map,
			Array,
			Promise,
			Error,
			Date,
			setTimeout,
			clearTimeout,
		});
		vm.runInContext(generateIframeClientShim({ targetOrigin: "https://host.example" }), ctx3);
		vm.runInContext("window.__piStDispose()", ctx3);
		await new Promise((r) => setTimeout(r, 15));
		expect(posted3.some((m) => (m as Record<string, unknown>)?.kind === "ready")).toBe(false);
	});

	it("persists Mvu.setMvuVariable to stat_data and option.category prefixes without leaking top-level keys", async () => {
		const host = new InMemoryTavernHost({ userName: "Alice" });
		const helper = new TavernHelper(host);
		helper.insertOrAssignVariables(
			{
				stat_data: { hp: 100, party: [{ name: "Hero", hp: 50 }] },
				inventory: { gold: 5, bag: [{ count: 1 }] },
				"my.cat": { rank: 1 },
			},
			{ type: "chat" },
		);

		const rpcHost = new IframeRpcHost(helper);
		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-mvu-persist", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(msg, iframeTarget, { targetId: "iframe-mvu-persist" });
				},
			},
		};

		const iframeCtx = vm.createContext({
			window: fakeWindow,
			Map,
			Array,
			Object,
			Promise,
			Error,
			Date,
			Math,
			JSON,
			RegExp,
			Number,
			String,
			Boolean,
			setTimeout,
			clearTimeout,
			console,
		});

		vm.runInContext(generateIframeClientShim(), iframeCtx);

		// Fetch initial chat variables as local mvuData
		const mvuData = await vm.runInContext('window.Mvu.getMvuData({ type: "chat" })', iframeCtx);
		(fakeWindow as Record<string, unknown>).__mvuData = mvuData;

		// 1. Default stat_data prefix: Mvu.setMvuVariable(mvuData, "hp", 80) -> stat_data.hp (not top-level hp)
		await vm.runInContext('window.Mvu.setMvuVariable(window.__mvuData, "hp", 80)', iframeCtx);
		expect((mvuData.stat_data as Record<string, unknown>).hp).toBe(80);
		expect(Object.hasOwn(mvuData, "hp")).toBe(false);
		let hostChatVars = helper.getVariables({ type: "chat" });
		expect((hostChatVars.stat_data as Record<string, unknown>).hp).toBe(80);
		expect(Object.hasOwn(hostChatVars, "hp")).toBe(false);

		// 2. Explicit category prefix: Mvu.setMvuVariable(mvuData, "gold", 20, { category: "inventory" }) -> inventory.gold (not top-level gold)
		await vm.runInContext(
			'window.Mvu.setMvuVariable(window.__mvuData, "gold", 20, { category: "inventory" })',
			iframeCtx,
		);
		expect((mvuData.inventory as Record<string, unknown>).gold).toBe(20);
		expect(Object.hasOwn(mvuData, "gold")).toBe(false);
		hostChatVars = helper.getVariables({ type: "chat" });
		expect((hostChatVars.inventory as Record<string, unknown>).gold).toBe(20);
		expect(Object.hasOwn(hostChatVars, "gold")).toBe(false);

		// 3. Nested bracket path under stat_data: "party[0].hp" -> stat_data.party[0].hp
		await vm.runInContext('window.Mvu.setMvuVariable(window.__mvuData, "party[0].hp", 35)', iframeCtx);
		hostChatVars = helper.getVariables({ type: "chat" });
		expect(((hostChatVars.stat_data as Record<string, unknown>).party as Array<Record<string, unknown>>)[0].hp).toBe(
			35,
		);
		expect(Object.hasOwn(hostChatVars, "party")).toBe(false);

		// 4. Array path segments under category: ["bag", 0, "count"] -> inventory.bag[0].count
		await vm.runInContext(
			'window.Mvu.setMvuVariable(window.__mvuData, ["bag", 0, "count"], 7, { category: "inventory" })',
			iframeCtx,
		);
		hostChatVars = helper.getVariables({ type: "chat" });
		expect(((hostChatVars.inventory as Record<string, unknown>).bag as Array<Record<string, unknown>>)[0].count).toBe(
			7,
		);
		expect(Object.hasOwn(hostChatVars, "bag")).toBe(false);

		// 5. Explicit stat_data.hp path still writes directly without double-prefixing
		await vm.runInContext('window.Mvu.setMvuVariable(window.__mvuData, "stat_data.hp", 65)', iframeCtx);
		hostChatVars = helper.getVariables({ type: "chat" });
		expect((hostChatVars.stat_data as Record<string, unknown>).hp).toBe(65);
		expect(Object.hasOwn(hostChatVars.stat_data as Record<string, unknown>, "stat_data")).toBe(false);

		// 6. Category containing dots uses bracket quoting so host parsePath preserves the exact category key
		await vm.runInContext('window.Mvu.setMvuVariable(window.__mvuData, "rank", 9, { category: "my.cat" })', iframeCtx);
		hostChatVars = helper.getVariables({ type: "chat" });
		expect((hostChatVars["my.cat"] as Record<string, unknown>).rank).toBe(9);
		expect(Object.hasOwn(hostChatVars, "my")).toBe(false);
		expect(Object.hasOwn(hostChatVars, "rank")).toBe(false);

		rpcHost.dispose();
		helper.dispose();
	});

	it("does not double-prefix brand-new keys written via explicit stat_data.* paths", async () => {
		const host = new InMemoryTavernHost({ userName: "Alice" });
		const helper = new TavernHelper(host);
		helper.insertOrAssignVariables({ stat_data: { hp: 100 } }, { type: "chat" });

		const rpcHost = new IframeRpcHost(helper);
		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-mvu-new-key", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(msg, iframeTarget, { targetId: "iframe-mvu-new-key" });
				},
			},
		};

		const iframeCtx = vm.createContext({
			window: fakeWindow,
			Map,
			Array,
			Object,
			Promise,
			Error,
			Date,
			Math,
			JSON,
			RegExp,
			Number,
			String,
			Boolean,
			setTimeout,
			clearTimeout,
			console,
		});

		vm.runInContext(generateIframeClientShim(), iframeCtx);

		const mvuData = await vm.runInContext('window.Mvu.getMvuData({ type: "chat" })', iframeCtx);
		(fakeWindow as Record<string, unknown>).__mvuData = mvuData;

		// Brand-new key via dot string "stat_data.mp"
		await vm.runInContext('window.Mvu.setMvuVariable(window.__mvuData, "stat_data.mp", 40)', iframeCtx);
		expect((mvuData.stat_data as Record<string, unknown>).mp).toBe(40);
		expect(Object.hasOwn(mvuData.stat_data as Record<string, unknown>, "stat_data")).toBe(false);
		let hostChatVars = helper.getVariables({ type: "chat" });
		expect((hostChatVars.stat_data as Record<string, unknown>).mp).toBe(40);
		expect(Object.hasOwn(hostChatVars.stat_data as Record<string, unknown>, "stat_data")).toBe(false);

		// Brand-new key via array path ["stat_data", "sp"]
		await vm.runInContext('window.Mvu.setMvuVariable(window.__mvuData, ["stat_data", "sp"], 25)', iframeCtx);
		expect((mvuData.stat_data as Record<string, unknown>).sp).toBe(25);
		expect(Object.hasOwn(mvuData.stat_data as Record<string, unknown>, "stat_data")).toBe(false);
		hostChatVars = helper.getVariables({ type: "chat" });
		expect((hostChatVars.stat_data as Record<string, unknown>).sp).toBe(25);
		expect(Object.hasOwn(hostChatVars.stat_data as Record<string, unknown>, "stat_data")).toBe(false);

		// Brand-new key via bracket-quoted ["stat_data"] prefix
		await vm.runInContext("window.Mvu.setMvuVariable(window.__mvuData, \"['stat_data'].xp\", 12)", iframeCtx);
		expect((mvuData.stat_data as Record<string, unknown>).xp).toBe(12);
		expect(Object.hasOwn(mvuData.stat_data as Record<string, unknown>, "stat_data")).toBe(false);
		hostChatVars = helper.getVariables({ type: "chat" });
		expect((hostChatVars.stat_data as Record<string, unknown>).xp).toBe(12);
		expect(Object.hasOwn(hostChatVars.stat_data as Record<string, unknown>, "stat_data")).toBe(false);

		rpcHost.dispose();
		helper.dispose();
	});

	it("rejects prototype-polluting option.category and forbidden path segments on read and write", async () => {
		const host = new InMemoryTavernHost({ userName: "Alice" });
		const helper = new TavernHelper(host);
		helper.insertOrAssignVariables({ stat_data: { hp: 100 } }, { type: "chat" });

		const rpcHost = new IframeRpcHost(helper);
		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-mvu-proto", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(msg, iframeTarget, { targetId: "iframe-mvu-proto" });
				},
			},
		};

		const iframeCtx = vm.createContext({
			window: fakeWindow,
			Map,
			Array,
			Object,
			Promise,
			Error,
			Date,
			Math,
			JSON,
			RegExp,
			Number,
			String,
			Boolean,
			setTimeout,
			clearTimeout,
			console,
		});

		vm.runInContext(generateIframeClientShim(), iframeCtx);

		const mvuData = await vm.runInContext('window.Mvu.getMvuData({ type: "chat" })', iframeCtx);
		(fakeWindow as Record<string, unknown>).__mvuData = mvuData;

		for (const forbiddenCat of ["__proto__", "constructor", "prototype"]) {
			// Read side returns default_value and never leaks Object.prototype properties
			const readRes = vm.runInContext(
				`window.Mvu.getMvuVariable(window.__mvuData, "toString", { category: ${JSON.stringify(forbiddenCat)}, default_value: "SAFE_DEFAULT" })`,
				iframeCtx,
			);
			expect(readRes).toBe("SAFE_DEFAULT");

			// Write side rejects without polluting Object.prototype or persisting to host
			await expect(
				vm.runInContext(
					`window.Mvu.setMvuVariable(window.__mvuData, "polluted", "pwned", { category: ${JSON.stringify(forbiddenCat)} })`,
					iframeCtx,
				),
			).rejects.toThrow(/Forbidden/i);
			expect(({} as Record<string, unknown>).polluted).toBeUndefined();
			expect(vm.runInContext("({}).polluted", iframeCtx)).toBeUndefined();
		}

		// Forbidden path segment also rejected
		await expect(
			vm.runInContext('window.Mvu.setMvuVariable(window.__mvuData, "__proto__.polluted", "pwned")', iframeCtx),
		).rejects.toThrow(/Forbidden/i);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(vm.runInContext("({}).polluted", iframeCtx)).toBeUndefined();

		// Sibling check: YAML.parse ignores forbidden keys and EjsTemplate.jsonPatch rejects them
		const yamlParsed = vm.runInContext('window.YAML.parse("__proto__:\\n  polluted: true\\nsafe: 1")', iframeCtx);
		expect(yamlParsed).toEqual({ safe: 1 });
		expect(vm.runInContext("({}).polluted", iframeCtx)).toBeUndefined();
		expect(() =>
			vm.runInContext(
				'window.EjsTemplate.jsonPatch({}, [{ op: "add", path: "/__proto__/polluted", value: true }])',
				iframeCtx,
			),
		).toThrow(/Forbidden/i);
		expect(vm.runInContext("({}).polluted", iframeCtx)).toBeUndefined();

		// Host chat variables remained untouched
		expect(helper.getVariables({ type: "chat" })).toEqual({ stat_data: { hp: 100 } });

		rpcHost.dispose();
		helper.dispose();
	});

	it("parses bracket-quoted keys with embedded dots and escaped quotes identically between iframe and host", async () => {
		const host = new InMemoryTavernHost({ userName: "Alice" });
		const helper = new TavernHelper(host);
		helper.insertOrAssignVariables({ stat_data: {} }, { type: "chat" });

		const rpcHost = new IframeRpcHost(helper);
		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-mvu-dot-keys", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(msg, iframeTarget, { targetId: "iframe-mvu-dot-keys" });
				},
			},
		};

		const iframeCtx = vm.createContext({
			window: fakeWindow,
			Map,
			Array,
			Object,
			Promise,
			Error,
			Date,
			Math,
			JSON,
			RegExp,
			Number,
			String,
			Boolean,
			setTimeout,
			clearTimeout,
			console,
		});

		vm.runInContext(generateIframeClientShim(), iframeCtx);

		const mvuData = await vm.runInContext('window.Mvu.getMvuData({ type: "chat" })', iframeCtx);
		(fakeWindow as Record<string, unknown>).__mvuData = mvuData;

		// Single-quoted key containing a dot: a['x.y']
		await vm.runInContext(`window.Mvu.setMvuVariable(window.__mvuData, "a['x.y']", 42)`, iframeCtx);
		expect(((mvuData.stat_data as Record<string, unknown>).a as Record<string, unknown>)["x.y"]).toBe(42);
		expect(Object.hasOwn((mvuData.stat_data as Record<string, unknown>).a as Record<string, unknown>, "x")).toBe(false);
		let hostChatVars = helper.getVariables({ type: "chat" });
		expect(((hostChatVars.stat_data as Record<string, unknown>).a as Record<string, unknown>)["x.y"]).toBe(42);
		expect(Object.hasOwn((hostChatVars.stat_data as Record<string, unknown>).a as Record<string, unknown>, "x")).toBe(
			false,
		);

		// Double-quoted key containing dots and escaped quotes: a["m.n\"k"]
		await vm.runInContext(`window.Mvu.setMvuVariable(window.__mvuData, 'a["m.n\\\\"k"]', 99)`, iframeCtx);
		expect(((mvuData.stat_data as Record<string, unknown>).a as Record<string, unknown>)['m.n"k']).toBe(99);
		hostChatVars = helper.getVariables({ type: "chat" });
		expect(((hostChatVars.stat_data as Record<string, unknown>).a as Record<string, unknown>)['m.n"k']).toBe(99);

		// Read back via Mvu.getMvuVariable and window._.get / has / unset
		expect(vm.runInContext(`window.Mvu.getMvuVariable(window.__mvuData, "a['x.y']")`, iframeCtx)).toBe(42);
		expect(vm.runInContext(`window._.has(window.__mvuData.stat_data, "a['x.y']")`, iframeCtx)).toBe(true);
		expect(vm.runInContext(`window._.get(window.__mvuData.stat_data, 'a["m.n\\\\"k"]')`, iframeCtx)).toBe(99);

		rpcHost.dispose();
		helper.dispose();
	});
});
