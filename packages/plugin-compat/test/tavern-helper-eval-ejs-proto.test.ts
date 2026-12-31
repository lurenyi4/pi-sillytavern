import type { ScopedVariables } from "@pi-sillytavern/core";
import { describe, expect, it, vi } from "vitest";

const capturedVariables: Array<ScopedVariables | undefined> = [];

vi.mock("../src/prompt-template/ejs-engine.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/prompt-template/ejs-engine.ts")>();
	return {
		...actual,
		evaluateEjs: vi.fn((template, context) => {
			capturedVariables.push(context.variables);
			return actual.evaluateEjs(template, context);
		}),
	};
});

import { InMemoryTavernHost, TavernHelper } from "../src/index.ts";

describe("TavernHelper.evalEjsTemplate null-prototype ScopedVariables invariant", () => {
	it("passes a null-prototype ScopedVariables container when currentMessageIdOverride is set", async () => {
		capturedVariables.length = 0;
		const host = new InMemoryTavernHost({
			session: {
				id: "chat-ejs-proto",
				characterId: "char-1",
				createdAt: 1,
				updatedAt: 1,
				messages: [
					{
						id: "m0",
						role: "assistant",
						content: "Turn 0",
						swipes: [{ id: "s0", content: "Turn 0", createdAt: 1, variables: { hp: 77 } }],
						swipeId: 0,
						variables: { hp: 77 },
						createdAt: 1,
					},
					{
						id: "m1",
						role: "assistant",
						content: "Turn 1",
						swipes: [{ id: "s1", content: "Turn 1", createdAt: 2, variables: { hp: 12 } }],
						swipeId: 0,
						variables: { hp: 12 },
						createdAt: 2,
					},
				],
				variables: { gold: 50 },
			},
		});
		const helper = new TavernHelper(host);
		helper.setCurrentMessageId(0);

		const output = await helper.evalEjsTemplate(
			"HP=<%= getvar('hp', { scope: 'message' }) %> GOLD=<%= getvar('gold') %>",
		);
		expect(output).toBe("HP=77 GOLD=50");
		expect(capturedVariables).toHaveLength(1);
		const scopedVars = capturedVariables[0];
		expect(scopedVars).toBeDefined();
		expect(Object.getPrototypeOf(scopedVars)).toBeNull();
		expect(scopedVars?.message).toEqual({ hp: 77 });
		expect(scopedVars?.chat).toEqual({ gold: 50 });

		helper.dispose();
	});
});
