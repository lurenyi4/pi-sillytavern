import type { TriggerScript } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { InMemoryTriggerHost, RisuLuaEngine, TriggerEngine } from "../src/index.ts";

describe("RisuLuaEngine & TriggerEngine per-engine async mutex concurrency", () => {
	it("serializes overlapping async callLifecycle and runEditHooks calls without clobbering currentHost or globals", async () => {
		const hostA = new InMemoryTriggerHost({
			name: "HostA",
			chatVars: { owner: "A" },
			onAlertInput: async (prompt) => {
				await new Promise((r) => setTimeout(r, 40));
				return `INPUT-A:${prompt}`;
			},
		});
		const hostB = new InMemoryTriggerHost({
			name: "HostB",
			chatVars: { owner: "B" },
			onAlertInput: async (prompt) => {
				await new Promise((r) => setTimeout(r, 10));
				return `INPUT-B:${prompt}`;
			},
		});

		const engine = new RisuLuaEngine({ timeoutMs: 3000, triggerId: "mutex-test" });
		try {
			await engine.loadScript(
				`
				function onButtonClick(id, tag)
					local before = getChatVar(id, "owner")
					local reply = await(alertInput(id, tostring(tag)))
					local after = getChatVar(id, "owner")
					setChatVar(id, "result", before .. "->" .. after .. ":" .. tostring(reply))
					return before .. "->" .. after
				end

				listenEdit("editDisplay", function(id, text)
					local before = getChatVar(id, "owner")
					local reply = await(alertInput(id, text))
					local after = getChatVar(id, "owner")
					return before .. "|" .. after .. "|" .. tostring(reply)
				end)
				`,
				hostA,
			);

			// Fire overlapping calls with different hosts concurrently
			const [resA, resB, editA, editB] = await Promise.all([
				engine.callLifecycle("onButtonClick", hostA, "callA"),
				engine.callLifecycle("onButtonClick", hostB, "callB"),
				engine.runEditHooks("editDisplay", "textA", hostA),
				engine.runEditHooks("editDisplay", "textB", hostB),
			]);

			expect(resA).toBe("A->A");
			expect(resB).toBe("B->B");
			expect(hostA.getChatVar("result")).toBe("A->A:INPUT-A:callA");
			expect(hostB.getChatVar("result")).toBe("B->B:INPUT-B:callB");
			expect(editA).toBe("A|A|INPUT-A:textA");
			expect(editB).toBe("B|B|INPUT-B:textB");
		} finally {
			engine.dispose();
		}
	});

	it("serializes concurrent TriggerEngine.runTriggers and runEditHooks on the same cached script without cross-contaminating logs or hosts", async () => {
		const triggerEngine = new TriggerEngine({ luaTimeoutMs: 3000 });
		const scripts: TriggerScript[] = [
			{
				comment: "ConcurrentLua",
				type: "manual",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
						function onButtonClick(id, tag)
							local owner = getChatVar(id, "owner")
							local reply = await(alertInput(id, tostring(tag)))
							local ownerAfter = getChatVar(id, "owner")
							log(owner .. ":" .. ownerAfter .. ":" .. tostring(reply))
							setChatVar(id, "done", owner .. ":" .. ownerAfter)
						end

						listenEdit("editOutput", function(id, text)
							local owner = getChatVar(id, "owner")
							local reply = await(alertInput(id, text))
							local ownerAfter = getChatVar(id, "owner")
							return owner .. ":" .. ownerAfter .. ":" .. tostring(reply)
						end)
						`,
					},
				],
			},
		];

		const host1 = new InMemoryTriggerHost({
			name: "H1",
			chatVars: { owner: "H1" },
			onAlertInput: async (p) => {
				await new Promise((r) => setTimeout(r, 35));
				return `R1(${p})`;
			},
		});
		const host2 = new InMemoryTriggerHost({
			name: "H2",
			chatVars: { owner: "H2" },
			onAlertInput: async (p) => {
				await new Promise((r) => setTimeout(r, 10));
				return `R2(${p})`;
			},
		});

		try {
			const [run1, run2, edit1, edit2] = await Promise.all([
				triggerEngine.runTriggers("manual", scripts, host1, { triggerName: "ConcurrentLua", data: "one" }),
				triggerEngine.runTriggers("manual", scripts, host2, { triggerName: "ConcurrentLua", data: "two" }),
				triggerEngine.runEditHooks("editOutput", "m1", scripts, host1),
				triggerEngine.runEditHooks("editOutput", "m2", scripts, host2),
			]);

			expect(host1.getChatVar("done")).toBe("H1:H1");
			expect(host2.getChatVar("done")).toBe("H2:H2");
			expect(run1.logs).toEqual(["H1:H1:R1(one)"]);
			expect(run2.logs).toEqual(["H2:H2:R2(two)"]);
			expect(edit1.text).toBe("H1:H1:R1(m1)");
			expect(edit2.text).toBe("H2:H2:R2(m2)");
		} finally {
			triggerEngine.dispose();
		}
	});
});
