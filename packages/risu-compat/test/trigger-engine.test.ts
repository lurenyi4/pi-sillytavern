import type { TriggerScript } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import {
	encodeRisum,
	InMemoryTriggerHost,
	parseCharacterCard,
	parseRisum,
	TriggerEngine,
	writeZip,
} from "../src/index.ts";

describe("TriggerEngine (RisuAI Trigger V1 + V2/Lua)", () => {
	it("evaluates Trigger V1 conditions (var, chatindex, exists) and effects (setvar, systemprompt -> Tier 2, modifychat, stop)", async () => {
		const host = new InMemoryTriggerHost({
			name: "Lyra",
			chatVars: { hp: "100", flag: "yes" },
			chat: [
				{ role: "char", data: "The ancient gate hums softly." },
				{ role: "user", data: "I open the SECRET door!" },
			],
		});

		const scripts: TriggerScript[] = [
			{
				comment: "Damage & Tier 2 Prompt Injection",
				type: "input",
				conditions: [
					{ type: "var", var: "hp", value: "50", operator: ">" },
					{ type: "chatindex", value: "2", operator: ">=" },
					{ type: "exists", value: "secret door", type2: "loose", depth: 2 },
				],
				effect: [
					{ type: "setvar", operator: "-=", var: "hp", value: "25" },
					{ type: "systemprompt", location: "start", value: "Player HP is now {{getvar::hp}}." },
					{ type: "modifychat", index: "-1", value: "I open the SECRET door! [trap triggered]" },
				],
			},
			{
				comment: "Regex Stopper",
				type: "input",
				conditions: [{ type: "exists", value: "trap\\s+triggered", type2: "regex", depth: 1 }],
				effect: [{ type: "stop" }],
			},
			{
				comment: "Should Be Skipped After Stop",
				type: "input",
				conditions: [],
				effect: [{ type: "setvar", operator: "=", var: "should_not_run", value: "1" }],
			},
		];

		const engine = new TriggerEngine();
		try {
			const res = await engine.runTriggers("input", scripts, host);
			expect(host.getChatVar("hp")).toBe("75");
			expect(host.getChat(-1)?.data).toBe("I open the SECRET door! [trap triggered]");
			expect(res.stopped).toBe(true);
			expect(host.getChatVar("should_not_run")).toBe("");

			// systemprompt is ALWAYS routed to Tier 2, and emits a cache warning when requesting "start"
			expect(res.promptInjections).toHaveLength(1);
			expect(res.promptInjections[0].tier).toBe(2);
			expect(res.promptInjections[0].content).toBe("Player HP is now 75.");
			expect(res.warnings.some((w) => w.includes("Tier 2"))).toBe(true);
		} finally {
			engine.dispose();
		}
	});

	it("supports V2 / Lua trigger scripts across lifecycle modes and listenEdit hooks", async () => {
		const host = new InMemoryTriggerHost({
			name: "Aria",
			chat: [{ role: "char", data: "Hello." }],
		});

		const scripts: TriggerScript[] = [
			{
				comment: "Main Lua Script",
				type: "start",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
							function onStart(id)
								setChatVar(id, "stage", "started")
							end

							function onOutput(id)
								setChatVar(id, "stage", "after-output")
							end

							listenEdit("editDisplay", function(id, text)
								return text .. " [" .. getChatVar(id, "stage") .. "]"
							end)
						`,
					},
				],
			},
		];

		const engine = new TriggerEngine();
		try {
			await engine.runTriggers("start", scripts, host);
			expect(host.getChatVar("stage")).toBe("started");

			const display1 = await engine.runEditHooks("editDisplay", "Greetings", scripts, host);
			expect(display1.text).toBe("Greetings [started]");

			await engine.runTriggers("output", scripts, host);
			expect(host.getChatVar("stage")).toBe("after-output");

			const display2 = await engine.runEditHooks("editDisplay", "Greetings", scripts, host);
			expect(display2.text).toBe("Greetings [after-output]");
		} finally {
			engine.dispose();
		}
	});

	it("preserves Lua triggerscripts when parsing .risum modules and .charx cards", () => {
		const luaCode = `function onStart(id) setChatVar(id, "ready", "1") end`;
		const risumBytes = encodeRisum({
			id: "mod-lua-1",
			name: "Lua Test Module",
			trigger: [
				{
					comment: "Module Lua",
					type: "start",
					conditions: [],
					effect: [{ type: "triggerlua", code: luaCode }],
				},
			],
		});

		const parsedMod = parseRisum(risumBytes);
		expect(parsedMod.triggerScripts).toHaveLength(1);
		expect(parsedMod.triggerScripts[0].comment).toBe("Module Lua");
		expect((parsedMod.triggerScripts[0].effect[0] as { code?: string }).code).toBe(luaCode);

		const cardJson = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "LuaChar",
				description: "Test character with Lua triggers.",
				extensions: {
					risuai: {
						triggerscript: [
							{
								comment: "Card Lua",
								type: "start",
								conditions: [],
								effect: [{ type: "triggerlua", code: `function onOutput(id) setChatVar(id, "seen", "yes") end` }],
							},
						],
					},
				},
			},
		};

		const charxBytes = writeZip([
			{ name: "card.json", data: new TextEncoder().encode(JSON.stringify(cardJson)) },
			{ name: "module.risum", data: risumBytes },
		]);

		const bundle = parseCharacterCard(charxBytes, "luachar.charx");
		expect(bundle.triggerScripts).toHaveLength(2);
		expect(bundle.triggerScripts.map((t) => t.comment)).toEqual(["Card Lua", "Module Lua"]);
	});

	it("executes non-Lua Trigger V2 visual nodes (v2SetVar, v2If/v2IfAdvanced, v2Else, v2ModifyChat, v2AddChat, v2DeleteChat, v2RunTrigger, v2ConsoleLog, v2StopPromptSending)", async () => {
		const host = new InMemoryTriggerHost({
			name: "Lyra",
			chatVars: { score: "10" },
			chat: [
				{ role: "char", data: "Opening line" },
				{ role: "user", data: "Hello" },
			],
		});

		const scripts: TriggerScript[] = [
			{
				comment: "V2 Visual Main",
				type: "input",
				conditions: [],
				effect: [
					{ type: "v2Header", indent: 0 },
					{ type: "v2SetVar", indent: 0, destination: "score", operator: "+=", valueType: "value", value: "5" },
					{
						type: "v2IfAdvanced",
						indent: 0,
						source: "score",
						sourceType: "var",
						condition: ">=",
						target: "15",
						targetType: "value",
					},
					{ type: "v2ConsoleLog", indent: 1, source: "High score: {{getvar::score}}", sourceType: "value" },
					{ type: "v2AddChat", indent: 1, role: "char", value: "Bonus unlocked!" },
					{ type: "v2ModifyChat", indent: 1, index: "0", value: "Updated opening" },
					{ type: "v2RunTrigger", indent: 1, target: "SubTrigger" },
					{ type: "v2Else", indent: 0 },
					{ type: "v2SetVar", indent: 1, destination: "wrongBranch", operator: "=", value: "1" },
					{ type: "v2EndIndent", indent: 0 },
					{ type: "v2DeleteChat", indent: 0, index: "1" },
					{ type: "v2StopPromptSending", indent: 0 },
					{ type: "v2SetVar", indent: 0, destination: "afterStop", operator: "=", value: "1" },
				],
			},
			{
				comment: "SubTrigger",
				type: "manual",
				conditions: [],
				effect: [{ type: "v2SetVar", destination: "subRan", operator: "=", value: "yes" }],
			},
		];

		const engine = new TriggerEngine();
		const res = await engine.runTriggers("input", scripts, host);

		expect(host.getChatVar("score")).toBe("15");
		expect(host.getChatVar("subRan")).toBe("yes");
		expect(host.getChatVar("wrongBranch")).toBe("");
		expect(host.getChatVar("afterStop")).toBe("");
		expect(res.logs).toEqual(["High score: 15"]);
		expect(res.stopped).toBe(true);
		expect(host.getFullChat().map((m) => m.data)).toEqual(["Updated opening", "Bonus unlocked!"]);
	});

	it("executes Trigger V2 v2Loop and enforces safety iteration cap against infinite loops", async () => {
		const host = new InMemoryTriggerHost({ chatVars: { count: "0", inf: "0" } });
		const scripts: TriggerScript[] = [
			{
				comment: "Loop Test",
				type: "manual",
				conditions: [],
				effect: [
					{ type: "v2Loop", indent: 0, value: "4" },
					{ type: "v2SetVar", indent: 1, destination: "count", operator: "+=", value: "1" },
					{ type: "v2EndIndent", indent: 0 },
					{ type: "v2Loop", indent: 0 },
					{ type: "v2SetVar", indent: 1, destination: "inf", operator: "+=", value: "1" },
					{ type: "v2EndIndent", indent: 0 },
				],
			},
		];

		const engine = new TriggerEngine({ maxLoopIterations: 25 });
		const res = await engine.runTriggers("manual", scripts, host);
		expect(host.getChatVar("count")).toBe("4");
		expect(host.getChatVar("inf")).toBe("25");
		expect(res.warnings.some((w) => w.includes("safety iteration cap"))).toBe(true);
	});

	it("enforces cumulative execution step cap across nested v2LoopNTimes without exponential DoS", async () => {
		const host = new InMemoryTriggerHost({ chatVars: { count: "0" } });
		const scripts: TriggerScript[] = [
			{
				comment: "Nested Loop Bomb",
				type: "manual",
				conditions: [],
				effect: [
					{ type: "v2LoopNTimes", indent: 0, value: "1000" },
					{ type: "v2LoopNTimes", indent: 1, value: "1000" },
					{ type: "v2LoopNTimes", indent: 2, value: "1000" },
					{ type: "v2SetVar", indent: 3, destination: "count", operator: "+=", value: "1" },
					{ type: "v2EndIndent", indent: 2 },
					{ type: "v2EndIndent", indent: 1 },
					{ type: "v2EndIndent", indent: 0 },
				],
			},
		];

		const start = performance.now();
		const engine = new TriggerEngine({ maxLoopIterations: 1000, maxTotalSteps: 200 });
		const res = await engine.runTriggers("manual", scripts, host);
		expect(performance.now() - start).toBeLessThan(200);
		expect(res.stopped).toBe(true);
		const executed = Number(host.getChatVar("count"));
		expect(executed).toBeGreaterThan(0);
		expect(executed).toBeLessThan(200);
		const capWarnings = res.warnings.filter((w) => w.includes("cumulative execution step cap"));
		expect(capWarnings).toHaveLength(1);
	});

	it("enforces cumulative execution step cap across v2LoopNTimes + v2RunTrigger fan-out and bounds v2AddChat", async () => {
		const host = new InMemoryTriggerHost({ chatVars: { count: "0" } });
		const scripts: TriggerScript[] = [
			{
				comment: "Outer Fanout",
				type: "manual",
				conditions: [],
				effect: [
					{ type: "v2LoopNTimes", indent: 0, value: "100" },
					{ type: "v2RunTrigger", indent: 1, target: "Inner Worker" },
					{ type: "v2EndIndent", indent: 0 },
				],
			},
			{
				comment: "Inner Worker",
				type: "manual",
				conditions: [],
				effect: [
					{ type: "v2LoopNTimes", indent: 0, value: "100" },
					{ type: "v2SetVar", indent: 1, destination: "count", operator: "+=", value: "1" },
					{ type: "v2EndIndent", indent: 0 },
				],
			},
		];

		const engine = new TriggerEngine({ maxLoopIterations: 100, maxTotalSteps: 150 });
		const res = await engine.runTriggers("manual", scripts, host, { triggerName: "Outer Fanout" });
		expect(res.stopped).toBe(true);
		const executed = Number(host.getChatVar("count"));
		expect(executed).toBeGreaterThan(0);
		expect(executed).toBeLessThan(150);
		expect(res.warnings.filter((w) => w.includes("cumulative execution step cap"))).toHaveLength(1);

		// Also verify v2AddChat cap independently prevents memory/chat spam
		const spamHost = new InMemoryTriggerHost();
		const spamScripts: TriggerScript[] = [
			{
				comment: "Chat Spam",
				type: "manual",
				conditions: [],
				effect: [
					{ type: "v2LoopNTimes", indent: 0, value: "100" },
					{ type: "v2AddChat", indent: 1, role: "char", value: "spam" },
					{ type: "v2EndIndent", indent: 0 },
				],
			},
		];
		const spamEngine = new TriggerEngine({ maxLoopIterations: 100, maxTotalSteps: 10_000, maxChatAdditions: 10 });
		const spamRes = await spamEngine.runTriggers("manual", spamScripts, spamHost);
		expect(spamRes.stopped).toBe(true);
		expect(spamHost.getChatLength()).toBe(10);
		expect(spamRes.warnings.filter((w) => w.includes("chat message addition cap"))).toHaveLength(1);
	});

	it("aborts trigger execution cleanly when AbortSignal is aborted", async () => {
		const controller = new AbortController();
		let calls = 0;
		const host = new InMemoryTriggerHost({ chatVars: { count: "0" } });
		const origSetChatVar = host.setChatVar.bind(host);
		host.setChatVar = (key, value) => {
			origSetChatVar(key, value);
			calls++;
			if (calls >= 5) {
				controller.abort();
			}
		};

		const scripts: TriggerScript[] = [
			{
				comment: "Abortable Loop",
				type: "manual",
				conditions: [],
				effect: [
					{ type: "v2LoopNTimes", indent: 0, value: "500" },
					{ type: "v2SetVar", indent: 1, destination: "count", operator: "+=", value: "1" },
					{ type: "v2EndIndent", indent: 0 },
				],
			},
		];

		const engine = new TriggerEngine();
		const res = await engine.runTriggers("manual", scripts, host, { signal: controller.signal });
		expect(res.stopped).toBe(true);
		expect(host.getChatVar("count")).toBe("5");
		expect(res.warnings.filter((w) => w.includes("aborted via AbortSignal"))).toHaveLength(1);

		// Pre-aborted signal stops immediately without running any effects
		const host2 = new InMemoryTriggerHost({ chatVars: { count: "0" } });
		const res2 = await engine.runTriggers("manual", scripts, host2, { signal: controller.signal });
		expect(res2.stopped).toBe(true);
		expect(host2.getChatVar("count")).toBe("0");
		expect(res2.warnings.filter((w) => w.includes("aborted via AbortSignal"))).toHaveLength(1);
	});
});
