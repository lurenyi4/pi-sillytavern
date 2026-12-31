import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FauxProvider } from "@pi-sillytavern/ai-bridge";
import { encodeRisup } from "@pi-sillytavern/risu-compat";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

describe("Built-in starter presets, /api/extensions, settings.language, and broader ST preset import", () => {
	let dataDir: string;
	let baseUrl: string;
	let server: PiSillyTavernServer;
	let faux: FauxProvider;

	beforeAll(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "pi-st-builtins-"));
		faux = new FauxProvider({
			responses: [
				{ content: "Response with built-in preset applied." },
				{ content: "Response with imported ST chat completion preset." },
			],
			defaultChunkSize: 24,
		});
		server = createServer({
			dataDir,
			port: 0,
			host: "127.0.0.1",
			fauxProvider: faux,
		});
		const info = await server.start();
		baseUrl = info.url;
	});

	afterAll(async () => {
		await server.stop();
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("exposes GET /api/extensions and /api/health extensions listing JS-Slash-Runner & ST-Prompt-Template", async () => {
		const extRes = await fetch(`${baseUrl}/api/extensions`);
		expect(extRes.status).toBe(200);
		const extBody = (await extRes.json()) as {
			extensions: Array<{ id: string; name: string; enabled: boolean; builtIn: boolean; type: string }>;
		};
		expect(extBody.extensions.length).toBeGreaterThanOrEqual(2);
		const names = extBody.extensions.map((e) => e.name);
		expect(names).toContain("JS-Slash-Runner");
		expect(names).toContain("ST-Prompt-Template");
		for (const ext of extBody.extensions) {
			expect(ext.enabled).toBe(true);
			expect(ext.builtIn).toBe(true);
			expect(ext.type).toBe("system");
		}

		const healthRes = await fetch(`${baseUrl}/api/health`);
		expect(healthRes.status).toBe(200);
		const healthBody = (await healthRes.json()) as {
			status: string;
			extensions: Array<{ name: string }>;
		};
		expect(healthBody.status).toBe("ok");
		expect(healthBody.extensions.map((e) => e.name)).toContain("JS-Slash-Runner");
		expect(healthBody.extensions.map((e) => e.name)).toContain("ST-Prompt-Template");
	});

	it("returns builtInPresets alongside empty user presets, supports GET/:id fallback, and blocks DELETE with 403", async () => {
		const listRes = await fetch(`${baseUrl}/api/presets`);
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as {
			presets: Array<{ id: string; name: string }>;
			builtInPresets: Array<{ id: string; name: string; providerSettings?: { builtIn?: boolean } }>;
		};
		// User-imported presets array starts empty (preserves existing contract)
		expect(listBody.presets).toEqual([]);
		expect(listBody.builtInPresets.length).toBe(3);
		expect(listBody.builtInPresets.map((p) => p.id)).toEqual([
			"builtin-roleplay-default",
			"builtin-creative-story",
			"builtin-concise-assistant",
		]);
		expect(listBody.builtInPresets.every((p) => p.providerSettings?.builtIn === true)).toBe(true);

		// GET /api/presets/:id falls back to built-in preset
		const getRes = await fetch(`${baseUrl}/api/presets/builtin-roleplay-default`);
		expect(getRes.status).toBe(200);
		const getBody = (await getRes.json()) as { preset: { id: string; name: string; promptBlocks: unknown[] } };
		expect(getBody.preset.id).toBe("builtin-roleplay-default");
		expect(getBody.preset.promptBlocks.length).toBeGreaterThanOrEqual(2);

		// DELETE /api/presets/:id returns 403 for built-in presets
		const delRes = await fetch(`${baseUrl}/api/presets/builtin-roleplay-default`, { method: "DELETE" });
		expect(delRes.status).toBe(403);
	});

	it("applies built-in preset prompt blocks and sampling params during generation", async () => {
		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ presetId: "builtin-creative-story" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as { id: string; presetId?: string };
		expect(chat.presetId).toBe("builtin-creative-story");

		const genRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Begin a vivid fantasy scene." }),
		});
		expect(genRes.status).toBe(200);
		const sseText = await genRes.text();
		expect(sseText).toContain("event: done");

		const lastReq = faux.recordedRequests[faux.recordedRequests.length - 1];
		expect(lastReq.compiledPrompt.fullCanonical).toContain("novel-quality prose");
		expect(lastReq.temperature).toBe(1.0);
		expect(lastReq.topP).toBe(0.95);
	});

	it("persists language preference in /api/settings", async () => {
		const putRes = await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ language: "zh-CN" }),
		});
		expect(putRes.status).toBe(200);
		const updated = (await putRes.json()) as { language?: string };
		expect(updated.language).toBe("zh-CN");

		const getRes = await fetch(`${baseUrl}/api/settings`);
		expect(getRes.status).toBe(200);
		const fetched = (await getRes.json()) as { language?: string };
		expect(fetched.language).toBe("zh-CN");
	});

	it("detects and imports SillyTavern Chat Completion, Text Completion, and exported native preset JSON files", async () => {
		// 1. ST Chat Completion preset (chat_completion_source + temperature + openai_max_tokens, no prompts array)
		const stChatPreset = {
			name: "DeepSeek Chat Preset",
			chat_completion_source: "custom",
			temperature: 0.75,
			top_p: 0.9,
			openai_max_tokens: 1024,
			openai_max_context: 16384,
			system_prompt: "You are a sharp, atmospheric roleplay partner.",
		};
		const res1 = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": encodeURIComponent("deepseek-chat-preset.json"),
			},
			body: JSON.stringify(stChatPreset),
		});
		expect(res1.status).toBe(201);
		const body1 = (await res1.json()) as { kind: string; id: string; name: string };
		expect(body1.kind).toBe("preset");
		expect(body1.name).toBe("DeepSeek Chat Preset");

		// 2. ST Text Completion preset (temp + max_length + sysprompt)
		const stTextPreset = {
			name: "Kobold Text Preset",
			temp: 0.85,
			max_length: 512,
			max_context: 8192,
			sysprompt: "Stay strictly in character.",
		};
		const res2 = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": encodeURIComponent("kobold-text-preset.json"),
			},
			body: JSON.stringify(stTextPreset),
		});
		expect(res2.status).toBe(201);
		const body2 = (await res2.json()) as { kind: string; id: string; name: string };
		expect(body2.kind).toBe("preset");
		expect(body2.name).toBe("Kobold Text Preset");

		// 3. Re-import exported built-in native preset JSON (has promptBlocks)
		const exportedRes = await fetch(`${baseUrl}/api/presets/builtin-concise-assistant`);
		const { preset: exportedPreset } = (await exportedRes.json()) as { preset: Record<string, unknown> };
		const res3 = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": encodeURIComponent("reimported-concise.json"),
			},
			body: JSON.stringify({ ...exportedPreset, name: "My Custom Concise Copy" }),
		});
		expect(res3.status).toBe(201);
		const body3 = (await res3.json()) as { kind: string; id: string; name: string };
		expect(body3.kind).toBe("preset");
		expect(body3.name).toBe("My Custom Concise Copy");
	});

	it("prevents built-in preset ID collisions on export/re-import, SillyTavern/Risu import, and direct POST /api/presets", async () => {
		// 1. Export built-in preset JSON and re-import directly as builtin-roleplay-default.json
		const exportedRes = await fetch(`${baseUrl}/api/presets/builtin-roleplay-default`);
		expect(exportedRes.status).toBe(200);
		const { preset: builtInOriginal } = (await exportedRes.json()) as {
			preset: { id: string; name: string; temperature?: number; promptBlocks: unknown[] };
		};

		// Re-import exact exported JSON (even with name removed so filename fallback is builtin-roleplay-default)
		const { name: _omittedName, ...withoutName } = builtInOriginal;
		const reimportRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": encodeURIComponent("builtin-roleplay-default.json"),
			},
			body: JSON.stringify({ ...withoutName, temperature: 0.12 }),
		});
		expect(reimportRes.status).toBe(201);
		const reimported = (await reimportRes.json()) as { kind: string; id: string; preset: { id: string } };
		expect(reimported.kind).toBe("preset");
		expect(reimported.id).not.toMatch(/^builtin-/i);
		expect(reimported.id).toBe("custom-builtin-roleplay-default");

		// Verify built-in preset is NOT shadowed and GET /api/presets has no duplicate IDs across presets & builtInPresets
		const checkBuiltInRes = await fetch(`${baseUrl}/api/presets/builtin-roleplay-default`);
		expect(checkBuiltInRes.status).toBe(200);
		const checkBuiltInBody = (await checkBuiltInRes.json()) as { preset: { id: string; temperature?: number } };
		expect(checkBuiltInBody.preset.id).toBe("builtin-roleplay-default");
		expect(checkBuiltInBody.preset.temperature).toBe(builtInOriginal.temperature);

		const listRes = await fetch(`${baseUrl}/api/presets`);
		const listBody = (await listRes.json()) as {
			presets: Array<{ id: string }>;
			builtInPresets: Array<{ id: string }>;
		};
		const userIds = new Set(listBody.presets.map((p) => p.id));
		const builtInIds = new Set(listBody.builtInPresets.map((p) => p.id));
		expect(userIds.has(reimported.id)).toBe(true);
		for (const id of builtInIds) {
			expect(userIds.has(id)).toBe(false);
		}

		// Re-imported preset CAN be deleted cleanly via DELETE /api/presets/:id
		const delReimported = await fetch(`${baseUrl}/api/presets/${encodeURIComponent(reimported.id)}`, {
			method: "DELETE",
		});
		expect(delReimported.status).toBe(200);
		const delBody = (await delReimported.json()) as { deleted: boolean; id: string };
		expect(delBody.deleted).toBe(true);

		// 2. SillyTavern preset named "Builtin Roleplay Default" gets a non-builtin-* ID and is deletable
		const stRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": encodeURIComponent("st-collision.json"),
			},
			body: JSON.stringify({
				name: "Builtin Roleplay Default",
				temperature: 0.77,
				top_p: 0.9,
				prompts: [{ identifier: "main", name: "Main", role: "system", content: "ST prompt", enabled: true }],
			}),
		});
		expect(stRes.status).toBe(201);
		const stImported = (await stRes.json()) as { kind: string; id: string };
		expect(stImported.kind).toBe("preset");
		expect(stImported.id).not.toMatch(/^builtin-/i);
		const delSt = await fetch(`${baseUrl}/api/presets/${encodeURIComponent(stImported.id)}`, { method: "DELETE" });
		expect(delSt.status).toBe(200);

		// 3. RisuAI .risup preset named "Builtin Roleplay Default" gets a non-builtin-* ID and is deletable
		const risupBytes = encodeRisup({
			name: "Builtin Roleplay Default",
			temperature: 0.66,
			mainPrompt: "Risu prompt",
		});
		const risuRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": encodeURIComponent("builtin-roleplay-default.risup"),
			},
			body: Buffer.from(risupBytes),
		});
		expect(risuRes.status).toBe(201);
		const risuImported = (await risuRes.json()) as { kind: string; id: string };
		expect(risuImported.kind).toBe("preset");
		expect(risuImported.id).not.toMatch(/^builtin-/i);
		const delRisu = await fetch(`${baseUrl}/api/presets/${encodeURIComponent(risuImported.id)}`, { method: "DELETE" });
		expect(delRisu.status).toBe(200);

		// 4. Direct POST /api/presets with reserved built-in IDs is rejected with 403 and never shadows built-ins
		for (const payload of [
			{ id: "builtin-roleplay-default", name: "Shadow Attempt", temperature: 0.1, promptBlocks: [] },
			{ id: "builtin-foo", name: "Custom Builtin Prefix", temperature: 0.2, promptBlocks: [] },
			{ id: "BUILTIN-Bar", name: "Uppercase Prefix", temperature: 0.3, promptBlocks: [] },
			{ id: "_builtin-roleplay-default", name: "Leading Underscore", temperature: 0.4, promptBlocks: [] },
			{ name: "builtin-roleplay-default", temperature: 0.5, promptBlocks: [] },
		]) {
			const postRes = await fetch(`${baseUrl}/api/presets`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			expect(postRes.status).toBe(403);
			const errBody = (await postRes.json()) as { error?: string };
			expect(errBody.error).toMatch(/reserved/i);
		}

		// Built-in preset remains intact and unshadowed
		const verifyBuiltInAfter = await fetch(`${baseUrl}/api/presets/builtin-roleplay-default`);
		expect(verifyBuiltInAfter.status).toBe(200);
		const verifyBody = (await verifyBuiltInAfter.json()) as { preset: { temperature?: number } };
		expect(verifyBody.preset.temperature).toBe(builtInOriginal.temperature);
	});
});
