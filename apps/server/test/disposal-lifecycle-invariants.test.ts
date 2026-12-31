import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CharacterCard, TriggerScript } from "@pi-sillytavern/core";
import { afterEach, describe, expect, it } from "vitest";
import { ChatOrchestrator, FileDataStore, type GenerateSseEvent } from "../src/index.ts";

describe("ChatOrchestrator disposal & lifecycle invariants (Round 5)", () => {
	const tempDirs: string[] = [];

	async function createTempOrchestrator() {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-st-disposal-inv-"));
		tempDirs.push(dir);
		const store = new FileDataStore(dir);
		await store.init();
		const orchestrator = new ChatOrchestrator({ store });
		return { dir, store, orchestrator };
	}

	function createCharacterWithTrigger(trigger: TriggerScript): CharacterCard {
		return {
			id: "char-disposal-test",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "DisposalTester",
			description: "Test character",
			personality: "",
			scenario: "",
			firstMes: "Hello!",
			mesExample: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			creatorNotes: "",
			creator: "test",
			characterVersion: "1.0",
			tags: [],
			alternateGreetings: [],
			extensions: {
				risuai: {
					triggerscript: [trigger],
				},
			},
		};
	}

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("aborts and rolls back staged variables when disposeChat fires during a stopping input trigger", async () => {
		const { store, orchestrator } = await createTempOrchestrator();
		try {
			const inputTrigger: TriggerScript = {
				comment: "Input trigger that mutates variables and stops",
				type: "input",
				conditions: [],
				effect: [{ type: "setvar", operator: "=", var: "staged_chat_var", value: "must_not_commit" }, { type: "stop" }],
			};
			const char = createCharacterWithTrigger(inputTrigger);
			await store.saveCharacter(char);
			await store.saveGlobalVariables({ global_flag: "initial" });
			const chat = await orchestrator.createChat({ characterId: char.id });

			const chatStatesMap = (
				orchestrator as unknown as {
					chatStates: Map<string, { triggerEngine: { runTriggers: (...args: unknown[]) => Promise<unknown> } }>;
				}
			).chatStates;
			const state = chatStatesMap.get(chat.id)!;
			const origRunTriggers = state.triggerEngine.runTriggers.bind(state.triggerEngine);
			state.triggerEngine.runTriggers = async (...args: unknown[]) => {
				const res = await origRunTriggers(...args);
				// Dispose the chat right as the input trigger completes (before generateStream checks inputRes.stopped)
				orchestrator.disposeChat(chat.id);
				return res;
			};

			const events: GenerateSseEvent[] = [];
			for await (const evt of orchestrator.generateStream(chat.id, { userInput: "Trigger input" })) {
				events.push(evt);
			}

			expect(events.some((e) => e.event === "done")).toBe(false);
			expect(events.some((e) => e.event === "error")).toBe(true);
			expect(chatStatesMap.has(chat.id)).toBe(false);

			const persisted = await store.getChat(chat.id);
			expect(persisted?.variables?.staged_chat_var).toBeUndefined();
			// Appended user message must have been rolled back
			expect(persisted?.messages.some((m) => m.role === "user" && m.content === "Trigger input")).toBe(false);
		} finally {
			orchestrator.dispose();
		}
	});

	it("runManualTrigger throws HOST_DISPOSED without resurrecting chatStates when disposed mid-trigger", async () => {
		const { store, orchestrator } = await createTempOrchestrator();
		try {
			const manualTrigger: TriggerScript = {
				comment: "Manual trigger",
				type: "manual",
				conditions: [],
				effect: [{ type: "setvar", operator: "=", var: "manual_ran", value: "1" }],
			};
			const char = createCharacterWithTrigger(manualTrigger);
			await store.saveCharacter(char);
			const chat = await orchestrator.createChat({ characterId: char.id });

			const chatStatesMap = (
				orchestrator as unknown as {
					chatStates: Map<string, { triggerEngine: { runTriggers: (...args: unknown[]) => Promise<unknown> } }>;
				}
			).chatStates;
			const state = chatStatesMap.get(chat.id)!;
			const origRunTriggers = state.triggerEngine.runTriggers.bind(state.triggerEngine);
			state.triggerEngine.runTriggers = async (...args: unknown[]) => {
				const res = await origRunTriggers(...args);
				orchestrator.disposeChat(chat.id);
				return res;
			};

			await expect(orchestrator.runManualTrigger(chat.id, { triggerName: "Manual trigger" })).rejects.toMatchObject({
				code: "HOST_DISPOSED",
			});
			expect(chatStatesMap.has(chat.id)).toBe(false);
		} finally {
			orchestrator.dispose();
		}
	});

	it("mutateMessage(slash) throws HOST_DISPOSED without resurrecting chatStates when disposed during slash execution", async () => {
		const { store, orchestrator } = await createTempOrchestrator();
		try {
			const char = createCharacterWithTrigger({
				comment: "Noop",
				type: "manual",
				conditions: [],
				effect: [],
			});
			await store.saveCharacter(char);
			const chat = await orchestrator.createChat({ characterId: char.id });

			const chatStatesMap = (
				orchestrator as unknown as {
					chatStates: Map<string, unknown>;
				}
			).chatStates;

			// Intercept store.listPresets during createTavernRuntime to dispose mid-call
			const origListPresets = store.listPresets.bind(store);
			let markEntered!: () => void;
			const entered = new Promise<void>((resolve) => {
				markEntered = resolve;
			});
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			store.listPresets = async () => {
				markEntered();
				await gate;
				return origListPresets();
			};

			try {
				const slashPromise = orchestrator.mutateMessage(chat.id, {
					action: "slash",
					command: "/setvar key=foo bar",
				});
				await entered;
				orchestrator.disposeChat(chat.id);
				release();
				await expect(slashPromise).rejects.toMatchObject({ code: "HOST_DISPOSED" });
				expect(chatStatesMap.has(chat.id)).toBe(false);
			} finally {
				store.listPresets = origListPresets;
			}
		} finally {
			orchestrator.dispose();
		}
	});

	it("prepareDisplayContext does not resurrect chatStates after dispose() and dispose() drains active chatLocks", async () => {
		const { store, orchestrator } = await createTempOrchestrator();
		const char = createCharacterWithTrigger({
			comment: "Display trigger",
			type: "manual",
			conditions: [],
			effect: [],
		});
		await store.saveCharacter(char);
		const chat = await orchestrator.createChat({ characterId: char.id });

		const internal = orchestrator as unknown as {
			chatStates: Map<string, unknown>;
			chatLocks: Map<string, Promise<void>>;
			withChatLock: <T>(chatId: string, fn: () => Promise<T>) => Promise<T>;
		};

		let markLocked!: () => void;
		const locked = new Promise<void>((resolve) => {
			markLocked = resolve;
		});
		let releaseLockBody!: () => void;
		const lockGate = new Promise<void>((resolve) => {
			releaseLockBody = resolve;
		});

		const inFlightLock = internal.withChatLock(chat.id, async () => {
			markLocked();
			await lockGate;
			// Simulate an unwinding operation that recreates a residual state entry right before returning
			internal.chatStates.set(chat.id, {
				triggerEngine: { dispose() {} },
			});
		});

		await locked;
		// dispose() must chain a cleanup tail onto active chatLocks
		orchestrator.dispose();
		expect(internal.chatStates.size).toBe(0);

		releaseLockBody();
		await inFlightLock;
		// Wait for the chained cleanupTail on chatLocks to settle
		const remainingLock = internal.chatLocks.get(chat.id);
		if (remainingLock) {
			await remainingLock;
		}
		expect(internal.chatStates.size).toBe(0);

		// Calling getChatView after dispose() must return null and NOT resurrect chatStates
		const view = await orchestrator.getChatView(chat.id);
		expect(view).toBeNull();
		expect(internal.chatStates.size).toBe(0);
	});

	it("pins disposalEpoch in createTriggerHost so effect 2 runCommand cannot resurrect chatStates or persist vars after disposeChat during effect 1", async () => {
		const { store, orchestrator } = await createTempOrchestrator();
		try {
			const multiEffectTrigger: TriggerScript = {
				comment: "Multi-effect command trigger",
				type: "manual",
				conditions: [],
				effect: [
					{ type: "command", value: "/setvar key=effect1_var one" },
					{ type: "command", value: "/setvar key=effect2_var two" },
				],
			};
			const char = createCharacterWithTrigger(multiEffectTrigger);
			await store.saveCharacter(char);
			const chat = await orchestrator.createChat({ characterId: char.id });

			const chatStatesMap = (
				orchestrator as unknown as {
					chatStates: Map<string, unknown>;
				}
			).chatStates;

			const origListPresets = store.listPresets.bind(store);
			let listPresetsCalls = 0;
			let markEntered!: () => void;
			const entered = new Promise<void>((resolve) => {
				markEntered = resolve;
			});
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			store.listPresets = async () => {
				listPresetsCalls += 1;
				if (listPresetsCalls === 1) {
					markEntered();
					await gate;
				}
				return origListPresets();
			};

			try {
				const triggerPromise = orchestrator.runManualTrigger(chat.id, {
					triggerName: "Multi-effect command trigger",
				});
				await entered;
				orchestrator.disposeChat(chat.id);
				release();

				await expect(triggerPromise).rejects.toMatchObject({ code: "HOST_DISPOSED" });
				expect(listPresetsCalls).toBe(1);
				expect(chatStatesMap.has(chat.id)).toBe(false);

				const persisted = await store.getChat(chat.id);
				expect(persisted?.variables?.effect1_var).toBeUndefined();
				expect(persisted?.variables?.effect2_var).toBeUndefined();
			} finally {
				store.listPresets = origListPresets;
			}
		} finally {
			orchestrator.dispose();
		}
	});

	it("getChatView and createChat racing with disposeChat on a character with triggerScripts never resurrect chatStates", async () => {
		const { store, orchestrator } = await createTempOrchestrator();
		try {
			const startCommandTrigger: TriggerScript = {
				comment: "Start command trigger",
				type: "start",
				conditions: [],
				effect: [{ type: "command", value: "/setvar key=start_var started" }],
			};
			const char = createCharacterWithTrigger(startCommandTrigger);
			await store.saveCharacter(char);

			const chatStatesMap = (
				orchestrator as unknown as {
					chatStates: Map<string, unknown>;
				}
			).chatStates;

			// 1. Race createChat's start trigger with disposeChat(session.id)
			const origListPresets = store.listPresets.bind(store);
			let markStartEntered!: () => void;
			const startEntered = new Promise<void>((resolve) => {
				markStartEntered = resolve;
			});
			let releaseStart!: () => void;
			const startGate = new Promise<void>((resolve) => {
				releaseStart = resolve;
			});
			store.listPresets = async () => {
				markStartEntered();
				await startGate;
				return origListPresets();
			};

			let createdId = "";
			try {
				const createPromise = orchestrator.createChat({ characterId: char.id });
				await startEntered;
				const activeIds = [...chatStatesMap.keys()];
				expect(activeIds.length).toBe(1);
				createdId = activeIds[0];
				orchestrator.disposeChat(createdId);
				releaseStart();

				const createdView = await createPromise;
				expect(createdView.id).toBe(createdId);
				expect(chatStatesMap.has(createdId)).toBe(false);
			} finally {
				store.listPresets = origListPresets;
			}

			// 2. Race getChatView's async loadContextForSession with disposeChat(chatId)
			const origListModules = store.listModules.bind(store);
			let markViewEntered!: () => void;
			const viewEntered = new Promise<void>((resolve) => {
				markViewEntered = resolve;
			});
			let releaseView!: () => void;
			const viewGate = new Promise<void>((resolve) => {
				releaseView = resolve;
			});
			store.listModules = async () => {
				markViewEntered();
				await viewGate;
				return origListModules();
			};

			try {
				const viewPromise = orchestrator.getChatView(createdId);
				await viewEntered;
				orchestrator.disposeChat(createdId);
				releaseView();

				const view = await viewPromise;
				expect(view).toBeNull();
				expect(chatStatesMap.has(createdId)).toBe(false);
			} finally {
				store.listModules = origListModules;
			}
		} finally {
			orchestrator.dispose();
		}
	});
});
