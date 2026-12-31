import {
	createScopedVariables,
	EventBus,
	type Lorebook,
	type ScopedVariables,
	type VariableScope,
} from "@pi-sillytavern/core";
import { afterEach, describe, expect, it } from "vitest";
import {
	evaluateEjs,
	IframeRpcHost,
	type IframeRpcResponse,
	InMemoryTavernHost,
	seedInitialVariables,
	TavernHelper,
	type VariableOption,
} from "../src/index.ts";

function createTestHelper() {
	const host = new InMemoryTavernHost({
		eventBus: new EventBus(),
		session: {
			id: "chat-sec-1",
			characterId: "char-sec-1",
			title: "Security Test",
			createdAt: 1,
			updatedAt: 1,
			messages: [
				{
					id: "m-1",
					role: "assistant",
					content: "hello",
					createdAt: 1,
					swipeId: 0,
					swipes: [{ id: "s-1", content: "hello", createdAt: 1 }],
				},
			],
			variables: { hp: 10 },
		},
	});
	const helper = new TavernHelper(host);
	const rpcHost = new IframeRpcHost(helper);
	return { host, helper, rpcHost };
}

function makePlainScopedVariables(): ScopedVariables {
	// Intentionally plain-object (non-null prototype) to verify boundary validation
	// even if a caller constructs ScopedVariables without createScopedVariables().
	return {
		global: {},
		character: {},
		preset: {},
		chat: { hp: 10 },
		message: {},
	};
}

describe("P0 variable scope prototype pollution & sandbox escape regression", () => {
	afterEach(() => {
		delete (Object.prototype as Record<string, unknown>).polluted;
		expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
		expect(typeof Object.prototype.toString).toBe("function");
	});

	describe("TavernHelper direct variable APIs", () => {
		const invalidTypes = ["__proto__", "constructor", "prototype", "toString", ""];

		it("rejects invalid scope types across all variable methods without touching Object.prototype", () => {
			const { helper } = createTestHelper();

			for (const badType of invalidTypes) {
				const opt = { type: badType as VariableScope } satisfies VariableOption;
				expect(() => helper.getVariables(opt)).toThrow(RangeError);
				expect(() => helper.insertVariables({ polluted: "pwned" }, opt)).toThrow(RangeError);
				expect(() => helper.insertOrAssignVariables({ polluted: "pwned" }, opt)).toThrow(RangeError);
				expect(() => helper.replaceVariables({ polluted: "pwned" }, opt)).toThrow(RangeError);
				expect(() => helper.updateVariablesWith((v) => ({ ...v, polluted: "pwned" }), opt)).toThrow(RangeError);
				expect(() => helper.setVariable("polluted", "pwned", opt)).toThrow(RangeError);
				expect(() => helper.deleteVariable("toString", opt)).toThrow(RangeError);
				expect(() => helper.getLastValidVariable("toString", opt)).toThrow(RangeError);
			}

			expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
			expect(typeof Object.prototype.toString).toBe("function");
		});
	});

	describe("IframeRpcHost RPC variable methods", () => {
		it("returns RPC error and leaves Object.prototype untouched for __proto__ / constructor scopes", async () => {
			const { rpcHost } = createTestHelper();
			const cases: Array<{ method: string; args: unknown[] }> = [
				{ method: "insertOrAssignVariables", args: [{ polluted: "pwned" }, { type: "__proto__" }] },
				{ method: "insertVariables", args: [{ polluted: "pwned" }, { type: "__proto__" }] },
				{ method: "setVariable", args: ["polluted", "pwned", { type: "__proto__" }] },
				{ method: "deleteVariable", args: ["toString", { type: "__proto__" }] },
				{ method: "insertOrAssignVariables", args: [{ polluted: "pwned" }, { type: "constructor" }] },
				{ method: "getVariables", args: [{ type: "__proto__" }] },
			];

			for (let i = 0; i < cases.length; i++) {
				const { method, args } = cases[i];
				let posted: IframeRpcResponse | null = null;
				const resp = await rpcHost.handleMessage(
					{
						__piStRpc: true,
						kind: "request",
						id: `req-${i}`,
						method,
						args,
					},
					{
						postMessage(msg: unknown) {
							posted = msg as IframeRpcResponse;
						},
					},
				);
				const finalResp = resp ?? posted;
				expect(finalResp?.error).toBeDefined();
				expect(finalResp?.error?.message).toMatch(/Invalid variable scope/);
			}

			expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
			expect(typeof Object.prototype.toString).toBe("function");
		});
	});

	describe("Slash commands (triggerSlash)", () => {
		it("rejects /setvar, /addvar, /getvar with scope=__proto__ or scope=constructor", async () => {
			const { helper } = createTestHelper();

			await expect(helper.triggerSlash("/setvar scope=__proto__ key=polluted pwned")).rejects.toThrow(RangeError);
			await expect(helper.triggerSlash("/setvar scope=constructor key=polluted pwned")).rejects.toThrow(RangeError);
			await expect(helper.triggerSlash("/addvar scope=__proto__ key=polluted 1")).rejects.toThrow(RangeError);
			await expect(helper.triggerSlash("/getvar scope=__proto__ key=toString")).rejects.toThrow(RangeError);

			expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
			expect(typeof Object.prototype.toString).toBe("function");
		});
	});

	describe("EJS template variable helpers", () => {
		it("rejects setvar, getvar, incvar, decvar, delvar, insvar, and patchVariables with invalid scopes", async () => {
			const templates = [
				`<% setvar("polluted", "pwned", { scope: "__proto__" }) %>`,
				`<% setvar("polluted", "pwned", { scope: "constructor" }) %>`,
				`<% setvar("polluted", "pwned", { scope: "prototype" }) %>`,
				`<% setvar("polluted", "pwned", { scope: "" }) %>`,
				`<% getvar("toString", { scope: "__proto__" }) %>`,
				`<% getvar("toString", { scope: "" }) %>`,
				`<% incvar("polluted", 1, { scope: "__proto__" }) %>`,
				`<% decvar("polluted", 1, { scope: "__proto__" }) %>`,
				`<% delvar("toString", { scope: "__proto__" }) %>`,
				`<% insvar("polluted", "pwned", { scope: "__proto__" }) %>`,
				`<% patchVariables([{ op: "add", path: "/polluted", value: "pwned" }], { scope: "__proto__" }) %>`,
				`<% patchVariables([{ op: "add", path: "/polluted", value: "pwned" }], { scope: "constructor" }) %>`,
			];

			for (const tpl of templates) {
				// Test with both createScopedVariables() and plain-object ScopedVariables
				await expect(evaluateEjs(tpl, { variables: createScopedVariables() })).rejects.toThrow(
					/Invalid variable scope/,
				);
				await expect(evaluateEjs(tpl, { variables: makePlainScopedVariables() })).rejects.toThrow(
					/Invalid variable scope/,
				);
			}

			expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
			expect((Object as unknown as Record<string, unknown>).polluted).toBeUndefined();
			expect(typeof Object.prototype.toString).toBe("function");
		});
	});

	describe("seedInitialVariables (pipeline.ts)", () => {
		it("rejects invalid scopes and leaves Object.prototype untouched", () => {
			const lorebook: Lorebook = {
				id: "lb-1",
				name: "InitVars",
				entries: [
					{
						uid: "init-1",
						keys: [],
						secondaryKeys: [],
						comment: "[InitialVariables]",
						content: '{"polluted": "pwned"}',
						constant: true,
						selective: false,
						insertionOrder: 0,
						enabled: true,
					},
				],
			};

			expect(() =>
				seedInitialVariables({ lorebooks: [lorebook] }, makePlainScopedVariables(), {
					scope: "__proto__" as VariableScope,
				}),
			).toThrow(RangeError);
			expect(() =>
				seedInitialVariables({ lorebooks: [lorebook] }, makePlainScopedVariables(), {
					scope: "constructor" as VariableScope,
				}),
			).toThrow(RangeError);

			expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
		});
	});
});
