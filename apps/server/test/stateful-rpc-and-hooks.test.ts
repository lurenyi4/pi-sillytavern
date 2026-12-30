import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

describe("Stateful Iframe RPC Persistence Across Requests", () => {
	let tempDir: string | null = null;
	let server: PiSillyTavernServer | null = null;

	afterEach(async () => {
		if (server) {
			await server.stop();
			server = null;
		}
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true });
			tempDir = null;
		}
	});

	async function postRpc(baseUrl: string, chatId: string, method: string, args: unknown[] = []) {
		const res = await fetch(`${baseUrl}/api/chats/${chatId}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				kind: "request",
				id: `req-${method}-${Math.random().toString(36).slice(2)}`,
				method,
				args,
			}),
		});
		expect(res.status).toBe(200);
		return (await res.json()) as { result?: unknown; error?: { message: string; code: string } };
	}

	it("persists audio, worker, macro, script button, and event/global state across sequential iframe RPC calls per chat", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-stateful-rpc-"));
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1" });
		const { url: baseUrl } = await server.start();

		const chatARes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Stateful RPC Chat A" }),
		});
		const chatA = (await chatARes.json()) as { id: string };

		const chatBRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Stateful RPC Chat B" }),
		});
		const chatB = (await chatBRes.json()) as { id: string };

		// 1. Audio state persists across RPC calls on Chat A, isolated from Chat B
		await postRpc(baseUrl, chatA.id, "replaceAudioList", ["bgm", [{ url: "/bgm/theme.mp3", name: "Theme" }]]);
		await postRpc(baseUrl, chatA.id, "setAudioSettings", ["bgm", { volume: 0.4, mode: "single" }]);
		const playRes = await postRpc(baseUrl, chatA.id, "playAudio", ["bgm"]);
		expect((playRes.result as { playing: boolean; current?: { name?: string } }).playing).toBe(true);
		expect((playRes.result as { current?: { name?: string } }).current?.name).toBe("Theme");

		const audioListA = await postRpc(baseUrl, chatA.id, "getAudioList", ["bgm"]);
		expect(audioListA.result).toEqual([{ url: "/bgm/theme.mp3", name: "Theme" }]);
		const audioSettingsA = await postRpc(baseUrl, chatA.id, "getAudioSettings", ["bgm"]);
		expect(audioSettingsA.result).toEqual({ enabled: true, mode: "single", volume: 0.4 });
		// Chat B must remain isolated
		const audioListB = await postRpc(baseUrl, chatB.id, "getAudioList", ["bgm"]);
		expect(audioListB.result).toEqual([]);

		// 2. Worker lifecycle persists across RPC calls
		const createdWorker = await postRpc(baseUrl, chatA.id, "createWorker", ["console.log('tick')"]);
		const workerId = (createdWorker.result as { id: string }).id;
		expect(workerId).toBeTruthy();

		const posted = await postRpc(baseUrl, chatA.id, "postWorkerMessage", [workerId, { step: 1 }]);
		expect(posted.result).toEqual({ delivered: true, workerId });

		const terminated = await postRpc(baseUrl, chatA.id, "terminateWorker", [workerId]);
		expect(terminated.result).toBe(true);

		const afterTerminate = await postRpc(baseUrl, chatA.id, "postWorkerMessage", [workerId, { step: 2 }]);
		expect(afterTerminate.error?.code).toBe("EXECUTION_ERROR");

		// 3. Macro-like registrations persist across RPC calls (and reject unsafe ReDoS regexes)
		const badMacro = await postRpc(baseUrl, chatA.id, "registerMacroLike", ["(a+)+$", "BOOM"]);
		expect(badMacro.error?.code).toBe("EXECUTION_ERROR");

		await postRpc(baseUrl, chatA.id, "registerMacroLike", ["\\[HERO\\]", "Aria"]);
		const expanded = await postRpc(baseUrl, chatA.id, "substitudeMacros", ["Welcome [HERO]!"]);
		expect(expanded.result).toBe("Welcome Aria!");
		const unregistered = await postRpc(baseUrl, chatA.id, "unregisterMacroLike", ["\\[HERO\\]"]);
		expect(unregistered.result).toBe(true);

		// 4. Script buttons persist across RPC calls
		await postRpc(baseUrl, chatA.id, "replaceScriptButtons", [[{ name: "Status", visible: true }]]);
		await postRpc(baseUrl, chatA.id, "appendInexistentScriptButtons", [[{ name: "Inventory", visible: true }]]);
		const buttons = await postRpc(baseUrl, chatA.id, "getScriptButtons");
		expect(buttons.result).toEqual([
			{ name: "Status", visible: true },
			{ name: "Inventory", visible: true },
		]);

		// 5. Initialized globals & event subscriptions persist across RPC calls
		await postRpc(baseUrl, chatA.id, "initializeGlobal", ["hudReady", { version: 2 }]);
		const waited = await postRpc(baseUrl, chatA.id, "waitGlobalInitialized", ["hudReady", 500]);
		expect(waited.result).toEqual({ version: 2 });

		const subRes = await postRpc(baseUrl, chatA.id, "__subscribeEvent", ["custom_hud_ping"]);
		expect(subRes.result).toBe(true);
		const emitRes = await postRpc(baseUrl, chatA.id, "eventEmit", ["custom_hud_ping", { ok: true }]);
		expect(emitRes.error).toBeUndefined();
	});
});
