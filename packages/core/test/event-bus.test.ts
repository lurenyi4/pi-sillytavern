import { describe, expect, it } from "vitest";
import {
	createScopedVariables,
	EventBus,
	flattenScopedVariables,
	patchScopedVariables,
	resolveVariable,
} from "../src/index.ts";

describe("EventBus", () => {
	it("executes lifecycle hooks in priority order and supports async payload mutation", async () => {
		const bus = new EventBus();
		const order: string[] = [];

		bus.on(
			"BEFORE_PROMPT_BUILD",
			async (payload) => {
				order.push("low");
				payload.dynamicInjections.push({ content: "from-low", source: "plugin-low" });
			},
			{ priority: 1 },
		);

		bus.on(
			"BEFORE_PROMPT_BUILD",
			async (payload) => {
				order.push("high");
				payload.dynamicInjections.push({ content: "from-high", source: "plugin-high" });
			},
			{ priority: 10 },
		);

		const result = await bus.emit("BEFORE_PROMPT_BUILD", {
			sessionId: "s1",
			userInput: "Hi",
			variables: createScopedVariables(),
			dynamicInjections: [],
		});

		expect(order).toEqual(["high", "low"]);
		expect(result.dynamicInjections.map((d) => d.content)).toEqual(["from-high", "from-low"]);
	});

	it("supports once, unsubscribe, and listenerCount", async () => {
		const bus = new EventBus();
		let calls = 0;

		bus.once("GENERATION_STARTED", () => {
			calls++;
		});
		const unsub = bus.on("GENERATION_CHUNK", () => {
			calls++;
		});

		expect(bus.listenerCount()).toBe(2);

		await bus.emit("GENERATION_STARTED", {
			sessionId: "s1",
			provider: "deepseek",
			model: "deepseek-chat",
			timestamp: 1,
		});
		await bus.emit("GENERATION_STARTED", {
			sessionId: "s1",
			provider: "deepseek",
			model: "deepseek-chat",
			timestamp: 2,
		});
		expect(calls).toBe(1);
		expect(bus.listenerCount("GENERATION_STARTED")).toBe(0);

		await bus.emit("GENERATION_CHUNK", {
			sessionId: "s1",
			kind: "text",
			delta: "hi",
			accumulatedLength: 2,
		});
		expect(calls).toBe(2);

		unsub();
		expect(bus.listenerCount()).toBe(0);
	});
});

describe("ScopedVariables", () => {
	it("resolves variables with precedence message > chat > preset > character > global", () => {
		let vars = createScopedVariables({
			global: { mood: "neutral", world: "Eldoria" },
			character: { mood: "cheerful", hp: 100 },
			preset: { style: "cinematic" },
			chat: { mood: "tense", location: "dungeon" },
			message: { mood: "whispering" },
		});

		expect(resolveVariable(vars, "mood")).toBe("whispering");
		expect(resolveVariable(vars, "location")).toBe("dungeon");
		expect(resolveVariable(vars, "style")).toBe("cinematic");
		expect(resolveVariable(vars, "hp")).toBe(100);
		expect(resolveVariable(vars, "world")).toBe("Eldoria");
		expect(resolveVariable(vars, "missing")).toBeUndefined();

		vars = patchScopedVariables(vars, "chat", { location: "castle" });
		expect(flattenScopedVariables(vars)).toEqual({
			hp: 100,
			location: "castle",
			mood: "whispering",
			style: "cinematic",
			world: "Eldoria",
		});
	});
});
