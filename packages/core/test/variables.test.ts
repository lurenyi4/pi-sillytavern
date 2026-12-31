import { describe, expect, it } from "vitest";
import {
	assertValidVariableScope,
	createScopedVariables,
	isVariableScope,
	patchScopedVariables,
	VARIABLE_SCOPE_ORDER,
	type VariableScope,
} from "../src/index.ts";

describe("variable scope validation and null-prototype container", () => {
	it("accepts all canonical variable scopes", () => {
		for (const scope of VARIABLE_SCOPE_ORDER) {
			expect(isVariableScope(scope)).toBe(true);
			expect(assertValidVariableScope(scope)).toBe(scope);
		}
	});

	it("rejects prototype-chain keys and invalid scopes", () => {
		const invalidValues: unknown[] = [
			"__proto__",
			"constructor",
			"prototype",
			"toString",
			"valueOf",
			"hasOwnProperty",
			"",
			"unknown",
			null,
			undefined,
			123,
			{},
			{
				toString() {
					return "chat";
				},
			},
			Symbol("chat"),
		];

		for (const value of invalidValues) {
			expect(isVariableScope(value)).toBe(false);
			expect(() => assertValidVariableScope(value)).toThrow(RangeError);
		}
	});

	it("backs createScopedVariables with a null-prototype container", () => {
		const vars = createScopedVariables({ chat: { hp: 100 } });
		expect(Object.getPrototypeOf(vars)).toBeNull();
		expect("__proto__" in vars).toBe(false);
		expect("constructor" in vars).toBe(false);
		expect("toString" in vars).toBe(false);
		const protoKey = "__proto__";
		expect((vars as unknown as Record<string, unknown>)[protoKey]).toBeUndefined();
		expect(vars.chat.hp).toBe(100);
	});

	it("validates scope in patchScopedVariables and preserves null-prototype container", () => {
		const vars = createScopedVariables({ chat: { hp: 50 } });
		const patched = patchScopedVariables(vars, "chat", { mp: 20 });
		expect(Object.getPrototypeOf(patched)).toBeNull();
		expect(patched.chat).toEqual({ hp: 50, mp: 20 });

		expect(() => patchScopedVariables(vars, "__proto__" as VariableScope, { polluted: "pwned" })).toThrow(RangeError);
		expect(() => patchScopedVariables(vars, "constructor" as VariableScope, { polluted: "pwned" })).toThrow(RangeError);
		expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
	});
});
