import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
	generateIframeClientShim,
	IframeRpcHost,
	InMemoryTavernHost,
	type PostMessageTarget,
	TavernHelper,
} from "../src/index.ts";

describe("plugin-compat fail-closed origin guard and variable scope isolation", () => {
	it("IframeRpcHost.handleMessage fails closed when allowedOrigins is configured and options.origin is omitted or empty", async () => {
		const host = new InMemoryTavernHost();
		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper, {
			allowedOrigins: ["https://trusted.example"],
		});

		const posted: unknown[] = [];
		const target: PostMessageTarget = {
			postMessage(msg) {
				posted.push(msg);
			},
		};

		// 1. Omitted options entirely
		const noOpts = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-no-opts", method: "getVariables", args: [] },
			target,
		);
		expect(noOpts?.error?.code).toBe("ORIGIN_DENIED");
		expect(noOpts?.error?.message).toContain("<missing>");

		// 2. Options provided without origin
		const omittedOrigin = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-undef", method: "getVariables", args: [] },
			target,
			{ targetId: "iframe-1" },
		);
		expect(omittedOrigin?.error?.code).toBe("ORIGIN_DENIED");

		// 3. Empty string origin
		const emptyOrigin = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-empty", method: "getVariables", args: [] },
			target,
			{ origin: "" },
		);
		expect(emptyOrigin?.error?.code).toBe("ORIGIN_DENIED");

		// 4. Allowed origin succeeds
		const allowed = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-ok", method: "getVariables", args: [] },
			target,
			{ origin: "https://trusted.example" },
		);
		expect(allowed?.error).toBeUndefined();
		expect(allowed?.result).toEqual({});

		rpcHost.dispose();
		helper.dispose();
	});

	it("TavernHelper.evalEjsTemplate routes message reads/writes via resolveVariableBag/setBag and emits VARIABLES_UPDATED even without currentMessageIdOverride", async () => {
		const host = new InMemoryTavernHost({
			session: {
				id: "chat-ejs-scope",
				characterId: "char-1",
				createdAt: 1,
				updatedAt: 1,
				messages: [
					{
						id: "m0",
						role: "assistant",
						content: "Latest message",
						swipes: [{ id: "s0", content: "Latest message", createdAt: 1, variables: { hp: 40 } }],
						swipeId: 0,
						variables: { hp: 40 },
						createdAt: 1,
					},
				],
				variables: { gold: 10 },
			},
		});

		const emitted: Array<{ scope: string; patch: Record<string, unknown> }> = [];
		host.eventBus.on("VARIABLES_UPDATED", (payload) => {
			emitted.push({ scope: payload.scope, patch: payload.patch });
		});

		const helper = new TavernHelper(host);
		// Intentionally do NOT call helper.setCurrentMessageId(...) — currentMessageIdOverride is undefined!
		const output = await helper.evalEjsTemplate(
			"<% setvar('hp', getvar('hp', { scope: 'message' }) + 15, { scope: 'message' }); setvar('gold', 99, { scope: 'chat' }); %><%= getvar('hp', { scope: 'message' }) %>/<%= getvar('gold') %>",
		);

		expect(output).toBe("55/99");
		// Message variables and active swipe variables MUST both be synced via setBag
		const msg0 = host.getSession().messages[0];
		expect(msg0.variables).toEqual({ hp: 55 });
		expect(msg0.swipes[0].variables).toEqual({ hp: 55 });
		// Chat variables and session.variables MUST be synced
		expect(host.getSession().variables).toEqual({ gold: 99 });
		// VARIABLES_UPDATED MUST have been emitted for both mutated scopes
		const emittedScopes = emitted.map((e) => e.scope);
		expect(emittedScopes).toContain("message");
		expect(emittedScopes).toContain("chat");

		helper.dispose();
	});

	it("window.Mvu.setMvuVariable writes only the patched path without leaking global/character/preset/message scopes into chat", async () => {
		const host = new InMemoryTavernHost({
			userName: "Alice",
			variables: {
				global: { secret_global: "G1" },
				character: { char_trait: "C1" },
				preset: { preset_flag: "P1" },
				chat: { stat_data: { hp: 50, mp: 20 } },
				message: {},
			},
			session: {
				id: "chat-mvu-iso",
				characterId: "char-1",
				createdAt: 1,
				updatedAt: 1,
				messages: [
					{
						id: "m0",
						role: "assistant",
						content: "Turn 0",
						swipes: [{ id: "s0", content: "Turn 0", createdAt: 1, variables: { msg_only: "M1" } }],
						swipeId: 0,
						variables: { msg_only: "M1" },
						createdAt: 1,
					},
				],
				variables: { stat_data: { hp: 50, mp: 20 } },
			},
		});

		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper);

		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-mvu", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(structuredClone(msg), iframeTarget, { targetId: "iframe-mvu" });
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

		// 1. Fetch merged MVU data (contains global, character, preset, chat, message)
		const merged = await vm.runInContext("window.Mvu.getMvuData()", iframeCtx);
		expect(merged).toMatchObject({
			secret_global: "G1",
			char_trait: "C1",
			preset_flag: "P1",
			msg_only: "M1",
			stat_data: { hp: 50, mp: 20 },
		});

		// 2. Fetch chat-scoped MVU data specifically via getMvuData({ type: "chat" })
		const chatOnly = await vm.runInContext('window.Mvu.getMvuData({ type: "chat" })', iframeCtx);
		expect(chatOnly).toEqual({ stat_data: { hp: 50, mp: 20 } });

		// 3. Call setMvuVariable with the merged object — MUST NOT leak non-chat keys into chat scope!
		await vm.runInContext(
			`(async () => {
				const data = await window.Mvu.getMvuData();
				await window.Mvu.setMvuVariable(data, "stat_data.hp", 95);
			})()`,
			iframeCtx,
		);

		const chatVarsAfter = helper.getVariables({ type: "chat" });
		expect(chatVarsAfter).toEqual({ stat_data: { hp: 95, mp: 20 } });
		expect(Object.hasOwn(chatVarsAfter, "secret_global")).toBe(false);
		expect(Object.hasOwn(chatVarsAfter, "char_trait")).toBe(false);
		expect(Object.hasOwn(chatVarsAfter, "preset_flag")).toBe(false);
		expect(Object.hasOwn(chatVarsAfter, "msg_only")).toBe(false);

		rpcHost.dispose();
		helper.dispose();
	});

	it("window.Mvu.setMvuVariable preserves array siblings and object siblings on array-indexed paths without leaking non-chat scopes", async () => {
		const host = new InMemoryTavernHost({
			userName: "Alice",
			variables: {
				global: { secret_global: "G1" },
				character: { char_trait: "C1" },
				preset: { preset_flag: "P1" },
				chat: {
					stat_data: {
						inventory: ["sword", "shield", "potion"],
						party: [
							{ name: "Alice", hp: 100 },
							{ name: "Bob", hp: 80 },
						],
					},
				},
				message: {},
			},
			session: {
				id: "chat-mvu-array-paths",
				characterId: "char-1",
				createdAt: 1,
				updatedAt: 1,
				messages: [
					{
						id: "m0",
						role: "assistant",
						content: "Turn 0",
						swipes: [{ id: "s0", content: "Turn 0", createdAt: 1, variables: { msg_only: "M1" } }],
						swipeId: 0,
						variables: { msg_only: "M1" },
						createdAt: 1,
					},
				],
				variables: {
					stat_data: {
						inventory: ["sword", "shield", "potion"],
						party: [
							{ name: "Alice", hp: 100 },
							{ name: "Bob", hp: 80 },
						],
					},
				},
			},
		});

		const emittedScopes: string[] = [];
		host.eventBus.on("VARIABLES_UPDATED", (payload) => {
			emittedScopes.push(payload.scope);
		});

		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper);

		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-mvu-arr", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(structuredClone(msg), iframeTarget, { targetId: "iframe-mvu-arr" });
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

		// 1. Update array element by index: inventory[1] -> "axe", preserving inventory[0] and inventory[2]
		await vm.runInContext(
			`(async () => {
				const data = await window.Mvu.getMvuData();
				await window.Mvu.setMvuVariable(data, "stat_data.inventory[1]", "axe");
				await window.Mvu.setMvuVariable(data, "stat_data.party[0].hp", 50);
			})()`,
			iframeCtx,
		);

		const chatVarsAfter = helper.getVariables({ type: "chat" });
		expect(chatVarsAfter).toEqual({
			stat_data: {
				inventory: ["sword", "axe", "potion"],
				party: [
					{ name: "Alice", hp: 50 },
					{ name: "Bob", hp: 80 },
				],
			},
		});
		// Non-chat keys from merged getMvuData() MUST NOT leak into chat scope
		expect(Object.hasOwn(chatVarsAfter, "secret_global")).toBe(false);
		expect(Object.hasOwn(chatVarsAfter, "char_trait")).toBe(false);
		expect(Object.hasOwn(chatVarsAfter, "preset_flag")).toBe(false);
		expect(Object.hasOwn(chatVarsAfter, "msg_only")).toBe(false);
		// VARIABLES_UPDATED emitted for both mutations
		expect(emittedScopes).toEqual(["chat", "chat"]);

		// 2. Prototype-pollution paths are rejected by host setVariable RPC
		await expect(
			vm.runInContext(
				`(async () => {
					await window.TavernHelper.setVariable("__proto__.polluted", "pwned", { type: "chat" });
				})()`,
				iframeCtx,
			),
		).rejects.toThrow(/Forbidden property path segment/);
		expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

		rpcHost.dispose();
		helper.dispose();
	});
});
