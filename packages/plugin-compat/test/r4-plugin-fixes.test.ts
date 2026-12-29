import {
	type CharacterCard,
	type ChatSession,
	createScopedVariables,
	EventBus,
	type Lorebook,
} from "@pi-sillytavern/core";
import type { PromptMessage } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it } from "vitest";
import {
	applyInjectDirectives,
	evaluateEjs,
	IframeRpcHost,
	InMemoryTavernHost,
	PromptTemplatePlugin,
	parseInjectDirectives,
	TavernHelper,
} from "../src/index.ts";

describe("Part B — Plugin-Compat R4 Audit Fixes & TavernHelper Original-Turn Lookup", () => {
	it("P1 #4: enforces MAX_SANDBOX_ARRAY_LENGTH on arr.length = N and numeric index writes", async () => {
		await expect(evaluateEjs("<% const a = []; a.length = 50000; %>")).rejects.toThrow(/maximum sandbox limit/i);
		await expect(evaluateEjs("<% const a = []; a[50000] = 1; %>")).rejects.toThrow(/maximum sandbox limit/i);
		const ok = await evaluateEjs("<% const a = []; a.length = 5; a[4] = 42; %><%= a[4] %>");
		expect(ok.output).toBe("42");
	});

	it("P2 #10: executes finally block even when catch parameter destructuring throws (sync & async)", async () => {
		const syncRes = await evaluateEjs(
			'<% let ran = false; let errMsg = ""; try { try { throw null; } catch ({ missing }) { ran = false; } finally { ran = true; } } catch (e) { errMsg = e.message; } %><%= ran %>:<%= errMsg.length > 0 %>',
		);
		expect(syncRes.output).toBe("true:true");

		const asyncRes = await evaluateEjs(
			'<% let ran = false; let errMsg = ""; try { try { await Promise.resolve(); throw null; } catch ({ missing }) { ran = false; } finally { ran = true; } } catch (e) { errMsg = e.message; } %><%= ran %>:<%= errMsg.length > 0 %>',
		);
		expect(asyncRes.output).toBe("true:true");
	});

	it("P1 #5 & P2 #14: forces tier 2 on fallback @INJECT and honors depth for pos=in_chat", async () => {
		const blocks: PromptMessage[] = [
			{ role: "system", content: "Static sys", tier: 0, source: "character.systemPrompt" },
			{ role: "user", content: "Turn 1", tier: 1, source: "history" },
			{ role: "assistant", content: "Turn 2", tier: 1, source: "history" },
			{ role: "user", content: "Turn 3", tier: 1, source: "history" },
		];

		// Fallback unmatched target with tier=0 must be forced to Tier 2 with warning
		const parsedFallback = parseInjectDirectives(
			"@INJECT pos=before target=nonexistent tier=0\nInjected fallback\n@END_INJECT",
		);
		const fallbackApplied = applyInjectDirectives(blocks, parsedFallback.directives);
		expect(fallbackApplied.fallbackTier2Injections).toHaveLength(1);
		expect(fallbackApplied.fallbackTier2Injections[0].tier).toBe(2);
		expect(fallbackApplied.warnings.some((w) => w.includes("forced to Tier 2"))).toBe(true);

		// pos=in_chat with depth=2 must splice 2 messages before the end of Tier 1 history and emit cache warning
		const parsedDepth = parseInjectDirectives("@INJECT pos=in_chat depth=2 role=system\nDepth 2 note\n@END_INJECT");
		const depthApplied = applyInjectDirectives(blocks, parsedDepth.directives);
		expect(depthApplied.fallbackTier2Injections).toHaveLength(0);
		expect(depthApplied.warnings.some((w) => w.includes("depth=2"))).toBe(true);
		const tier1Contents = depthApplied.blocks.filter((b) => b.tier === 1).map((b) => b.content);
		expect(tier1Contents).toEqual(["Turn 1", "Depth 2 note", "Turn 2", "Turn 3"]);

		// End-to-end through PromptTemplatePlugin.compileWithTemplates: unmatched tier=0 never pollutes Tier 0
		const char: CharacterCard = {
			id: "c1",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Aria",
			description: "Archivist",
			personality: "",
			scenario: "",
			firstMes: "",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Sys",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "t",
			characterVersion: "1",
			extensions: {},
		};
		const lorebook: Lorebook = {
			id: "lb1",
			name: "InjectTest",
			entries: [
				{
					uid: "e1",
					keys: ["hello"],
					secondaryKeys: [],
					comment: "Inject",
					content: "@INJECT pos=in_chat tier=0\nForced tail\n@END_INJECT",
					constant: true,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};
		const plugin = new PromptTemplatePlugin();
		const compiled = await plugin.compileWithTemplates({
			character: char,
			lorebooks: [lorebook],
			history: [],
			userInput: "hello",
		});
		expect(compiled.tier0.blocks.some((b) => b.content.includes("Forced tail"))).toBe(false);
		expect(compiled.tier2.blocks.some((b) => b.content.includes("Forced tail"))).toBe(true);
	});

	it("P1 #6 & P2 #13: prevents silent static-scope nested mutation, tracks chat nested mutation, and supports delete variables.key", async () => {
		const variables = createScopedVariables({
			global: { cfg: { theme: "dark" } },
			character: { profile: { rank: 1 } },
			preset: { tuning: { mode: "fast" } },
			chat: { stats: { hp: 100 }, temp: "remove-me" },
		});

		// Attempting to mutate nested objects from static scopes via variables proxy or getvar() must NOT corrupt static scopes
		const staticRes = await evaluateEjs(
			'<% variables.cfg.theme = "corrupted"; getvar("profile", { scope: "character" }).rank = 999; getvar("tuning", { scope: "preset" }).mode = "broken"; %><%= variables.cfg.theme %>',
			{ variables },
		);
		expect(variables.global.cfg).toEqual({ theme: "dark" });
		expect(variables.character.profile).toEqual({ rank: 1 });
		expect(variables.preset.tuning).toEqual({ mode: "fast" });
		expect(staticRes.output).toBe("dark");

		// Nested mutation on mutable chat scope works AND records mutatedScopes & usedDynamicFeatures
		const chatNestedRes = await evaluateEjs("<% variables.stats.hp = 55; %><%= variables.stats.hp %>", { variables });
		expect(chatNestedRes.output).toBe("55");
		expect((variables.chat.stats as { hp: number }).hp).toBe(55);
		expect(chatNestedRes.mutatedScopes).toContain("chat");
		expect(chatNestedRes.usedDynamicFeatures).toBe(true);

		// deleteProperty trap on variablesProxy deletes chat key and records mutatedScopes
		const delRes = await evaluateEjs("<% delete variables.temp; %><%= variables.temp === undefined %>", { variables });
		expect(delRes.output).toBe("true");
		expect("temp" in variables.chat).toBe(false);
		expect(delRes.mutatedScopes).toContain("chat");
		expect(delRes.usedDynamicFeatures).toBe(true);
	});

	it("Part A #3: TavernHelper & IframeRpcHost expose getOriginalTurn and lookupOriginalTurns", async () => {
		const session: ChatSession = {
			id: "s-orig",
			characterId: "c1",
			createdAt: 1000,
			updatedAt: 2000,
			variables: {},
			messages: [
				{
					id: "m0",
					role: "assistant",
					name: "Aria",
					content: "Opening turn verbatim",
					swipes: [{ id: "sw0", content: "Opening turn verbatim", createdAt: 1000 }],
					swipeId: 0,
					createdAt: 1000,
				},
				{
					id: "m1",
					role: "user",
					name: "User",
					content: "Secret cipher: OBSIDIAN_42",
					swipes: [{ id: "sw1", content: "Secret cipher: OBSIDIAN_42", createdAt: 1500 }],
					swipeId: 0,
					createdAt: 1500,
				},
			],
		};

		const host = new InMemoryTavernHost({
			session,
			eventBus: new EventBus(),
		});
		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper);

		const turn1 = helper.getOriginalTurn(1);
		expect(turn1?.messageId).toBe("m1");
		expect(turn1?.turnNumber).toBe(2);
		expect(turn1?.content).toBe("Secret cipher: OBSIDIAN_42");
		expect(helper.getOriginalTurn(99)).toBeNull();

		const found = helper.lookupOriginalTurns({ q: "obsidian_42" });
		expect(found).toHaveLength(1);
		expect(found[0].index).toBe(1);

		// Verify RPC allowlist permits both methods
		const rpcResp = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "rpc-orig-1", method: "getOriginalTurn", args: [1] },
			{ postMessage() {} },
		);
		expect(rpcResp?.error).toBeUndefined();
		const turnResult = rpcResp?.result as { messageId: string } | undefined;
		expect(turnResult?.messageId).toBe("m1");

		const rpcLookupResp = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "rpc-orig-2", method: "lookupOriginalTurns", args: [{ from: 0, to: 1, q: "opening" }] },
			{ postMessage() {} },
		);
		expect(rpcLookupResp?.error).toBeUndefined();
		const lookupResult = rpcLookupResp?.result as Array<{ messageId: string }> | undefined;
		expect(lookupResult?.[0]?.messageId).toBe("m0");
	});
});
