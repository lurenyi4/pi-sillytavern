import type { TriggerScript } from "@pi-sillytavern/core";
import { describe, expect, it, vi } from "vitest";
import { type LuaEngine, LuaFactory } from "wasmoon";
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

	it("closes the WASM LuaEngine and avoids retaining it when dispose() is called while initUnlocked() is pending", async () => {
		const host = new InMemoryTriggerHost({ name: "InitDisposeHost" });
		const origCreateEngine = LuaFactory.prototype.createEngine;
		let resolveCreate!: (engine: LuaEngine) => void;
		let createEntered!: () => void;
		const createEnteredPromise = new Promise<void>((r) => {
			createEntered = r;
		});
		let createdEngine: LuaEngine | null = null;

		const spy = vi.spyOn(LuaFactory.prototype, "createEngine").mockImplementation(async function (
			this: LuaFactory,
			options,
		) {
			const realEngine = await origCreateEngine.call(this, options);
			createdEngine = realEngine;
			createEntered();
			return new Promise<LuaEngine>((resolve) => {
				resolveCreate = resolve;
			});
		});

		const engine = new RisuLuaEngine({ timeoutMs: 3000 });
		try {
			const initPromise = engine.init(host);
			await createEnteredPromise;

			// Dispose while initUnlocked() is still awaiting createEngine()
			engine.dispose();
			expect(engine.isDisposed).toBe(true);

			resolveCreate(createdEngine!);
			await expect(initPromise).rejects.toThrow(/disposed/i);

			expect(createdEngine).not.toBeNull();
			expect(createdEngine!.global.isClosed()).toBe(true);
			expect((engine as unknown as { engine: LuaEngine | null }).engine).toBeNull();
		} finally {
			spy.mockRestore();
			engine.dispose();
		}
	});

	it("closes the WASM LuaEngine when bootstrap fails inside initUnlocked()", async () => {
		const host = new InMemoryTriggerHost({ name: "BootstrapFailHost" });
		const origCreateEngine = LuaFactory.prototype.createEngine;
		let createdEngine: LuaEngine | null = null;

		const spy = vi.spyOn(LuaFactory.prototype, "createEngine").mockImplementation(async function (
			this: LuaFactory,
			options,
		) {
			const realEngine = await origCreateEngine.call(this, options);
			createdEngine = realEngine;
			const origLoadLibrary = realEngine.global.loadLibrary.bind(realEngine.global);
			let calls = 0;
			vi.spyOn(realEngine.global, "loadLibrary").mockImplementation((lib) => {
				calls += 1;
				if (calls === 2) {
					throw new Error("Simulated bootstrap failure");
				}
				return origLoadLibrary(lib);
			});
			return realEngine;
		});

		const engine = new RisuLuaEngine({ timeoutMs: 3000 });
		try {
			await expect(engine.init(host)).rejects.toThrow("Simulated bootstrap failure");
			expect(createdEngine).not.toBeNull();
			expect(createdEngine!.global.isClosed()).toBe(true);
			expect((engine as unknown as { engine: LuaEngine | null }).engine).toBeNull();
		} finally {
			spy.mockRestore();
			engine.dispose();
		}
	});

	it("defers WASM close on dispose() until an in-flight async host call settles without memory access out of bounds", async () => {
		const origCreateEngine = LuaFactory.prototype.createEngine;
		let createdEngine: LuaEngine | null = null;
		const spy = vi.spyOn(LuaFactory.prototype, "createEngine").mockImplementation(async function (
			this: LuaFactory,
			options,
		) {
			const realEngine = await origCreateEngine.call(this, options);
			createdEngine = realEngine;
			return realEngine;
		});

		let resolveAlert!: (value: string) => void;
		let alertEntered!: () => void;
		const alertEnteredPromise = new Promise<void>((r) => {
			alertEntered = r;
		});

		const host = new InMemoryTriggerHost({
			name: "InFlightHost",
			chatVars: { owner: "A" },
			onAlertInput: async () => {
				alertEntered();
				return new Promise<string>((resolve) => {
					resolveAlert = resolve;
				});
			},
		});

		const engine = new RisuLuaEngine({ timeoutMs: 3000, triggerId: "inflight-dispose" });
		try {
			await engine.loadScript(
				`
				function onButtonClick(id, tag)
					local before = getChatVar(id, "owner")
					local reply = await(alertInput(id, tostring(tag)))
					local after = getChatVar(id, "owner")
					return before .. "->" .. after .. ":" .. tostring(reply)
				end
				`,
				host,
			);

			const inFlight = engine.callLifecycle("onButtonClick", host, "active");
			const queued = engine.callLifecycle("onButtonClick", host, "queued");

			await alertEnteredPromise;

			// Dispose while WASM coroutine is suspended awaiting alertInput
			engine.dispose();
			expect(engine.isDisposed).toBe(true);
			expect(createdEngine).not.toBeNull();
			expect(createdEngine!.global.isClosed()).toBe(false);

			// Resume the host promise — WASM must resume cleanly without memory access out of bounds
			resolveAlert("RESUMED");
			await expect(inFlight).resolves.toBe("A->A:RESUMED");

			// After the active operation settles, WASM VM is closed and queued calls fail closed
			expect(createdEngine!.global.isClosed()).toBe(true);
			await expect(queued).rejects.toThrow(/disposed/i);
		} finally {
			spy.mockRestore();
			engine.dispose();
		}
	});

	it("disposes in-flight LuaEngine, keeps luaEngines empty, and identity-guards loadingLuaEngines when TriggerEngine.dispose() races with getOrLoadLuaEngine()", async () => {
		const origCreateEngine = LuaFactory.prototype.createEngine;
		let createdEngine: LuaEngine | null = null;
		const spy = vi.spyOn(LuaFactory.prototype, "createEngine").mockImplementation(async function (
			this: LuaFactory,
			options,
		) {
			const realEngine = await origCreateEngine.call(this, options);
			createdEngine = realEngine;
			return realEngine;
		});

		let resolveTopLevel!: (value: string) => void;
		let topLevelEntered!: () => void;
		const topLevelEnteredPromise = new Promise<void>((r) => {
			topLevelEntered = r;
		});

		const host = new InMemoryTriggerHost({
			name: "TriggerDisposeHost",
			onAlertInput: async () => {
				topLevelEntered();
				return new Promise<string>((resolve) => {
					resolveTopLevel = resolve;
				});
			},
		});

		const scripts: TriggerScript[] = [
			{
				comment: "SlowLoadLua",
				type: "manual",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
						local _boot = await(alertInput("boot", "loading"))
						function onButtonClick(id)
							return "ok"
						end
						`,
					},
				],
			},
		];

		const triggerEngine = new TriggerEngine({ luaTimeoutMs: 3000 });
		try {
			const loadPromise = triggerEngine.ensureLuaScriptsLoaded(scripts, host);
			await topLevelEnteredPromise;

			const internals = triggerEngine as unknown as {
				luaEngines: Map<string, RisuLuaEngine>;
				loadingLuaEngines: Map<string, Promise<RisuLuaEngine>>;
			};
			expect(internals.loadingLuaEngines.size).toBe(1);
			const [loadingKey] = Array.from(internals.loadingLuaEngines.keys());

			// Dispose TriggerEngine while getOrLoadLuaEngine() is awaiting engine.loadScript()
			triggerEngine.dispose();
			expect(triggerEngine.isDisposed).toBe(true);
			expect(internals.luaEngines.size).toBe(0);
			expect(internals.loadingLuaEngines.size).toBe(0);

			// Insert a sentinel entry at the same key to verify finally() identity-guards deletion
			const sentinelPromise = Promise.resolve({} as RisuLuaEngine);
			internals.loadingLuaEngines.set(loadingKey, sentinelPromise);

			// Let top-level script finish; must not crash WASM, must dispose engine, must not insert into luaEngines
			resolveTopLevel("DONE");
			await expect(loadPromise).rejects.toThrow(/disposed/i);

			expect(createdEngine).not.toBeNull();
			expect(createdEngine!.global.isClosed()).toBe(true);
			expect(internals.luaEngines.size).toBe(0);
			expect(internals.loadingLuaEngines.get(loadingKey)).toBe(sentinelPromise);
			internals.loadingLuaEngines.delete(loadingKey);
		} finally {
			spy.mockRestore();
			triggerEngine.dispose();
		}
	});
});
