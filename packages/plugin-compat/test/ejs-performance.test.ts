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
});
