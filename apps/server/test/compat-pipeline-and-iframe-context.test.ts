import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FauxProvider, type GenerateRequest, type GenerateResult } from "@pi-sillytavern/ai-bridge";
import type { CharacterCard, Lorebook, RegexScript, TriggerScript } from "@pi-sillytavern/core";
import { PromptTemplatePlugin } from "@pi-sillytavern/plugin-compat";
import type { CompiledPrompt } from "@pi-sillytavern/prompt-engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

class RecordingFauxProvider extends FauxProvider {
	readonly capturedCompletes: CompiledPrompt[] = [];

	override async complete(request: GenerateRequest): Promise<GenerateResult> {
		this.capturedCompletes.push(structuredClone(request.compiledPrompt));
		return super.complete(request);
	}
}

describe("P1 Regression Suite: Shared Compat Prompt Pipeline & Historical Iframe/Message Context", () => {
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

	async function postRpc(
		baseUrl: string,
		chatId: string,
		method: string,
		args: unknown[] = [],
		context?: { messageId?: string; iframeName?: string },
	) {
		const res = await fetch(`${baseUrl}/api/chats/${chatId}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				kind: "request",
				id: `req-${method}-${Math.random().toString(36).slice(2)}`,
				method,
				args,
				...(context ? { context } : {}),
			}),
		});
		expect(res.status).toBe(200);
		return (await res.json()) as {
			result?: unknown;
			error?: { message: string; code: string };
			events?: Array<{ event: string; args: unknown[] }>;
		};
	}

	function createCompatCharacter(): CharacterCard {
		const book: Lorebook = {
			id: "lb-compat-1",
			name: "CompatBook",
			entries: [
				{
					uid: "init-vars",
					keys: [],
					secondaryKeys: [],
					comment: "[InitialVariables]",
					content: '{"hp": 100, "mood": "focused"}',
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
				{
					uid: "ejs-status",
					keys: [],
					secondaryKeys: [],
					comment: "DynamicStatus",
					content: "EJS_STATUS: HP=<%= getvar('hp') %> MOOD=<%= getvar('mood') %><% setvar('ejsCompiled', true) %>",
					constant: true,
					selective: false,
					insertionOrder: 10,
					enabled: true,
				},
			],
		};

		return {
			id: "char-compat-1",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Lyra",
			description: "Lyra greets {{user}} warmly.",
			personality: "Sharp and observant",
			scenario: "A starlit observatory shared with {{user}}.",
			firstMes: "Welcome to the observatory.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "You are {{char}}, speaking with {{user}}.",
			postHistoryInstructions: "Stay in character as Lyra.",
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			alternateGreetings: [],
			characterBook: book,
			extensions: {},
		};
	}

	it("routes TavernHelper.generate (normal) and generateRaw (raw) through the shared compat pipeline with EJS, CBS, persona, guide, dynamicInjections, regex, hooks, and variable syncing", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-compat-pipeline-"));
		const provider = new RecordingFauxProvider();
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1", fauxProvider: provider });
		const { url: baseUrl } = await server.start();

		const char = createCompatCharacter();
		await server.store.saveCharacter(char);
		await server.store.saveSettings({
			...(await server.store.getSettings()),
			userName: "CaptainNova",
			userPersona: "Veteran astrogator with a silver compass.",
		});

		const regexScripts: RegexScript[] = [
			{
				id: "rx-editprocess-1",
				scriptName: "Replace RAW_TOKEN",
				findRegex: "RAW_TOKEN",
				replaceString: "REGEX_PROCESSED",
				trimStrings: [],
				placement: ["prompt"],
				disabled: false,
				markdownOnly: false,
				promptOnly: true,
				runOnEdit: true,
				substituteRegex: 0,
				scope: `character:${char.id}`,
			},
		];
		await server.store.saveRegexScripts(char.id, regexScripts);

		const triggerScripts: TriggerScript[] = [
			{
				comment: "Append editRequest marker",
				type: "start",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `listenEdit("editRequest", function(id, text)\n  return text .. " [EDIT_REQ_OK]"\nend)`,
					},
				],
			},
		];
		await server.store.saveTriggerScripts(char.id, triggerScripts);

		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: char.id, title: "Compat Pipeline Chat" }),
		});
		const chat = (await chatRes.json()) as { id: string };

		// Set session guide and a persisted dynamic injection via RPC
		await server.orchestrator.setSessionGuide(chat.id, "Keep the pacing tense and mysterious.");
		const injectRes = await postRpc(baseUrl, chat.id, "injectPrompts", [
			[{ id: "quest-hint", content: "QUEST_HINT: Find the hidden star chart.", role: "system" }],
		]);
		expect(injectRes.error).toBeUndefined();

		// 1. Call TavernHelper.generate (normal mode) via RPC
		const genRes = await postRpc(baseUrl, chat.id, "generate", [
			{ user_input: "RAW_TOKEN status check", max_chat_history: 1 },
		]);
		expect(genRes.error).toBeUndefined();
		expect(typeof genRes.result).toBe("string");
		expect(provider.capturedCompletes).toHaveLength(1);

		const normalCompiled = provider.capturedCompletes[0];
		const normalAllText = normalCompiled.allMessages.map((m) => m.content).join("\n---\n");

		// Negative assertions: no unrendered EJS or CBS templates leak to model
		expect(normalAllText).not.toContain("<%=");
		expect(normalAllText).not.toContain("{{user}}");
		expect(normalAllText).not.toContain("{{char}}");
		expect(normalAllText).not.toContain("RAW_TOKEN");

		// Positive assertions: full compat pipeline applied
		expect(normalAllText).toContain("You are Lyra, speaking with CaptainNova.");
		expect(normalAllText).toContain("EJS_STATUS: HP=100 MOOD=focused");
		expect(normalAllText).toContain("Veteran astrogator with a silver compass.");
		expect(normalAllText).toContain("Keep the pacing tense and mysterious.");
		expect(normalAllText).toContain("QUEST_HINT: Find the hidden star chart.");
		expect(normalAllText).toContain("REGEX_PROCESSED status check");
		expect(normalAllText).toContain("[EDIT_REQ_OK]");
		expect(normalAllText).toContain("Stay in character as Lyra.");

		// Verify EJS setvar('ejsCompiled', true) was synced back to live host and persisted to session.variables
		const varsAfterGen = await postRpc(baseUrl, chat.id, "getVariables", [{ type: "chat" }]);
		expect((varsAfterGen.result as Record<string, unknown>).ejsCompiled).toBe(true);
		const reloadedSession = await server.store.getChat(chat.id);
		expect(reloadedSession?.variables.ejsCompiled).toBe(true);

		// 2. Call TavernHelper.generateRaw (raw mode) via RPC
		const rawRes = await postRpc(baseUrl, chat.id, "generateRaw", [
			{
				ordered_prompts: [
					{ role: "system", content: "RAW_SYS HP=<%= getvar('hp') %> CHAR={{char}}<% setvar('rawRan', 7) %>" },
					"user_input",
				],
				user_input: "RAW_TOKEN for {{user}}",
			},
		]);
		expect(rawRes.error).toBeUndefined();
		expect(provider.capturedCompletes).toHaveLength(2);

		const rawCompiled = provider.capturedCompletes[1];
		expect(rawCompiled.tier0.blocks).toHaveLength(0);
		expect(rawCompiled.tier1.messages).toHaveLength(0);
		expect(rawCompiled.allMessages.map((m) => m.role)).toEqual(["system", "user"]);

		const rawSysText = rawCompiled.allMessages[0].content;
		const rawUserText = rawCompiled.allMessages[1].content;

		// Preserves raw prompt layout without injecting character/persona boilerplate
		expect(rawSysText).toContain("RAW_SYS HP=100 CHAR=Lyra");
		expect(rawSysText).toContain("[EDIT_REQ_OK]");
		expect(rawSysText).not.toContain("Veteran astrogator");
		expect(rawSysText).not.toContain("starlit observatory");
		expect(rawSysText).not.toContain("<%=");
		expect(rawSysText).not.toContain("{{char}}");

		expect(rawUserText).toContain("REGEX_PROCESSED for CaptainNova");
		expect(rawUserText).toContain("[EDIT_REQ_OK]");
		expect(rawUserText).not.toContain("RAW_TOKEN");
		expect(rawUserText).not.toContain("{{user}}");

		// Verify raw-mode EJS setvar('rawRan', 7) synced back to session.variables
		const varsAfterRaw = await postRpc(baseUrl, chat.id, "getVariables", [{ type: "chat" }]);
		expect((varsAfterRaw.result as Record<string, unknown>).rawRan).toBe(7);
	});

	it("guards against recursive editRequest loops when trigger runCommand invokes generation and preserves main-turn Tier 0/1 prefix cache stability", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-reentrancy-cache-"));
		const provider = new RecordingFauxProvider();
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1", fauxProvider: provider });
		await server.start();

		const char = createCompatCharacter();
		await server.store.saveCharacter(char);
		await server.store.saveTriggerScripts(char.id, [
			{
				comment: "editRequest marker",
				type: "start",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `listenEdit("editRequest", function(id, text)\n  return text .. " [REQ_HOOK]"\nend)`,
					},
				],
			},
			{
				comment: "triggerGen",
				type: "manual",
				conditions: [],
				effect: [
					{
						type: "command",
						command: "/gen Hello from trigger",
						value: "/gen Hello from trigger",
					},
				],
			},
		]);

		const created = await server.orchestrator.createChat({ characterId: char.id, title: "Reentrancy & Cache" });

		// Manual trigger calling runCommand("/gen ...") must complete cleanly without editRequest recursion
		const manualRes = await server.orchestrator.runManualTrigger(created.id, { triggerName: "triggerGen" });
		expect(manualRes.result.warnings).toEqual([]);
		expect(provider.capturedCompletes).toHaveLength(1);
		// Because generation ran inside a trigger context, editRequest hook was skipped (re-entrancy guard)
		const triggerGenText = provider.capturedCompletes[0].allMessages.map((m) => m.content).join("\n");
		expect(triggerGenText).toContain("EJS_STATUS: HP=100 MOOD=focused");
		expect(triggerGenText).not.toContain("[REQ_HOOK]");

		// Main turn 1 & turn 2: Tier 0 and Tier 1 prefix cache stability must hold even with editRequest active
		for await (const _evt of server.orchestrator.generateStream(created.id, { userInput: "First turn" })) {
			// consume stream
		}
		for await (const _evt of server.orchestrator.generateStream(created.id, { userInput: "Second turn" })) {
			// consume stream
		}
		const diag = server.orchestrator.getCacheDiagnostics(created.id);
		expect(diag.turns).toHaveLength(2);
		expect(diag.turns[1].tier0Preserved).toBe(true);
		expect(diag.turns[1].tier1PrefixPreserved).toBe(true);
	});

	it("binds historical iframe RPC context per call, resets after completion, and renders per-message variables without cross-turn bleed", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-iframe-context-"));
		server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1" });
		const { url: baseUrl } = await server.start();

		const statusLorebook: Lorebook = {
			id: "lb-render-status",
			name: "RenderStatusBook",
			entries: [
				{
					uid: "render-after-card",
					keys: [],
					secondaryKeys: [],
					comment: "[RENDER:AFTER]",
					content:
						"CARD_HP=<%= getvar('hp', { scope: 'message' }) %> CARD_TAG=<%= getvar('tag', { scope: 'message' }) %>",
					constant: false,
					selective: false,
					insertionOrder: 1,
					enabled: true,
				},
			],
		};

		const char: CharacterCard = {
			...createCompatCharacter(),
			id: "char-render-ctx",
			characterBook: statusLorebook,
		};
		await server.store.saveCharacter(char);

		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: char.id, title: "Historical Context Chat" }),
		});
		const chat = (await chatRes.json()) as { id: string; messages: Array<{ id: string }> };
		const msg0Id = chat.messages[0].id;

		// Set Turn 0 message variables (on active swipe & message)
		const sessionBefore = (await server.store.getChat(chat.id))!;
		const msg0 = sessionBefore.messages[0];
		await server.store.chatStore.updateMessage(chat.id, msg0Id, {
			variables: { hp: 100, tag: "TURN_ZERO" },
			swipes: msg0.swipes.map((s, idx) =>
				idx === msg0.swipeId ? { ...s, variables: { hp: 100, tag: "TURN_ZERO" } } : s,
			),
		});

		// Append Turn 1 with distinct variables
		const now = Date.now();
		const msg1Id = "msg-turn-1";
		await server.store.chatStore.appendMessage(
			chat.id,
			{
				id: msg1Id,
				role: "assistant",
				name: char.name,
				content: "Second turn message.",
				swipes: [
					{ id: "sw-1", content: "Second turn message.", createdAt: now, variables: { hp: 42, tag: "TURN_ONE" } },
				],
				swipeId: 0,
				variables: { hp: 42, tag: "TURN_ONE" },
				createdAt: now,
			},
			now,
		);

		// 1. renderSessionView must render each turn's own message variables (NO cross-turn bleed!)
		// and preserve null-prototype ScopedVariables across per-message render-hook clones
		const prepareSpy = vi.spyOn(PromptTemplatePlugin.prototype, "prepareRenderContext");
		let viewRes: Response;
		try {
			viewRes = await fetch(`${baseUrl}/api/chats/${chat.id}`);
		} finally {
			const calls = [...prepareSpy.mock.calls];
			prepareSpy.mockRestore();
			// 1 initial prepareDisplayContext + 1 per message (2 messages) because [RENDER:AFTER] sets hasRenderHooks=true
			expect(calls.length).toBeGreaterThanOrEqual(3);
			for (const [renderCtx] of calls) {
				expect(renderCtx?.variables).toBeDefined();
				expect(Object.getPrototypeOf(renderCtx?.variables)).toBeNull();
			}
		}
		const view = (await viewRes.json()) as {
			messages: Array<{ id: string; displayContent: string; variables?: Record<string, unknown> }>;
		};
		expect(view.messages).toHaveLength(2);
		expect(view.messages[0].displayContent).toContain("CARD_HP=100 CARD_TAG=TURN_ZERO");
		expect(view.messages[0].displayContent).not.toContain("TURN_ONE");
		expect(view.messages[1].displayContent).toContain("CARD_HP=42 CARD_TAG=TURN_ONE");
		expect(view.messages[1].displayContent).not.toContain("TURN_ZERO");

		// 2. Historical iframe at Turn 0 calling RPCs with verified context
		const turn0Ctx = { messageId: msg0Id, iframeName: "iframe-turn-0-block-0" };
		expect((await postRpc(baseUrl, chat.id, "getCurrentMessageId", [], turn0Ctx)).result).toBe(0);
		expect((await postRpc(baseUrl, chat.id, "getIframeName", [], turn0Ctx)).result).toBe("iframe-turn-0-block-0");
		expect((await postRpc(baseUrl, chat.id, "getVariables", [{ type: "message" }], turn0Ctx)).result).toEqual({
			hp: 100,
			tag: "TURN_ZERO",
		});
		expect(
			((await postRpc(baseUrl, chat.id, "getAllVariables", [], turn0Ctx)).result as Record<string, unknown>).hp,
		).toBe(100);
		// Explicit "latest" still targets Turn 1 even from Turn 0's iframe
		expect(
			(
				(await postRpc(baseUrl, chat.id, "getAllVariables", [{ message_id: "latest" }], turn0Ctx)).result as Record<
					string,
					unknown
				>
			).hp,
		).toBe(42);

		// triggerSlash from Turn 0 resolves Turn 0's message variable
		expect(
			(await postRpc(baseUrl, chat.id, "triggerSlash", ["/echo {{get_message_variable::hp}}"], turn0Ctx)).result,
		).toBe("100");

		// replaceVariables on Turn 0 mutates ONLY Turn 0; Turn 1 remains untouched
		const replaceRes = await postRpc(
			baseUrl,
			chat.id,
			"replaceVariables",
			[{ hp: 88, tag: "TURN_ZERO_UPDATED" }, { type: "message" }],
			turn0Ctx,
		);
		expect(replaceRes.error).toBeUndefined();

		const turn1Vars = await postRpc(baseUrl, chat.id, "getVariables", [{ type: "message" }], {
			messageId: msg1Id,
			iframeName: "iframe-turn-1-block-0",
		});
		expect(turn1Vars.result).toEqual({ hp: 42, tag: "TURN_ONE" });

		// 3. Subsequent RPC WITHOUT context must NOT inherit Turn 0's currentMessageId or iframeName
		expect((await postRpc(baseUrl, chat.id, "getCurrentMessageId", [])).result).toBe(1);
		expect((await postRpc(baseUrl, chat.id, "getIframeName", [])).result).toBe("TH-message--0--0");

		// 4. Stale or deleted messageId in context MUST fail closed with STALE_MESSAGE_CONTEXT
		// without falling back to the latest turn or mutating another message's variables
		const staleReadRes = await postRpc(baseUrl, chat.id, "getCurrentMessageId", [], {
			messageId: "non-existent-msg-id",
		});
		expect(staleReadRes.result).toBeUndefined();
		expect(staleReadRes.error).toEqual({
			code: "STALE_MESSAGE_CONTEXT",
			message: 'Message "non-existent-msg-id" no longer exists',
		});

		const staleMutateRes = await postRpc(
			baseUrl,
			chat.id,
			"replaceVariables",
			[{ hp: 999, tag: "CORRUPTED" }, { type: "message" }],
			{ messageId: "non-existent-msg-id", iframeName: "stale-iframe" },
		);
		expect(staleMutateRes.result).toBeUndefined();
		expect(staleMutateRes.error).toEqual({
			code: "STALE_MESSAGE_CONTEXT",
			message: 'Message "non-existent-msg-id" no longer exists',
		});

		// Delete Turn 0 and verify its stale iframe context also fails closed without touching Turn 1
		await server.store.chatStore.deleteMessage(chat.id, msg0Id);
		const deletedMutateRes = await postRpc(
			baseUrl,
			chat.id,
			"insertOrAssignVariables",
			[{ hp: 1, tag: "OVERWRITTEN_BY_DELETED" }, { type: "message" }],
			turn0Ctx,
		);
		expect(deletedMutateRes.result).toBeUndefined();
		expect(deletedMutateRes.error).toEqual({
			code: "STALE_MESSAGE_CONTEXT",
			message: `Message "${msg0Id}" no longer exists`,
		});

		// Turn 1's variables MUST remain completely untouched
		const turn1AfterStale = await postRpc(baseUrl, chat.id, "getVariables", [{ type: "message" }], {
			messageId: msg1Id,
			iframeName: "iframe-turn-1-block-0",
		});
		expect(turn1AfterStale.result).toEqual({ hp: 42, tag: "TURN_ONE" });
	});

	it("resets targetMsg.variables to {} in memory and persisted storage on regenerate when the new swipe has no message variables", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-regen-swipe-vars-"));
		const faux = new RecordingFauxProvider({
			responses: ["Regenerated response without message variables."],
		});
		server = createServer({
			dataDir: tempDir,
			port: 0,
			host: "127.0.0.1",
			fauxProvider: faux,
		});
		const { url: baseUrl } = await server.start();

		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Regenerate Swipe Variables Reset" }),
		});
		expect(createRes.status).toBe(201);
		const chat = (await createRes.json()) as { id: string };

		const now = Date.now();
		await server.store.chatStore.appendMessage(
			chat.id,
			{
				id: "msg-user-0",
				role: "user",
				name: "User",
				content: "Hello",
				swipes: [{ id: "sw-u-0", content: "Hello", createdAt: now }],
				swipeId: 0,
				createdAt: now,
			},
			now,
		);
		await server.store.chatStore.appendMessage(
			chat.id,
			{
				id: "msg-asst-0",
				role: "assistant",
				name: "Assistant",
				content: "Original swipe with variables",
				swipes: [
					{
						id: "sw-a-0",
						content: "Original swipe with variables",
						variables: { hp: 100, secret: "swipe0-only" },
						createdAt: now + 1,
					},
				],
				swipeId: 0,
				variables: { hp: 100, secret: "swipe0-only" },
				createdAt: now + 1,
			},
			now + 1,
		);

		// Regenerate the assistant message; the new swipe has no message-scoped variables
		const regenRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ regenerate: true }),
		});
		expect(regenRes.status).toBe(200);
		const sseBody = await regenRes.text();
		expect(sseBody).toContain("event: done");

		// Persisted message must have swipeId=1, variables={}, and preserve swipe 0's variables untouched
		const persisted = await server.store.getChat(chat.id);
		const regeneratedMsg = persisted?.messages.find((m) => m.id === "msg-asst-0");
		expect(regeneratedMsg).toBeDefined();
		expect(regeneratedMsg?.swipeId).toBe(1);
		expect(regeneratedMsg?.swipes).toHaveLength(2);
		expect(regeneratedMsg?.swipes[0].variables).toEqual({ hp: 100, secret: "swipe0-only" });
		expect(regeneratedMsg?.swipes[1].variables).toBeUndefined();
		expect(regeneratedMsg?.variables).toEqual({});

		// Reading message variables via RPC on the regenerated message must NOT leak swipe 0's variables
		const varsAfterRegen = await postRpc(baseUrl, chat.id, "getVariables", [{ type: "message" }], {
			messageId: "msg-asst-0",
			iframeName: "iframe-regen-0",
		});
		expect(varsAfterRegen.error).toBeUndefined();
		expect(varsAfterRegen.result).toEqual({});
	});

	it("persists cleared reasoning (undefined) across reload for swipe, regenerate, and setChatMessages", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-clear-reasoning-"));
		const faux = new RecordingFauxProvider({
			responses: ["Regenerated response without reasoning."],
		});
		server = createServer({
			dataDir: tempDir,
			port: 0,
			host: "127.0.0.1",
			fauxProvider: faux,
		});
		const { url: baseUrl } = await server.start();

		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Clear Reasoning Persistence" }),
		});
		expect(createRes.status).toBe(201);
		const chat = (await createRes.json()) as { id: string };

		const now = Date.now();
		await server.store.chatStore.appendMessage(
			chat.id,
			{
				id: "msg-user-0",
				role: "user",
				name: "User",
				content: "Think carefully",
				swipes: [{ id: "sw-u-0", content: "Think carefully", createdAt: now }],
				swipeId: 0,
				createdAt: now,
			},
			now,
		);
		await server.store.chatStore.appendMessage(
			chat.id,
			{
				id: "msg-asst-0",
				role: "assistant",
				name: "Assistant",
				content: "Swipe 0 with reasoning",
				reasoning: "Swipe 0 chain of thought",
				swipes: [
					{
						id: "sw-a-0",
						content: "Swipe 0 with reasoning",
						reasoning: "Swipe 0 chain of thought",
						createdAt: now + 1,
					},
					{
						id: "sw-a-1",
						content: "Swipe 1 without reasoning",
						createdAt: now + 2,
					},
				],
				swipeId: 0,
				createdAt: now + 1,
			},
			now + 1,
		);

		// 1. Swipe from swipe 0 (with reasoning) to swipe 1 (without reasoning)
		const swipeRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "swipe", messageId: "msg-asst-0", swipeId: 1 }),
		});
		expect(swipeRes.status).toBe(200);
		const swipeView = (await swipeRes.json()) as {
			messages: Array<{ id: string; swipeId: number; content: string; reasoning?: string }>;
		};
		const swipedInView = swipeView.messages.find((m) => m.id === "msg-asst-0");
		expect(swipedInView?.swipeId).toBe(1);
		expect(swipedInView?.reasoning).toBeUndefined();

		const persistedAfterSwipe = await server.store.getChat(chat.id);
		const swipedPersisted = persistedAfterSwipe?.messages.find((m) => m.id === "msg-asst-0");
		expect(swipedPersisted?.swipeId).toBe(1);
		expect(swipedPersisted?.reasoning).toBeUndefined();

		// 2. Swipe back to swipe 0 (restoring reasoning), then regenerate without reasoning
		const swipeBackRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "swipe", messageId: "msg-asst-0", swipeId: 0 }),
		});
		expect(swipeBackRes.status).toBe(200);
		const persistedSwipe0 = await server.store.getChat(chat.id);
		expect(persistedSwipe0?.messages.find((m) => m.id === "msg-asst-0")?.reasoning).toBe("Swipe 0 chain of thought");

		const regenRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ regenerate: true }),
		});
		expect(regenRes.status).toBe(200);
		expect(await regenRes.text()).toContain("event: done");

		const persistedAfterRegen = await server.store.getChat(chat.id);
		const regenPersisted = persistedAfterRegen?.messages.find((m) => m.id === "msg-asst-0");
		expect(regenPersisted?.swipeId).toBe(2);
		expect(regenPersisted?.content).toBe("Regenerated response without reasoning.");
		expect(regenPersisted?.reasoning).toBeUndefined();

		// 3. Switch back to swipe 0 (with reasoning), then use RPC setChatMessages to switch to swipe 1 (no reasoning)
		const swipeBackAgainRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "swipe", messageId: "msg-asst-0", swipeId: 0 }),
		});
		expect(swipeBackAgainRes.status).toBe(200);

		const persistedBeforeSetChat = await server.store.getChat(chat.id);
		const asstIdx = persistedBeforeSetChat?.messages.findIndex((m) => m.id === "msg-asst-0") ?? -1;
		expect(asstIdx).toBeGreaterThanOrEqual(0);
		expect(persistedBeforeSetChat?.messages[asstIdx]?.reasoning).toBe("Swipe 0 chain of thought");

		const setMsgRes = await postRpc(baseUrl, chat.id, "setChatMessages", [[{ message_id: asstIdx, swipe_id: 1 }]], {
			messageId: "msg-asst-0",
			iframeName: "iframe-clear-reasoning",
		});
		expect(setMsgRes.error).toBeUndefined();

		const persistedAfterSetChat = await server.store.getChat(chat.id);
		const setChatPersisted = persistedAfterSetChat?.messages.find((m) => m.id === "msg-asst-0");
		expect(setChatPersisted?.swipeId).toBe(1);
		expect(setChatPersisted?.content).toBe("Swipe 1 without reasoning");
		expect(setChatPersisted?.reasoning).toBeUndefined();
	});
});
