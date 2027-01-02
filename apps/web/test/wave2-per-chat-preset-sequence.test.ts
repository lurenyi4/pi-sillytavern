import { describe, expect, it } from "vitest";
import { type PresetSelectionMutableState, runGuardedPresetSelection } from "../src/script-scope-helpers.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("Wave 2 Item #15: per-chatId preset persistence sequence", () => {
	it("does not cancel earlier chat's patchChatPreset when user rapidly switches to another chat", async () => {
		const state: PresetSelectionMutableState<
			{ activePresetId: string },
			{ id: string; characterId: string; presetId?: string }
		> = {
			presetSelectionSeq: 0,
			scriptsRefreshSeq: 0,
			activePresetId: "",
			activeChat: { id: "chat-1", characterId: "char-1", presetId: "" },
			activeCharacterId: "char-1",
			settings: { activePresetId: "" },
			chats: [
				{ id: "chat-1", presetId: "" },
				{ id: "chat-2", presetId: "" },
			],
		};

		const saveSettings1 = deferred<{ activePresetId: string }>();
		const saveSettings2 = deferred<{ activePresetId: string }>();
		const patchedCalls: Array<{ chatId: string; presetId: string }> = [];

		const p1 = runGuardedPresetSelection(state, "preset-a", {
			renderSidebar: () => {},
			saveSettings: () => saveSettings1.promise,
			patchChatPreset: async (chatId, presetId) => {
				patchedCalls.push({ chatId, presetId });
				return { id: chatId, characterId: "char-1", presetId };
			},
			refreshScripts: async () => {},
			renderChat: () => {},
			refreshDiagnostics: async () => {},
			onSuccess: () => {},
			onError: () => {},
		});

		// User rapidly switches to chat-2 and selects preset-b while chat-1's saveSettings is still in flight
		state.activeChat = { id: "chat-2", characterId: "char-2", presetId: "" };
		const p2 = runGuardedPresetSelection(state, "preset-b", {
			renderSidebar: () => {},
			saveSettings: () => saveSettings2.promise,
			patchChatPreset: async (chatId, presetId) => {
				patchedCalls.push({ chatId, presetId });
				return { id: chatId, characterId: "char-2", presetId };
			},
			refreshScripts: async () => {},
			renderChat: () => {},
			refreshDiagnostics: async () => {},
			onSuccess: () => {},
			onError: () => {},
		});

		saveSettings2.resolve({ activePresetId: "preset-b" });
		saveSettings1.resolve({ activePresetId: "preset-a" });
		await Promise.all([p1, p2]);

		// Both chats must have their respective patchChatPreset persisted!
		expect(patchedCalls).toEqual(
			expect.arrayContaining([
				{ chatId: "chat-1", presetId: "preset-a" },
				{ chatId: "chat-2", presetId: "preset-b" },
			]),
		);
		expect(state.chats.find((c) => c.id === "chat-1")?.presetId).toBe("preset-a");
		expect(state.chats.find((c) => c.id === "chat-2")?.presetId).toBe("preset-b");
		// Global settings and activeChat still reflect the latest active selection (chat-2 / preset-b)
		expect(state.settings.activePresetId).toBe("preset-b");
		expect(state.activeChat?.id).toBe("chat-2");
		expect(state.activeChat?.presetId).toBe("preset-b");
	});

	it("still drops stale patchChatPreset when user rapidly switches presets within the SAME chat", async () => {
		const state: PresetSelectionMutableState<
			{ activePresetId: string },
			{ id: string; characterId: string; presetId?: string }
		> = {
			presetSelectionSeq: 0,
			scriptsRefreshSeq: 0,
			activePresetId: "",
			activeChat: { id: "chat-1", characterId: "char-1", presetId: "" },
			activeCharacterId: "char-1",
			settings: { activePresetId: "" },
			chats: [{ id: "chat-1", presetId: "" }],
		};

		const saveSettings1 = deferred<{ activePresetId: string }>();
		const saveSettings2 = deferred<{ activePresetId: string }>();
		const patchedCalls: Array<{ chatId: string; presetId: string }> = [];

		const p1 = runGuardedPresetSelection(state, "preset-stale", {
			renderSidebar: () => {},
			saveSettings: () => saveSettings1.promise,
			patchChatPreset: async (chatId, presetId) => {
				patchedCalls.push({ chatId, presetId });
				return { id: chatId, characterId: "char-1", presetId };
			},
			refreshScripts: async () => {},
			renderChat: () => {},
			refreshDiagnostics: async () => {},
			onSuccess: () => {},
			onError: () => {},
		});

		const p2 = runGuardedPresetSelection(state, "preset-fresh", {
			renderSidebar: () => {},
			saveSettings: () => saveSettings2.promise,
			patchChatPreset: async (chatId, presetId) => {
				patchedCalls.push({ chatId, presetId });
				return { id: chatId, characterId: "char-1", presetId };
			},
			refreshScripts: async () => {},
			renderChat: () => {},
			refreshDiagnostics: async () => {},
			onSuccess: () => {},
			onError: () => {},
		});

		saveSettings2.resolve({ activePresetId: "preset-fresh" });
		saveSettings1.resolve({ activePresetId: "preset-stale" });
		await Promise.all([p1, p2]);

		expect(patchedCalls).toEqual([{ chatId: "chat-1", presetId: "preset-fresh" }]);
		expect(state.chats[0].presetId).toBe("preset-fresh");
		expect(state.activeChat?.presetId).toBe("preset-fresh");
	});
});
