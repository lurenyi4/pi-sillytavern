import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

describe("Stateful Iframe RPC Truthfulness & Persistence Across Requests", () => {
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
		return (await res.json()) as {
			result?: unknown;
			error?: { message: string; code: string };
			events?: Array<{ event: string; args: unknown[] }>;
		};
	}

	it("fails closed with NOT_SUPPORTED for browser-owned RPCs on headless server while persisting server-owned state and emitting mutation events", async () => {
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

		// 1. Browser-owned capabilities (audio, workers, reloadIframe, __subscribeEvent) MUST fail closed with NOT_SUPPORTED on headless HTTP RPC
		const browserOwnedCalls: Array<[string, unknown[]]> = [
			["playAudio", ["bgm", { url: "/bgm/theme.mp3", name: "Theme" }]],
			["pauseAudio", ["bgm"]],
			["stopAudio", ["bgm"]],
			["getAudioList", ["bgm"]],
			["replaceAudioList", ["bgm", [{ url: "/bgm/theme.mp3", name: "Theme" }]]],
			["getAudioSettings", ["bgm"]],
			["setAudioSettings", ["bgm", { volume: 0.4, mode: "single" }]],
			["createWorker", ["console.log('tick')"]],
			["postWorkerMessage", ["worker-1", { step: 1 }]],
			["terminateWorker", ["worker-1"]],
			["reloadIframe", ["TH-frame-1"]],
			["__subscribeEvent", ["custom_hud_ping"]],
			["__unsubscribeEvent", ["custom_hud_ping"]],
		];
		for (const [method, args] of browserOwnedCalls) {
			const res = await postRpc(baseUrl, chatA.id, method, args);
			expect(res.result, `${method} must not return synthetic success`).toBeUndefined();
			expect(res.error?.code, `${method} must fail closed with NOT_SUPPORTED`).toBe("NOT_SUPPORTED");
		}

		// 2. Macro-like registrations persist across RPC calls (and reject unsafe ReDoS regexes)
		const badMacro = await postRpc(baseUrl, chatA.id, "registerMacroLike", ["(a+)+$", "BOOM"]);
		expect(badMacro.error?.code).toBe("EXECUTION_ERROR");

		await postRpc(baseUrl, chatA.id, "registerMacroLike", ["\\[HERO\\]", "Aria"]);
		const expandedA = await postRpc(baseUrl, chatA.id, "substitudeMacros", ["Welcome [HERO]!"]);
		expect(expandedA.result).toBe("Welcome Aria!");
		// Chat B must remain isolated
		const expandedB = await postRpc(baseUrl, chatB.id, "substitudeMacros", ["Welcome [HERO]!"]);
		expect(expandedB.result).toBe("Welcome [HERO]!");
		const unregistered = await postRpc(baseUrl, chatA.id, "unregisterMacroLike", ["\\[HERO\\]"]);
		expect(unregistered.result).toBe(true);

		// 3. Script buttons persist across RPC calls
		await postRpc(baseUrl, chatA.id, "replaceScriptButtons", [[{ name: "Status", visible: true }]]);
		await postRpc(baseUrl, chatA.id, "appendInexistentScriptButtons", [[{ name: "Inventory", visible: true }]]);
		const buttons = await postRpc(baseUrl, chatA.id, "getScriptButtons");
		expect(buttons.result).toEqual([
			{ name: "Status", visible: true },
			{ name: "Inventory", visible: true },
		]);

		// 4. Initialized globals persist across RPC calls
		await postRpc(baseUrl, chatA.id, "initializeGlobal", ["hudReady", { version: 2 }]);
		const waited = await postRpc(baseUrl, chatA.id, "waitGlobalInitialized", ["hudReady", 500]);
		expect(waited.result).toEqual({ version: 2 });

		// 5. Server-originated mutation events (variables_updated, worldinfo_updated) propagate in response.events
		const varRes = await postRpc(baseUrl, chatA.id, "insertOrAssignVariables", [{ hp: 99 }, { type: "chat" }]);
		expect(varRes.error).toBeUndefined();
		expect(varRes.events?.some((e) => e.event === "variables_updated")).toBe(true);

		const wbRes = await postRpc(baseUrl, chatA.id, "createWorldbook", ["Codex"]);
		expect(wbRes.error).toBeUndefined();
		expect(wbRes.events?.some((e) => e.event === "worldinfo_updated")).toBe(true);
	});
});
