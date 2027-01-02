import { describe, expect, it } from "vitest";
import {
	type PresetSelectionMutableState,
	runGuardedPresetSelection,
	runGuardedScriptsRefresh,
	type ScriptsRefreshMutableState,
} from "../src/script-scope-helpers.ts";

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

interface MockSettings {
	activePresetId: string;
}

interface MockChat {
	id: string;
	characterId: string;
	presetId?: string;
}

type MockState = PresetSelectionMutableState<MockSettings, MockChat> & ScriptsRefreshMutableState<string, string>;

function createMockState(overrides: Partial<MockState> = {}): MockState {
	return {
		presetSelectionSeq: 0,
		scriptsRefreshSeq: 0,
		activePresetId: "",
		activeChat: { id: "chat-a", characterId: "char-a", presetId: "preset-initial" },
		activeCharacterId: "char-a",
		settings: { activePresetId: "preset-initial" },
		chats: [
			{ id: "chat-a", presetId: "preset-initial" },
			{ id: "chat-b", presetId: "preset-b" },
		],
		tavernScripts: ["initial-tavern"],
		regexScripts: ["initial-regex"],
		...overrides,
	};
}

describe("preset selection & script refresh async race guards", () => {
	it("does not overwrite activeChat or fetch scripts for (Chat B char, Chat A preset) when switching chats mid-flight", async () => {
		const state = createMockState();
		const settingsDeferred = createDeferred<MockSettings>();
		const patchDeferred = createDeferred<MockChat>();
		const refreshScriptCalls: Array<{ characterId: string | null; presetId: string }> = [];
		const renderChatCalls: number[] = [];
		const diagCalls: string[] = [];
		const toasts: string[] = [];

		const inFlight = runGuardedPresetSelection(state, "preset-a", {
			renderSidebar: () => {},
			saveSettings: () => settingsDeferred.promise,
			patchChatPreset: () => patchDeferred.promise,
			refreshScripts: async (characterId, presetId) => {
				refreshScriptCalls.push({ characterId, presetId });
				state.tavernScripts = [`tavern:${characterId}:${presetId}`];
				state.regexScripts = [`regex:${characterId}:${presetId}`];
			},
			renderChat: () => renderChatCalls.push(1),
			refreshDiagnostics: async (chatId) => {
				diagCalls.push(chatId);
			},
			onSuccess: (presetId) => toasts.push(presetId),
			onError: (err) => {
				throw err;
			},
		});

		// User switches to Chat B (different character + preset) before Chat A's PUT/PATCH resolve
		state.activeChat = { id: "chat-b", characterId: "char-b", presetId: "preset-b" };
		state.activeCharacterId = "char-b";
		state.activePresetId = "preset-b";
		state.tavernScripts = ["tavern:char-b:preset-b"];
		state.regexScripts = ["regex:char-b:preset-b"];

		settingsDeferred.resolve({ activePresetId: "preset-a" });
		patchDeferred.resolve({ id: "chat-a", characterId: "char-a", presetId: "preset-a" });
		await inFlight;

		// Chat B must remain untouched; no script fetch for (char-b, preset-a)
		expect(state.activeChat?.id).toBe("chat-b");
		expect(state.activePresetId).toBe("preset-b");
		expect(state.tavernScripts).toEqual(["tavern:char-b:preset-b"]);
		expect(state.regexScripts).toEqual(["regex:char-b:preset-b"]);
		expect(refreshScriptCalls).toEqual([]);
		expect(renderChatCalls).toEqual([]);
		expect(diagCalls).toEqual([]);
		expect(toasts).toEqual([]);
		// Chat A's sidebar summary still accurately reflects its persisted preset
		expect(state.chats.find((c) => c.id === "chat-a")?.presetId).toBe("preset-a");
	});

	it("does not fetch scripts for a newly opened chat when originChatId was null", async () => {
		const state = createMockState({
			activeChat: null,
			activeCharacterId: null,
			activePresetId: "",
			tavernScripts: [],
			regexScripts: [],
		});
		const settingsDeferred = createDeferred<MockSettings>();
		const refreshScriptCalls: Array<{ characterId: string | null; presetId: string }> = [];

		const inFlight = runGuardedPresetSelection(state, "preset-a", {
			renderSidebar: () => {},
			saveSettings: () => settingsDeferred.promise,
			patchChatPreset: async () => {
				throw new Error("Should not PATCH when originChatId is null");
			},
			refreshScripts: async (characterId, presetId) => {
				refreshScriptCalls.push({ characterId, presetId });
			},
			renderChat: () => {},
			refreshDiagnostics: async () => {},
			onSuccess: () => {},
			onError: (err) => {
				throw err;
			},
		});

		// User opens Chat B before PUT /api/settings resolves
		state.activeChat = { id: "chat-b", characterId: "char-b", presetId: "preset-b" };
		state.activeCharacterId = "char-b";
		state.activePresetId = "preset-b";
		state.tavernScripts = ["tavern:char-b:preset-b"];
		state.regexScripts = ["regex:char-b:preset-b"];

		settingsDeferred.resolve({ activePresetId: "preset-a" });
		await inFlight;

		expect(refreshScriptCalls).toEqual([]);
		expect(state.tavernScripts).toEqual(["tavern:char-b:preset-b"]);
		expect(state.regexScripts).toEqual(["regex:char-b:preset-b"]);
	});

	it("ignores out-of-order stale responses during rapid preset switches on the same chat", async () => {
		const state = createMockState();
		const settingsA = createDeferred<MockSettings>();
		const patchA = createDeferred<MockChat>();
		const settingsB = createDeferred<MockSettings>();
		const patchB = createDeferred<MockChat>();
		const renderedPresets: string[] = [];

		const runSwitch = (presetId: string, settingsDef: Deferred<MockSettings>, patchDef: Deferred<MockChat>) =>
			runGuardedPresetSelection(state, presetId, {
				renderSidebar: () => {},
				saveSettings: () => settingsDef.promise,
				patchChatPreset: () => patchDef.promise,
				refreshScripts: async (characterId, pId) => {
					await runGuardedScriptsRefresh(
						state,
						characterId,
						pId,
						async (query) => ({
							tavernScripts: [`tavern${query}`],
							regexScripts: [`regex${query}`],
						}),
						() => {},
					);
				},
				renderChat: () => renderedPresets.push(state.activeChat?.presetId ?? ""),
				refreshDiagnostics: async () => {},
				onSuccess: () => {},
				onError: (err) => {
					throw err;
				},
			});

		// Rapidly select Preset A then Preset B
		const promiseA = runSwitch("preset-a", settingsA, patchA);
		const promiseB = runSwitch("preset-b", settingsB, patchB);

		// Preset B resolves FIRST
		settingsB.resolve({ activePresetId: "preset-b" });
		patchB.resolve({ id: "chat-a", characterId: "char-a", presetId: "preset-b" });
		await promiseB;

		// Preset A resolves LATE (out of order)
		settingsA.resolve({ activePresetId: "preset-a" });
		patchA.resolve({ id: "chat-a", characterId: "char-a", presetId: "preset-a" });
		await promiseA;

		expect(state.activePresetId).toBe("preset-b");
		expect(state.settings.activePresetId).toBe("preset-b");
		expect(state.activeChat?.presetId).toBe("preset-b");
		expect(state.chats.find((c) => c.id === "chat-a")?.presetId).toBe("preset-b");
		expect(state.tavernScripts).toEqual(["tavern?characterId=char-a&presetId=preset-b"]);
		expect(state.regexScripts).toEqual(["regex?characterId=char-a&presetId=preset-b"]);
		expect(renderedPresets).toEqual(["preset-b"]);
	});

	it("discards out-of-order refreshScriptsForCharacter responses via scriptsRefreshSeq", async () => {
		const state = createMockState({
			tavernScripts: [],
			regexScripts: [],
		});
		const fetchA = createDeferred<{ tavernScripts: string[]; regexScripts: string[] }>();
		const fetchB = createDeferred<{ tavernScripts: string[]; regexScripts: string[] }>();
		let applyCount = 0;

		const promiseA = runGuardedScriptsRefresh(
			state,
			"char-a",
			"preset-a",
			() => fetchA.promise,
			() => {
				applyCount++;
			},
		);
		const promiseB = runGuardedScriptsRefresh(
			state,
			"char-b",
			"preset-b",
			() => fetchB.promise,
			() => {
				applyCount++;
			},
		);

		// Newer fetch B resolves first
		fetchB.resolve({ tavernScripts: ["tavern-b"], regexScripts: ["regex-b"] });
		expect(await promiseB).toBe(true);

		// Stale fetch A resolves second — must be dropped
		fetchA.resolve({ tavernScripts: ["tavern-a"], regexScripts: ["regex-a"] });
		expect(await promiseA).toBe(false);

		expect(state.tavernScripts).toEqual(["tavern-b"]);
		expect(state.regexScripts).toEqual(["regex-b"]);
		expect(applyCount).toBe(1);
	});
});
