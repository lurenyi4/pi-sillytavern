import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AIBridgeClient,
	type GenerateRequest,
	type GenerateResult,
	type LLMProvider,
	type StreamEvent,
} from "@pi-sillytavern/ai-bridge";
import type { CharacterCard, Preset, RegexScript, TriggerScript } from "@pi-sillytavern/core";
import { InMemoryTavernHost, PromptTemplatePlugin, TavernHelper } from "@pi-sillytavern/plugin-compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";
import { captureRuntimeSnapshot, persistRuntimeMutations } from "../src/rpc-persistence.ts";

describe("P1 Truthfulness & Ontology Counterexamples", () => {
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

	it("serializes concurrent Promise.all /api/chats/:id/rpc variable and message mutations with zero lost updates across reload", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-mutex-"));
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1" });
		const { url: baseUrl } = await server.start();

		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Concurrent RPC Chat" }),
		});
		const chat = (await chatRes.json()) as { id: string; messages: unknown[] };
		const initialMsgCount = chat.messages.length;

		// Fire 10 concurrent variable + message mutations in parallel
		const ops = [
			postRpc(baseUrl, chat.id, "insertOrAssignVariables", [{ k1: "v1" }, { type: "chat" }]),
			postRpc(baseUrl, chat.id, "insertOrAssignVariables", [{ k2: "v2" }, { type: "chat" }]),
			postRpc(baseUrl, chat.id, "insertOrAssignVariables", [{ k3: "v3" }, { type: "chat" }]),
			postRpc(baseUrl, chat.id, "insertOrAssignVariables", [{ k4: "v4" }, { type: "chat" }]),
			postRpc(baseUrl, chat.id, "insertOrAssignVariables", [{ g1: "gv1" }, { type: "global" }]),
			postRpc(baseUrl, chat.id, "insertOrAssignVariables", [{ g2: "gv2" }, { type: "global" }]),
			postRpc(baseUrl, chat.id, "createChatMessages", [[{ role: "user", message: "Concurrent msg 1" }]]),
			postRpc(baseUrl, chat.id, "createChatMessages", [[{ role: "user", message: "Concurrent msg 2" }]]),
			postRpc(baseUrl, chat.id, "createChatMessages", [[{ role: "assistant", message: "Concurrent msg 3" }]]),
			postRpc(baseUrl, chat.id, "createChatMessages", [[{ role: "assistant", message: "Concurrent msg 4" }]]),
		];
		const results = await Promise.all(ops);
		for (const r of results) {
			expect(r.error).toBeUndefined();
		}

		// Reload fresh from disk and verify ZERO lost updates
		const reloadedChat = await server.store.getChat(chat.id);
		expect(reloadedChat).not.toBeNull();
		expect(reloadedChat!.variables).toMatchObject({ k1: "v1", k2: "v2", k3: "v3", k4: "v4" });

		const reloadedGlobal = await server.store.getGlobalVariables();
		expect(reloadedGlobal).toMatchObject({ g1: "gv1", g2: "gv2" });

		expect(reloadedChat!.messages.length).toBe(initialMsgCount + 4);
		const contents = reloadedChat!.messages.map((m) => m.content);
		expect(contents).toContain("Concurrent msg 1");
		expect(contents).toContain("Concurrent msg 2");
		expect(contents).toContain("Concurrent msg 3");
		expect(contents).toContain("Concurrent msg 4");
	});

	it("rolls back all 4 variable scopes on provider error or abort so retry applies EJS/trigger mutations exactly once", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-tx-vars-"));

		let callNumber = 0;
		let mode: "error" | "abort" | "ok" = "error";
		const controllableProvider: LLMProvider = {
			name: "faux",
			async complete(_req: GenerateRequest): Promise<GenerateResult> {
				return {
					content: "ok",
					provider: "faux",
					model: "faux-demo",
					usage: {
						inputTokens: 10,
						outputTokens: 2,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 12,
						cacheHitRate: 0,
					},
				};
			},
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				callNumber++;
				if (mode === "error") {
					yield { type: "error", error: new Error("Simulated upstream 503 failure") };
					return;
				}
				if (mode === "abort") {
					yield { type: "text_delta", text: "partial..." };
					await new Promise<void>((resolve) => {
						if (req.signal?.aborted) {
							resolve();
							return;
						}
						req.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return;
				}
				yield { type: "text_delta", text: "Committed reply" };
				yield {
					type: "done",
					content: "Committed reply",
					usage: {
						inputTokens: 10,
						outputTokens: 4,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 14,
						cacheHitRate: 0,
					},
				};
			},
		};

		const aiClient = new AIBridgeClient([controllableProvider]);
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1", aiClient });
		await server.store.init();

		const char: CharacterCard = {
			id: "tx-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "TxAria",
			description: "Test character",
			personality: "",
			scenario: "",
			firstMes: "Hello",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		};
		await server.store.saveCharacter(char);

		const inputTrigger: TriggerScript = {
			comment: "Increment input counter",
			type: "input",
			conditions: [],
			effect: [{ type: "setvar", operator: "+=", var: "input_hits", value: "1" }],
		};
		await server.store.saveTriggerScripts(char.id, [inputTrigger]);

		const preset: Preset = {
			id: "tx-preset",
			name: "TxPreset",
			promptBlocks: [
				{
					identifier: "ejs-mutator",
					name: "EJS Mutator",
					role: "system",
					enabled: true,
					tier: 2,
					content: [
						"<% setvar('gold', Number(getvar('gold') || 100) - 10); %>",
						"<% setvar('global_turns', Number(getvar('global_turns', { scope: 'global' }) || 0) + 1, { scope: 'global' }); %>",
						"<% setvar('char_xp', Number(getvar('char_xp', { scope: 'character' }) || 0) + 5, { scope: 'character' }); %>",
						"<% setvar('preset_uses', Number(getvar('preset_uses', { scope: 'preset' }) || 0) + 1, { scope: 'preset' }); %>",
						"Gold now: <%= getvar('gold') %>",
					].join("\n"),
				},
			],
		};
		await server.store.savePreset(preset);

		// Seed known pre-turn state across all 4 scopes
		await server.store.saveGlobalVariables({ global_turns: 10 });
		await server.store.saveScopedVariables("character", char.id, { char_xp: 20 });
		await server.store.saveScopedVariables("preset", preset.id, { preset_uses: 30 });

		const chat = await server.orchestrator.createChat({ characterId: char.id, presetId: preset.id, title: "Tx Test" });
		await server.store.chatStore.replaceVariables(chat.id, { gold: 100, input_hits: 0 }, "chat");
		const initialMessages = (await server.store.getChat(chat.id))!.messages.length;

		// 1. Provider error -> must roll back user message AND all 4 variable scopes
		mode = "error";
		const errEvents: string[] = [];
		for await (const ev of server.orchestrator.generateStream(chat.id, { userInput: "Buy sword" })) {
			errEvents.push(ev.event);
		}
		expect(errEvents).toContain("error");
		expect((await server.store.getChat(chat.id))!.messages.length).toBe(initialMessages);
		expect((await server.store.getChat(chat.id))!.variables).toEqual({ gold: 100, input_hits: 0 });
		expect(await server.store.getGlobalVariables()).toEqual({ global_turns: 10 });
		expect(await server.store.getScopedVariables("character", char.id)).toEqual({ char_xp: 20 });
		expect(await server.store.getScopedVariables("preset", preset.id)).toEqual({ preset_uses: 30 });

		// 2. Mid-stream abort -> must also roll back user message AND all 4 variable scopes
		mode = "abort";
		const ac = new AbortController();
		const abortEvents: string[] = [];
		for await (const ev of server.orchestrator.generateStream(chat.id, {
			userInput: "Buy shield",
			signal: ac.signal,
		})) {
			abortEvents.push(ev.event);
			if (ev.event === "token") {
				ac.abort();
			}
		}
		expect(abortEvents).toContain("error");
		expect((await server.store.getChat(chat.id))!.messages.length).toBe(initialMessages);
		expect((await server.store.getChat(chat.id))!.variables).toEqual({ gold: 100, input_hits: 0 });
		expect(await server.store.getGlobalVariables()).toEqual({ global_turns: 10 });
		expect(await server.store.getScopedVariables("character", char.id)).toEqual({ char_xp: 20 });
		expect(await server.store.getScopedVariables("preset", preset.id)).toEqual({ preset_uses: 30 });

		// 3. Retry succeeds -> mutations across all 4 scopes are applied EXACTLY ONCE
		mode = "ok";
		const okEvents: string[] = [];
		for await (const ev of server.orchestrator.generateStream(chat.id, { userInput: "Buy sword" })) {
			okEvents.push(ev.event);
		}
		expect(okEvents).toContain("done");
		expect(callNumber).toBe(3);
		expect((await server.store.getChat(chat.id))!.messages.length).toBe(initialMessages + 2);
		expect((await server.store.getChat(chat.id))!.variables).toEqual({ gold: 90, input_hits: "1" });
		expect(await server.store.getGlobalVariables()).toEqual({ global_turns: 11 });
		expect(await server.store.getScopedVariables("character", char.id)).toEqual({ char_xp: 25 });
		expect(await server.store.getScopedVariables("preset", preset.id)).toEqual({ preset_uses: 31 });
	});

	it("partitions replaceTavernRegexes by owning scope so global and module scripts are never copied into character files", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-regex-scope-"));
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1" });
		const { url: baseUrl } = await server.start();

		const char: CharacterCard = {
			id: "regex-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "RegexAria",
			description: "Test",
			personality: "",
			scenario: "",
			firstMes: "Hi",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		};
		await server.store.saveCharacter(char);

		const makeRegex = (id: string, name: string): RegexScript => ({
			id,
			scriptName: name,
			findRegex: id,
			replaceString: `${id}-replaced`,
			trimStrings: [],
			placement: ["ai_output"],
			disabled: false,
			markdownOnly: false,
			promptOnly: false,
			runOnEdit: false,
			substituteRegex: 0,
		});

		const globalScript = makeRegex("rx-global", "Global Rule");
		const moduleScript = makeRegex("rx-mod", "Module Rule");
		const charScript = makeRegex("rx-char", "Char Rule");

		await server.store.saveRegexScripts("global", [globalScript]);
		await server.store.saveModule({
			id: "mod-1",
			name: "Mod 1",
			description: "",
			enabled: true,
			regexScripts: [moduleScript],
			triggerScripts: [],
			assetKeys: [],
			createdAt: Date.now(),
		});
		await server.store.saveRegexScripts("mod-1", [moduleScript]);
		await server.store.saveRegexScripts(char.id, [charScript]);

		const chat = await server.orchestrator.createChat({ characterId: char.id, title: "Regex Scope Chat" });

		// 1. getTavernRegexes returns all 3 with explicit owning scopes
		const listRes = await postRpc(baseUrl, chat.id, "getTavernRegexes", []);
		const scripts = listRes.result as RegexScript[];
		expect(scripts.find((s) => s.id === "rx-global")?.scope).toBe("global");
		expect(scripts.find((s) => s.id === "rx-mod")?.scope).toBe("module:mod-1");
		expect(scripts.find((s) => s.id === "rx-char")?.scope).toBe(`character:${char.id}`);

		// 2. replaceTavernRegexes adding a new character script must NOT copy global or module scripts into <character.id>.json
		const addedCharScript = makeRegex("rx-char-new", "Added Char Rule");
		const replaceRes = await postRpc(baseUrl, chat.id, "replaceTavernRegexes", [[...scripts, addedCharScript]]);
		expect(replaceRes.error).toBeUndefined();

		const persistedCharScripts = await server.store.listRegexScripts(char.id);
		const persistedIds = persistedCharScripts.map((s) => s.id);
		expect(persistedIds).toEqual(["rx-char", "rx-char-new"]);
		expect(persistedIds).not.toContain("rx-global");
		expect(persistedIds).not.toContain("rx-mod");

		// 3. Disabling mod-1 and reloading removes rx-mod cleanly (no ghost duplicate in character file)
		await server.store.updateModule("mod-1", { enabled: false });
		const afterDisableRes = await postRpc(baseUrl, chat.id, "getTavernRegexes", []);
		const afterDisableIds = (afterDisableRes.result as RegexScript[]).map((s) => s.id);
		expect(afterDisableIds).toContain("rx-global");
		expect(afterDisableIds).toContain("rx-char");
		expect(afterDisableIds).toContain("rx-char-new");
		expect(afterDisableIds).not.toContain("rx-mod");
	});

	it("propagates custom settings.userName and settings.userPersona uniformly across all orchestrator pipeline stages", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-persona-"));

		let capturedPromptText = "";
		const spyProvider: LLMProvider = {
			name: "faux",
			async complete(_req: GenerateRequest): Promise<GenerateResult> {
				return {
					content: "ok",
					provider: "faux",
					model: "faux-demo",
					usage: {
						inputTokens: 10,
						outputTokens: 2,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 12,
						cacheHitRate: 0,
					},
				};
			},
			async *stream(req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				capturedPromptText = req.compiledPrompt.allMessages.map((m) => m.content).join("\n---\n");
				yield { type: "text_delta", text: "OUT_USER_TAG" };
				yield {
					type: "done",
					content: "OUT_USER_TAG",
					usage: {
						inputTokens: 10,
						outputTokens: 4,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 14,
						cacheHitRate: 0,
					},
				};
			},
		};

		const aiClient = new AIBridgeClient([spyProvider]);
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1", aiClient });
		const { url: baseUrl } = await server.start();

		// Configure custom userName & userPersona via Settings API
		const settingsRes = await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userName: "Captain Nova",
				userPersona: "Veteran starship navigator",
			}),
		});
		expect(settingsRes.status).toBe(200);

		const char: CharacterCard = {
			id: "persona-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Aria",
			description: "Companion for {{user}}",
			personality: "",
			scenario: "",
			firstMes: "Welcome aboard, {{user}}! DISP_TAG",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		};
		await server.store.saveCharacter(char);

		const regexScripts: RegexScript[] = [
			{
				id: "rx-in",
				scriptName: "EditInput",
				findRegex: "IN_TAG",
				replaceString: "in:{{user}}",
				trimStrings: [],
				placement: ["user_input"],
				disabled: false,
				markdownOnly: false,
				promptOnly: false,
				runOnEdit: false,
				substituteRegex: 1,
				scope: `character:${char.id}`,
			},
			{
				id: "rx-proc",
				scriptName: "EditProcess",
				findRegex: "PROC_TAG",
				replaceString: "proc:{{user}}",
				trimStrings: [],
				placement: ["user_input", "prompt"],
				disabled: false,
				markdownOnly: false,
				promptOnly: true,
				runOnEdit: false,
				substituteRegex: 1,
				scope: `character:${char.id}`,
			},
			{
				id: "rx-out",
				scriptName: "EditOutput",
				findRegex: "OUT_USER_TAG",
				replaceString: "out:{{user}} DISP_TAG",
				trimStrings: [],
				placement: ["ai_output"],
				disabled: false,
				markdownOnly: false,
				promptOnly: false,
				runOnEdit: false,
				substituteRegex: 1,
				scope: `character:${char.id}`,
			},
			{
				id: "rx-disp",
				scriptName: "EditDisplay",
				findRegex: "DISP_TAG",
				replaceString: "disp:{{user}}",
				trimStrings: [],
				placement: ["ai_output"],
				disabled: false,
				markdownOnly: true,
				promptOnly: false,
				runOnEdit: false,
				substituteRegex: 1,
				scope: `character:${char.id}`,
			},
		];
		await server.store.saveRegexScripts(char.id, regexScripts);

		const luaTrigger: TriggerScript = {
			comment: "Read persona in trigger",
			type: "manual",
			conditions: [],
			effect: [
				{
					type: "triggerlua",
					code: `
function onButtonClick(triggerId, data)
  setChatVar(triggerId, "p_name", getPersonaName(triggerId))
  setChatVar(triggerId, "p_desc", getPersonaDescription(triggerId))
end
`,
				},
			],
		};
		await server.store.saveTriggerScripts(char.id, [luaTrigger]);

		// 1. createChat + prepareDisplayContext
		const chat = await server.orchestrator.createChat({ characterId: char.id, title: "Persona Consistency" });
		expect(chat.messages[0].content).toContain("Welcome aboard, Captain Nova!");
		expect(chat.messages[0].displayContent).toContain("disp:Captain Nova");

		// 2. createTavernRuntime (RPC macro substitution)
		const macroRes = await postRpc(baseUrl, chat.id, "substitudeMacros", ["Hello {{user}}"]);
		expect(macroRes.result).toBe("Hello Captain Nova");

		// 3. createTriggerHost (Lua getPersonaName + getPersonaDescription)
		await server.orchestrator.runManualTrigger(chat.id, { triggerName: "check", data: "check" });
		const afterTrigger = await server.store.getChat(chat.id);
		expect(afterTrigger!.variables.p_name).toBe("Captain Nova");
		expect(afterTrigger!.variables.p_desc).toBe("Veteran starship navigator");

		// 4. generateStream (editinput, editprocess, editoutput, persona injection)
		let doneMsg: { content?: string; displayContent?: string } | undefined;
		for await (const ev of server.orchestrator.generateStream(chat.id, {
			userInput: "Check IN_TAG and PROC_TAG",
		})) {
			if (ev.event === "done") {
				doneMsg = (ev.data as { message?: { content?: string; displayContent?: string } }).message;
			}
		}

		expect(capturedPromptText).toContain("in:Captain Nova");
		expect(capturedPromptText).toContain("proc:Captain Nova");
		expect(capturedPromptText).toContain("Veteran starship navigator");
		expect(doneMsg?.content).toContain("out:Captain Nova");
		expect(doneMsg?.displayContent).toContain("disp:Captain Nova");
	});

	it("prevents updateTavernRegexesWith from duplicating global or module scripts into character or global regex files", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-update-regex-scope-"));
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1" });
		await server.store.init();

		const char: CharacterCard = {
			id: "update-regex-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "UpdateRegexAria",
			description: "Test",
			personality: "",
			scenario: "",
			firstMes: "Hi",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		};
		await server.store.saveCharacter(char);

		const makeRegex = (id: string, name: string): RegexScript => ({
			id,
			scriptName: name,
			findRegex: id,
			replaceString: `${id}-replaced`,
			trimStrings: [],
			placement: ["ai_output"],
			disabled: false,
			markdownOnly: false,
			promptOnly: false,
			runOnEdit: false,
			substituteRegex: 0,
		});

		const globalScript = makeRegex("rx-global", "Global Rule");
		const moduleScript = makeRegex("rx-mod", "Module Rule");
		const charScript = makeRegex("rx-char", "Char Rule");

		await server.store.saveRegexScripts("global", [globalScript]);
		await server.store.saveModule({
			id: "mod-update-1",
			name: "Mod Update 1",
			description: "",
			enabled: true,
			regexScripts: [moduleScript],
			triggerScripts: [],
			assetKeys: [],
			createdAt: Date.now(),
		});
		await server.store.saveRegexScripts("mod-update-1", [moduleScript]);
		await server.store.saveRegexScripts(char.id, [charScript]);

		const chat = await server.orchestrator.createChat({ characterId: char.id, title: "Update Regex Scope Chat" });
		const session = (await server.store.getChat(chat.id))!;
		const loadedScripts = await server.store.listRegexScriptsForCharacter(char.id);

		const host = new InMemoryTavernHost({
			session,
			character: char,
			regexScripts: loadedScripts,
		});
		const helper = new TavernHelper(host);

		// 1. Scoped character update must only see character scripts and must NOT duplicate global/module scripts into <character.id>.json
		const charSnapshot = captureRuntimeSnapshot(session, host, char, []);
		let seenCharIds: string[] = [];
		helper.updateTavernRegexesWith(
			(list) => {
				seenCharIds = list.map((s) => s.id);
				return list;
			},
			{ scope: "character" },
		);
		await persistRuntimeMutations(server.store, chat.id, session, host, char, undefined, charSnapshot);

		expect(seenCharIds).toEqual(["rx-char"]);
		expect((await server.store.listRegexScripts(char.id)).map((s) => s.id)).toEqual(["rx-char"]);
		expect((await server.store.listRegexScripts("global")).map((s) => s.id)).toEqual(["rx-global"]);

		// 2. Scoped global update must only see global scripts and must NOT duplicate character/module scripts into global.json
		const globalSnapshot = captureRuntimeSnapshot(session, host, char, []);
		let seenGlobalIds: string[] = [];
		helper.updateTavernRegexesWith(
			(list) => {
				seenGlobalIds = list.map((s) => s.id);
				return list;
			},
			{ scope: "global" },
		);
		await persistRuntimeMutations(server.store, chat.id, session, host, char, undefined, globalSnapshot);

		expect(seenGlobalIds).toEqual(["rx-global"]);
		expect((await server.store.listRegexScripts("global")).map((s) => s.id)).toEqual(["rx-global"]);
		expect((await server.store.listRegexScripts(char.id)).map((s) => s.id)).toEqual(["rx-char"]);
		expect(host.getRegexScripts().map((s) => s.id)).toEqual(["rx-global", "rx-mod", "rx-char"]);
	});

	it("rolls back appended user message and all 4 variable scopes on early generator break and pre-stream template throw", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-p1-finally-rollback-"));

		const streamingProvider: LLMProvider = {
			name: "faux",
			async complete(_req: GenerateRequest): Promise<GenerateResult> {
				return {
					content: "ok",
					provider: "faux",
					model: "faux-demo",
					usage: {
						inputTokens: 10,
						outputTokens: 2,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 12,
						cacheHitRate: 0,
					},
				};
			},
			async *stream(_req: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
				yield { type: "text_delta", text: "First chunk" };
				yield { type: "text_delta", text: " second chunk" };
				yield {
					type: "done",
					content: "First chunk second chunk",
					usage: {
						inputTokens: 10,
						outputTokens: 4,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: 14,
						cacheHitRate: 0,
					},
				};
			},
		};

		const aiClient = new AIBridgeClient([streamingProvider]);
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1", aiClient });
		await server.store.init();

		const char: CharacterCard = {
			id: "finally-tx-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "FinallyAria",
			description: "Test character",
			personality: "",
			scenario: "",
			firstMes: "Hello",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		};
		await server.store.saveCharacter(char);

		const inputTrigger: TriggerScript = {
			comment: "Increment input counter",
			type: "input",
			conditions: [],
			effect: [{ type: "setvar", operator: "+=", var: "input_hits", value: "1" }],
		};
		await server.store.saveTriggerScripts(char.id, [inputTrigger]);

		const preset: Preset = {
			id: "finally-tx-preset",
			name: "FinallyTxPreset",
			promptBlocks: [
				{
					identifier: "ejs-mutator",
					name: "EJS Mutator",
					role: "system",
					enabled: true,
					tier: 2,
					content: [
						"<% setvar('gold', Number(getvar('gold') || 100) - 10); %>",
						"<% setvar('global_turns', Number(getvar('global_turns', { scope: 'global' }) || 0) + 1, { scope: 'global' }); %>",
						"<% setvar('char_xp', Number(getvar('char_xp', { scope: 'character' }) || 0) + 5, { scope: 'character' }); %>",
						"<% setvar('preset_uses', Number(getvar('preset_uses', { scope: 'preset' }) || 0) + 1, { scope: 'preset' }); %>",
						"Gold now: <%= getvar('gold') %>",
					].join("\n"),
				},
			],
		};
		await server.store.savePreset(preset);

		await server.store.saveGlobalVariables({ global_turns: 10 });
		await server.store.saveScopedVariables("character", char.id, { char_xp: 20 });
		await server.store.saveScopedVariables("preset", preset.id, { preset_uses: 30 });

		const chat = await server.orchestrator.createChat({
			characterId: char.id,
			presetId: preset.id,
			title: "Finally Rollback Test",
		});
		await server.store.chatStore.replaceVariables(chat.id, { gold: 100, input_hits: 0 }, "chat");
		const initialMessages = (await server.store.getChat(chat.id))!.messages.length;

		// 1. Early `break` out of generateStream without aborting options.signal -> must roll back user message & all 4 variable scopes
		let sawToken = false;
		for await (const ev of server.orchestrator.generateStream(chat.id, { userInput: "Early break turn" })) {
			if (ev.event === "token") {
				sawToken = true;
				break;
			}
		}
		expect(sawToken).toBe(true);
		expect((await server.store.getChat(chat.id))!.messages.length).toBe(initialMessages);
		expect((await server.store.getChat(chat.id))!.variables).toEqual({ gold: 100, input_hits: 0 });
		expect(await server.store.getGlobalVariables()).toEqual({ global_turns: 10 });
		expect(await server.store.getScopedVariables("character", char.id)).toEqual({ char_xp: 20 });
		expect(await server.store.getScopedVariables("preset", preset.id)).toEqual({ preset_uses: 30 });

		// 2. Pre-stream template/hook throw after appending user message & mutating all 4 scopes -> must roll back cleanly
		const compileSpy = vi
			.spyOn(PromptTemplatePlugin.prototype, "compileWithTemplates")
			.mockImplementationOnce(async (input) => {
				if (input.variables) {
					input.variables.chat.gold = 42;
					input.variables.global.global_turns = 99;
					input.variables.character.char_xp = 99;
					input.variables.preset.preset_uses = 99;
				}
				throw new Error("Simulated pre-stream template failure");
			});
		try {
			await expect(
				(async () => {
					for await (const _ev of server.orchestrator.generateStream(chat.id, { userInput: "Throwing turn" })) {
						// consume
					}
				})(),
			).rejects.toThrow("Simulated pre-stream template failure");
		} finally {
			compileSpy.mockRestore();
		}

		expect((await server.store.getChat(chat.id))!.messages.length).toBe(initialMessages);
		expect((await server.store.getChat(chat.id))!.variables).toEqual({ gold: 100, input_hits: 0 });
		expect(await server.store.getGlobalVariables()).toEqual({ global_turns: 10 });
		expect(await server.store.getScopedVariables("character", char.id)).toEqual({ char_xp: 20 });
		expect(await server.store.getScopedVariables("preset", preset.id)).toEqual({ preset_uses: 30 });

		// 3. Subsequent normal turn still acquires lock and commits mutations exactly once
		const okEvents: string[] = [];
		for await (const ev of server.orchestrator.generateStream(chat.id, { userInput: "Committed turn" })) {
			okEvents.push(ev.event);
		}
		expect(okEvents).toContain("done");
		expect((await server.store.getChat(chat.id))!.messages.length).toBe(initialMessages + 2);
		expect((await server.store.getChat(chat.id))!.variables).toEqual({ gold: 90, input_hits: "1" });
		expect(await server.store.getGlobalVariables()).toEqual({ global_turns: 11 });
		expect(await server.store.getScopedVariables("character", char.id)).toEqual({ char_xp: 25 });
		expect(await server.store.getScopedVariables("preset", preset.id)).toEqual({ preset_uses: 31 });
	});
});
