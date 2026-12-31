import {
	type CharacterCard,
	type ChatSession,
	EventBus,
	type Lorebook,
	type Preset,
	type RegexScript,
} from "@pi-sillytavern/core";
import { describe, expect, it, vi } from "vitest";
import { InMemoryTavernHost, TavernHelper, tavern_events } from "../src/index.ts";

function createHostFixture() {
	const primaryBook: Lorebook = {
		id: "wb-primary",
		name: "PrimaryLore",
		entries: [
			{
				uid: "e-1",
				keys: ["sword"],
				secondaryKeys: [],
				comment: "Excalibur",
				content: "A legendary blade.",
				constant: false,
				selective: false,
				insertionOrder: 100,
				enabled: true,
			},
		],
	};

	const character: CharacterCard = {
		id: "char-1",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "Knight of Dawn",
		personality: "Resolute",
		scenario: "Castle Courtyard",
		firstMes: "Greetings, traveler.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		characterBook: primaryBook,
		extensions: { worldbooks: ["ExtraLore"] },
	};

	const preset: Preset = {
		id: "preset-1",
		name: "DefaultPreset",
		temperature: 0.7,
		promptBlocks: [],
	};

	const regexScript: RegexScript = {
		id: "rx-1",
		scriptName: "Wrap Status",
		findRegex: "/\\[HP:(\\d+)\\]/g",
		replaceString: "<hp>$1</hp>",
		trimStrings: [],
		placement: ["ai_output"],
		disabled: false,
		markdownOnly: false,
		promptOnly: false,
		runOnEdit: true,
		substituteRegex: 0,
	};

	const generateMock = vi.fn(async (config, mode) => {
		return `[${mode}] ${config.user_input ?? "ok"}`;
	});

	const host = new InMemoryTavernHost({
		character,
		preset,
		regexScripts: [regexScript],
		userName: "Adventurer",
		generate: generateMock,
	});

	const helper = new TavernHelper(host);
	return { host, helper, generateMock };
}

describe("JS-Slash-Runner TavernHelper Runtime API", () => {
	it("supports chat message CRUD, range/negative indexing, swipes, and regex formatting", async () => {
		const { helper } = createHostFixture();
		expect(helper.getLastMessageId()).toBe(-1);

		await helper.createChatMessages([
			{ role: "assistant", message: "Greetings, traveler." },
			{ role: "user", message: "Hello Aria!" },
			{ role: "assistant", message: "Your [HP:90] is strong.", is_hidden: true },
		]);

		expect(helper.getLastMessageId()).toBe(2);
		expect(helper.getChatMessages("0-{{lastMessageId}}")).toHaveLength(3);
		expect(helper.getChatMessages(-1)[0].message).toBe("Your [HP:90] is strong.");
		expect(helper.getChatMessages("0-2", { role: "assistant", hide_state: "unhidden" })).toHaveLength(1);

		await helper.setChatMessages([{ message_id: 1, message: "Edited greeting", data: { mood: "happy" } }]);
		const edited = helper.getChatMessages(1, { include_swipes: true })[0];
		expect(edited.message).toBe("Edited greeting");
		expect(edited.data.mood).toBe("happy");
		expect(edited.swipes).toEqual(["Edited greeting"]);

		const formatted = helper.formatAsTavernRegexedString("Status [HP:90]", "ai_output");
		expect(formatted).toBe("Status <hp>90</hp>");

		await helper.deleteChatMessages([0, 2]);
		expect(helper.getChatMessages()).toHaveLength(1);
		expect(helper.getChatMessages(0)[0].message).toBe("Edited greeting");
	});

	it("supports scoped variables CRUD across global, character, preset, chat, and message scopes", async () => {
		const { helper } = createHostFixture();
		await helper.createChatMessages([{ role: "assistant", message: "Turn 0" }]);

		helper.replaceVariables({ theme: "dark" }, { type: "global" });
		expect(helper.getVariables({ type: "global" })).toEqual({ theme: "dark" });

		helper.insertOrAssignVariables({ stats: { hp: 100, mp: 20 } }, { type: "chat" });
		helper.updateVariablesWith(
			(vars) => {
				(vars.stats as Record<string, number>).hp -= 25;
			},
			{ type: "chat" },
		);
		expect((helper.getVariables().stats as Record<string, number>).hp).toBe(75);

		const delResult = helper.deleteVariable("stats.mp", { type: "chat" });
		expect(delResult.delete_occurred).toBe(true);
		expect((helper.getVariables().stats as Record<string, unknown>).mp).toBeUndefined();

		helper.insertOrAssignVariables({ turnNote: "secret" }, { type: "message", message_id: 0 });
		expect(helper.getVariables({ type: "message", message_id: 0 })).toEqual({ turnNote: "secret" });
	});

	it("supports worldbook / lorebook CRUD and character/preset inspection", () => {
		const { helper } = createHostFixture();
		expect(helper.getWorldbookNames()).toContain("PrimaryLore");
		expect(helper.getCharWorldbookNames()).toEqual({ primary: "PrimaryLore", additional: ["ExtraLore"] });

		const created = helper.createLorebookEntries("PrimaryLore", [{ uid: "e-2", keys: ["shield"], content: "Aegis" }]);
		expect(created).toHaveLength(1);
		expect(helper.getLorebookEntries("PrimaryLore")).toHaveLength(2);

		helper.setLorebookEntries("PrimaryLore", [{ uid: "e-2", content: "Aegis of Dawn" }]);
		expect(helper.getWorldbook("PrimaryLore").find((e) => e.uid === "e-2")?.content).toBe("Aegis of Dawn");

		const del = helper.deleteLorebookEntries("PrimaryLore", ["e-1"]);
		expect(del.delete_occurred).toBe(true);
		expect(del.worldbook).toHaveLength(1);

		expect(helper.getCharacter()?.name).toBe("Aria");
		expect(helper.getPreset()?.name).toBe("DefaultPreset");
		expect(helper.getPresetNames()).toEqual(["DefaultPreset"]);
	});

	it("registers Tier 2 prompt injections into BEFORE_PROMPT_BUILD and supports uninjectPrompts", async () => {
		const { host, helper } = createHostFixture();
		const injected = helper.injectPrompts([
			{ id: "hud-1", role: "system", content: "Render compact HUD.", position: "in_chat", depth: 0 },
		]);
		expect(injected[0].tier).toBe(2);

		const payload = await host.eventBus.emit("BEFORE_PROMPT_BUILD", {
			sessionId: host.getSession().id,
			variables: host.getVariables(),
			dynamicInjections: [],
		});
		expect(payload.dynamicInjections).toHaveLength(1);
		expect(payload.dynamicInjections[0].content).toBe("Render compact HUD.");

		helper.uninjectPrompts(["hud-1"]);
		expect(helper.getInjectedPrompts()).toHaveLength(0);
	});

	it("bridges events, substitudeMacros, piped triggerSlash commands, and generate/generateRaw", async () => {
		const { helper, generateMock } = createHostFixture();
		const received: unknown[] = [];

		helper.eventOn(tavern_events.MESSAGE_SENT, (id) => {
			received.push(`sent:${id}`);
		});
		helper.eventOnce("custom_ping", (val) => {
			received.push(`once:${val}`);
		});

		await helper.eventEmit("custom_ping", 1);
		await helper.eventEmit("custom_ping", 2);
		expect(received).toEqual(["once:1"]);

		// substitudeMacros (exact spelling) + alias
		expect(helper.substitudeMacros("Hi {{user}}, I am {{char}} (last={{lastMessageId}})")).toBe(
			"Hi Adventurer, I am Aria (last=-1)",
		);
		expect(helper.substituteMacros("{{char}}")).toBe("Aria");

		// triggerSlash with pipes
		const pipeOut = await helper.triggerSlash(
			"/setvar key=gold 50 | /addvar key=gold 25 | /getvar gold | /let key=total {{pipe}} | /echo Gold={{var::total}}",
		);
		expect(pipeOut).toBe("Gold=75");
		expect(helper.getVariables().gold).toBe(75);

		await helper.triggerSlash('/send Hello from slash | /inject id=s1 "Injected via slash"');
		expect(helper.getChatMessages()).toHaveLength(1);
		expect(helper.getInjectedPrompts()[0].content).toBe("Injected via slash");
		expect(received).toContain("sent:0");

		await helper.triggerSlash("/flushinject s1");
		expect(helper.getInjectedPrompts()).toHaveLength(0);

		// generate & generateRaw
		const genNormal = await helper.generate({ user_input: "Advance plot", should_stream: false });
		const genRaw = await helper.generateRaw({ user_input: "Raw call", ordered_prompts: ["chat_history"] });
		expect(genNormal).toBe("[normal] Advance plot");
		expect(genRaw).toBe("[raw] Raw call");
		expect(generateMock).toHaveBeenCalledTimes(2);

		helper.dispose();
	});

	it("supports getAllVariables precedence, insertVariables, rotateChatMessages, currentMessageId, regex & script button APIs", async () => {
		const { helper } = createHostFixture();
		await helper.createChatMessages([
			{ role: "assistant", message: "Msg 0" },
			{ role: "user", message: "Msg 1" },
			{ role: "assistant", message: "Msg 2" },
		]);

		// Scope precedence: global < character < preset < chat < message[0..N]
		helper.replaceVariables({ a: "global", b: "global", c: "global" }, { type: "global" });
		helper.replaceVariables({ b: "character", c: "character" }, { type: "character" });
		helper.replaceVariables({ c: "preset", d: "preset" }, { type: "preset" });
		helper.replaceVariables({ d: "chat", e: "chat" }, { type: "chat" });
		helper.replaceVariables({ e: "msg0", f: "msg0" }, { type: "message", message_id: 0 });
		helper.replaceVariables({ f: "msg2" }, { type: "message", message_id: 2 });

		const all = helper.getAllVariables();
		expect(all).toEqual({
			a: "global",
			b: "character",
			c: "preset",
			d: "chat",
			e: "msg0",
			f: "msg2",
		});

		// insertVariables inserts only missing keys
		helper.insertVariables({ d: "should-not-overwrite", newKey: 123 }, { type: "chat" });
		expect(helper.getVariables({ type: "chat" }).d).toBe("chat");
		expect(helper.getVariables({ type: "chat" }).newKey).toBe(123);

		// currentMessageId
		expect(helper.getCurrentMessageId()).toBe(2);
		helper.setCurrentMessageId(1);
		expect(helper.getCurrentMessageId()).toBe(1);

		// rotateChatMessages(begin, middle, end)
		await helper.rotateChatMessages(0, 1, 2);
		expect(helper.getChatMessages().map((m) => m.message)).toEqual(["Msg 1", "Msg 2", "Msg 0"]);

		// Regex CRUD
		expect(helper.isCharacterTavernRegexesEnabled()).toBe(true);
		expect(helper.getTavernRegexes()).toHaveLength(1);
		helper.updateTavernRegexesWith((scripts) => [
			...scripts,
			{
				id: "rx-2",
				scriptName: "Added",
				findRegex: "/foo/g",
				replaceString: "bar",
				trimStrings: [],
				placement: ["ai_output"],
				disabled: false,
				markdownOnly: false,
				promptOnly: false,
				runOnEdit: false,
				substituteRegex: 0,
			},
		]);
		expect(helper.getTavernRegexes()).toHaveLength(2);
		helper.replaceTavernRegexes(helper.getTavernRegexes().slice(0, 1));
		expect(helper.getTavernRegexes()).toHaveLength(1);

		// Script buttons CRUD
		expect(helper.getScriptButtons()).toEqual([]);
		helper.replaceScriptButtons([{ name: "Roll", visible: true }]);
		expect(helper.getScriptButtons()).toEqual([{ name: "Roll", visible: true }]);

		helper.dispose();
	});

	it("supports macro-likes, MVU variable macros, /event-emit, /ejs, worldbook CRUD, and custom generation events", async () => {
		const { helper } = createHostFixture();
		helper.replaceVariables({ stats: { hp: 80, $meta: "hidden" } }, { type: "chat" });

		// Macro-like registration & unregistration
		helper.registerMacroLike(/\{\{roll:(\d+)\}\}/g, (_match, sides) => `rolled(${sides})`);
		expect(helper.substitudeMacros("Result: {{roll:20}} | HP={{get_chat_variable::stats.hp}}")).toBe(
			"Result: rolled(20) | HP=80",
		);
		expect(helper.substitudeMacros("{{format_chat_variable::stats}}")).toContain("hp: 80");
		expect(helper.substitudeMacros("{{format_chat_variable::stats}}")).not.toContain("$meta");

		helper.unregisterMacroLike(/\{\{roll:(\d+)\}\}/g);
		expect(helper.substitudeMacros("{{roll:20}}")).toBe("{{roll:20}}");

		// triggerSlashWithResult, /event-emit, /ejs
		const emitted: unknown[] = [];
		helper.eventOn("custom_slash_event", (...args) => {
			emitted.push(args);
		});
		const slashRes = await helper.triggerSlashWithResult('/event-emit custom_slash_event "hello"');
		expect(typeof slashRes).toBe("string");
		expect(emitted).toEqual([["hello"]]);

		const ejsOut = await helper.triggerSlash("/ejs HP=<%= getvar('stats.hp') %>");
		expect(ejsOut).toBe("HP=80");

		// Worldbook CRUD
		expect(helper.createWorldbook("DynamicBook")).toBe(true);
		expect(helper.createWorldbook("DynamicBook")).toBe(false);
		expect(helper.getWorldbookNames()).toContain("DynamicBook");
		const created = helper.createWorldbookEntries("DynamicBook", [
			{ uid: "d-1", keys: ["orb"], content: "Glowing orb" },
		]);
		expect(created).toHaveLength(1);
		helper.replaceWorldbook("DynamicBook", [
			{
				uid: "d-2",
				keys: ["gem"],
				secondaryKeys: [],
				comment: "Ruby",
				content: "Ruby",
				constant: false,
				selective: false,
				insertionOrder: 100,
				enabled: true,
			},
		]);
		expect(helper.getWorldbook("DynamicBook").map((e) => e.uid)).toEqual(["d-2"]);
		const deleted = helper.deleteWorldbookEntries("DynamicBook", ["d-2"]);
		expect(deleted.delete_occurred).toBe(true);
		expect(helper.deleteWorldbook("DynamicBook")).toBe(true);
		expect(helper.getWorldbookNames()).not.toContain("DynamicBook");

		// Custom generation events
		const genEvents: string[] = [];
		helper.eventOn(tavern_events.JS_GENERATION_STARTED, () => {
			genEvents.push("started");
		});
		helper.eventOn(tavern_events.JS_STREAM_TOKEN_RECEIVED_INCREMENTALLY, () => {
			genEvents.push("inc");
		});
		helper.eventOn(tavern_events.JS_STREAM_TOKEN_RECEIVED_FULLY, () => {
			genEvents.push("full");
		});
		helper.eventOn(tavern_events.JS_GENERATION_BEFORE_END, () => {
			genEvents.push("before_end");
		});
		helper.eventOn(tavern_events.JS_GENERATION_ENDED, () => {
			genEvents.push("ended");
		});

		await helper.generate({ user_input: "Test stream", should_stream: true });
		expect(genEvents).toEqual(["started", "inc", "full", "before_end", "ended"]);

		helper.dispose();
	});

	it("fails closed with NotSupportedError for browser-owned APIs on headless host and delegates when host adapters are provided", async () => {
		const { helper, host } = createHostFixture();

		// Browser-owned Audio / Worker / reloadIframe APIs must fail closed with NOT_SUPPORTED on headless host
		expect(() => helper.getAudioList("bgm")).toThrow(/browser-owned audio/i);
		await expect(helper.playAudio("bgm")).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
		expect(() => helper.pauseAudio("bgm")).toThrow(/browser-owned audio/i);
		expect(() => helper.stopAudio("bgm")).toThrow(/browser-owned audio/i);
		expect(() => helper.createWorker("self.onmessage = () => {};")).toThrow(/browser-owned Web Worker/i);
		await expect(helper.postWorkerMessage("w-1", { ping: 1 })).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
		expect(() => helper.terminateWorker("w-1")).toThrow(/browser-owned Web Worker/i);
		await expect(helper.reloadIframe("TH-frame-1")).rejects.toMatchObject({ code: "NOT_SUPPORTED" });

		// When a host supplies real browser adapters, TavernHelper delegates truthfully
		const reloaded: string[] = [];
		const reloadEvents: unknown[] = [];
		host.reloadIframe = (name) => {
			reloaded.push(name ?? "default");
		};
		helper.eventOn("iframe_reload_requested", (name) => {
			reloadEvents.push(name);
		});
		await helper.reloadIframe("TH-frame-1");
		expect(reloaded).toEqual(["TH-frame-1"]);
		expect(reloadEvents).toEqual(["TH-frame-1"]);

		// Iframe globals & Scripts/Buttons
		expect(helper.getIframeName()).toBeTruthy();
		expect(helper.getScriptName()).toBe("Aria");
		expect(helper.getScriptId()).toBe("char-1");
		const btnEvent = helper.getButtonEvent("Attack");
		expect(btnEvent).toBe("button_char-1_Attack");
		helper.appendInexistentScriptButtons([
			{ name: "Attack", visible: true },
			{ name: "Attack", visible: false },
			{ name: "Defend", visible: true },
		]);
		expect(helper.getScriptButtons().map((b) => b.name)).toEqual(["Attack", "Defend"]);
		const buttonClicks: unknown[] = [];
		helper.eventOnButton("Attack", (arg) => {
			buttonClicks.push(arg);
		});
		await helper.eventEmit(btnEvent, "slash");
		expect(buttonClicks).toEqual(["slash"]);

		const waiter = helper.waitGlobalInitialized<{ ok: boolean }>("MyGlobal", 500);
		helper.initializeGlobal("MyGlobal", { ok: true });
		expect(await waiter).toEqual({ ok: true });

		// getLastValidVariable
		await helper.createChatMessages([{ role: "assistant", message: "Initial", data: { mood: "happy" } }]);
		await helper.createChatMessages([{ role: "user", message: "No vars here" }]);
		expect(helper.getLastValidVariable("mood")).toBe("happy");

		// Cross-plugin
		expect(helper.getExtensionType("JS-Slash-Runner")).toBe("system");
		expect(helper.isInstalledExtension("JS-Slash-Runner")).toBe(true);
		expect(helper.isInstalledExtension("non-existent-ext")).toBe(false);

		helper.dispose();
	});

	it("preserves Chat A eventOnce listener when Chat B emits the same event, and rejects pending waitGlobalInitialized on dispose()", async () => {
		const sharedBus = new EventBus();
		const hostA = new InMemoryTavernHost({
			session: { id: "chat-A", characterId: "char-1", createdAt: 1, updatedAt: 1, messages: [], variables: {} },
			eventBus: sharedBus,
		});
		const hostB = new InMemoryTavernHost({
			session: { id: "chat-B", characterId: "char-1", createdAt: 1, updatedAt: 1, messages: [], variables: {} },
			eventBus: sharedBus,
		});
		const helperA = new TavernHelper(hostA);
		const helperB = new TavernHelper(hostB);

		const seenA: unknown[] = [];
		helperA.eventOnce(tavern_events.MESSAGE_RECEIVED, (payload) => {
			seenA.push(payload);
		});

		// Chat B emits MESSAGE_RECEIVED: must NOT fire or destroy Chat A's eventOnce listener
		await sharedBus.emit("MESSAGE_RECEIVED", {
			sessionId: "chat-B",
			message: { id: "m-b", role: "assistant", content: "From B", createdAt: 1, swipes: [], swipeId: 0 },
		});
		expect(seenA).toEqual([]);

		// Chat A emits MESSAGE_RECEIVED: Chat A's eventOnce listener still fires once
		await sharedBus.emit("MESSAGE_RECEIVED", {
			sessionId: "chat-A",
			message: { id: "m-a1", role: "assistant", content: "From A1", createdAt: 2, swipes: [], swipeId: 0 },
		});
		expect(seenA).toHaveLength(1);

		// Second emit on Chat A must not fire again (once semantics preserved)
		await sharedBus.emit("MESSAGE_RECEIVED", {
			sessionId: "chat-A",
			message: { id: "m-a2", role: "assistant", content: "From A2", createdAt: 3, swipes: [], swipeId: 0 },
		});
		expect(seenA).toHaveLength(1);

		// Pending waitGlobalInitialized must reject cleanly when dispose() is called
		const pendingGlobal = helperA.waitGlobalInitialized("NeverArrives", 30_000);
		helperA.dispose();
		await expect(pendingGlobal).rejects.toThrow(/TavernHelper disposed/i);
		helperB.dispose();
	});

	it("binds omitted message_id variable lookups, macros, and EJS to currentMessageId while preserving explicit 'latest'", async () => {
		const host = new InMemoryTavernHost({
			session: {
				id: "chat-hist-1",
				characterId: "char-1",
				createdAt: 1,
				updatedAt: 1,
				messages: [
					{
						id: "m0",
						role: "assistant",
						content: "Turn 0",
						swipes: [{ id: "s0", content: "Turn 0", createdAt: 1, variables: { hp: 100, floor: 1 } }],
						swipeId: 0,
						variables: { hp: 100, floor: 1 },
						createdAt: 1,
					},
					{
						id: "m1",
						role: "assistant",
						content: "Turn 1",
						swipes: [{ id: "s1", content: "Turn 1", createdAt: 2, variables: { hp: 25, floor: 2 } }],
						swipeId: 0,
						variables: { hp: 25, floor: 2 },
						createdAt: 2,
					},
				],
				variables: { gold: 50 },
			},
		});
		const helper = new TavernHelper(host);

		// Bind to historical turn 0
		helper.setCurrentMessageId(0);
		host.iframeName = "TH-message--0--0";

		expect(helper.getCurrentMessageId()).toBe(0);
		expect(helper.getIframeName()).toBe("TH-message--0--0");
		expect(helper.getVariables({ type: "message" })).toEqual({ hp: 100, floor: 1 });
		expect(helper.getVariables({ type: "message", message_id: "latest" })).toEqual({ hp: 25, floor: 2 });
		expect(helper.getAllVariables()).toMatchObject({ gold: 50, hp: 100, floor: 1 });
		expect(helper.getAllVariables({ message_id: "latest" })).toMatchObject({ gold: 50, hp: 25, floor: 2 });
		expect(helper.getLastValidVariable("hp")).toBe(100);
		expect(helper.getLastValidVariable("hp", { message_id: "latest" })).toBe(25);
		expect(helper.substitudeMacros("HP={{get_message_variable::hp}}")).toBe("HP=100");
		expect(await helper.evalEjsTemplate("EJS_HP=<%= getvar('hp', { scope: 'message' }) %>")).toBe("EJS_HP=100");

		// Resetting override restores latest-turn fallback
		helper.setCurrentMessageId(undefined);
		host.iframeName = undefined;
		expect(helper.getCurrentMessageId()).toBe(1);
		expect(helper.getVariables({ type: "message" })).toEqual({ hp: 25, floor: 2 });
		helper.dispose();
	});

	it("keeps activeSwipe.variables synchronized across insertVariables, insertOrAssignVariables, deleteVariable, and all swipe-aware readers", () => {
		const session = {
			id: "chat-swipe-vars",
			characterId: "char-1",
			createdAt: 1,
			updatedAt: 1,
			messages: [
				{
					id: "m0",
					role: "assistant" as const,
					content: "Turn 0 swipe 1",
					swipes: [
						{ id: "s0-0", content: "Turn 0 swipe 0", createdAt: 1, variables: { hp: 100, branch: "A" } },
						{ id: "s0-1", content: "Turn 0 swipe 1", createdAt: 2, variables: { hp: 60, branch: "B" } },
					],
					swipeId: 1,
					// Deliberately stale msg.variables from swipe 0 to prove activeSwipe.variables is authoritative
					variables: { hp: 100, branch: "A" },
					createdAt: 1,
				},
			],
			variables: { gold: 10 },
		};
		const host = new InMemoryTavernHost({ session });
		const helper = new TavernHelper(host);

		// Readers must observe activeSwipe.variables (swipe 1), not stale msg.variables
		expect(helper.getVariables({ type: "message" })).toEqual({ hp: 60, branch: "B" });
		expect(helper.getAllVariables()).toMatchObject({ gold: 10, hp: 60, branch: "B" });
		expect(helper.substitudeMacros("HP={{get_message_variable::hp}} BRANCH={{get_message_variable::branch}}")).toBe(
			"HP=60 BRANCH=B",
		);
		expect(helper.getLastValidVariable("hp")).toBe(60);
		expect(helper.getLastValidVariable("branch")).toBe("B");

		// insertVariables must sync activeSwipe.variables (and not overwrite existing keys)
		helper.insertVariables({ hp: 999, shield: 15 }, { type: "message" });
		expect(session.messages[0].swipes[1].variables).toEqual({ hp: 60, branch: "B", shield: 15 });
		expect(session.messages[0].variables).toEqual({ hp: 60, branch: "B", shield: 15 });
		expect(session.messages[0].swipes[0].variables).toEqual({ hp: 100, branch: "A" });

		// insertOrAssignVariables must sync activeSwipe.variables
		helper.insertOrAssignVariables({ hp: 45, status: "poisoned" }, { type: "message" });
		expect(session.messages[0].swipes[1].variables).toEqual({ hp: 45, branch: "B", shield: 15, status: "poisoned" });
		expect(session.messages[0].variables).toEqual({ hp: 45, branch: "B", shield: 15, status: "poisoned" });
		expect(helper.getAllVariables()).toMatchObject({ hp: 45, branch: "B", shield: 15, status: "poisoned" });
		expect(helper.substitudeMacros("{{get_message_variable::hp}}/{{get_message_variable::status}}")).toBe(
			"45/poisoned",
		);
		expect(helper.getLastValidVariable("status")).toBe("poisoned");

		// deleteVariable must sync activeSwipe.variables
		const delRes = helper.deleteVariable("status", { type: "message" });
		expect(delRes.delete_occurred).toBe(true);
		expect(session.messages[0].swipes[1].variables).toEqual({ hp: 45, branch: "B", shield: 15 });
		expect(session.messages[0].variables).toEqual({ hp: 45, branch: "B", shield: 15 });
		expect(helper.getLastValidVariable("status")).toBeUndefined();

		// Switching back to swipe 0 immediately reads swipe 0's variables everywhere
		session.messages[0].swipeId = 0;
		expect(helper.getVariables({ type: "message" })).toEqual({ hp: 100, branch: "A" });
		expect(helper.getAllVariables()).toMatchObject({ gold: 10, hp: 100, branch: "A" });
		expect(helper.substitudeMacros("HP={{get_message_variable::hp}} BRANCH={{get_message_variable::branch}}")).toBe(
			"HP=100 BRANCH=A",
		);
		expect(helper.getLastValidVariable("hp")).toBe(100);
		expect(helper.getLastValidVariable("shield")).toBeUndefined();

		helper.dispose();
	});

	it("setChatMessages applies swipes and swipe_id before message/data, preserves swipe variables/reasoning, and syncs target.variables on swipe switch", async () => {
		const session: ChatSession = {
			id: "chat-set-messages-swipes",
			characterId: "char-1",
			createdAt: 1,
			updatedAt: 1,
			messages: [
				{
					id: "m0",
					role: "assistant" as const,
					content: "Swipe 0 text",
					swipes: [
						{
							id: "s0-0",
							content: "Swipe 0 text",
							createdAt: 1,
							variables: { hp: 100, branch: "A" },
							reasoning: "think-0",
						},
						{
							id: "s0-1",
							content: "Swipe 1 text",
							createdAt: 2,
							variables: { hp: 60, branch: "B" },
							reasoning: "think-1",
						},
					],
					swipeId: 0,
					variables: { hp: 100, branch: "A" },
					createdAt: 1,
				},
			],
			variables: {},
		};
		const host = new InMemoryTavernHost({ session });
		const helper = new TavernHelper(host);

		// (a) setChatMessages([{ message_id, swipe_id: 1, data: { ... } }]) writes to swipe 1 without mutating swipe 0
		await helper.setChatMessages([
			{
				message_id: 0,
				swipe_id: 1,
				message: "Swipe 1 updated",
				data: { hp: 45, branch: "B-edited" },
			},
		]);
		expect(session.messages[0].swipeId).toBe(1);
		expect(session.messages[0].content).toBe("Swipe 1 updated");
		expect(session.messages[0].variables).toEqual({ hp: 45, branch: "B-edited" });
		expect(session.messages[0].swipes[1].content).toBe("Swipe 1 updated");
		expect(session.messages[0].swipes[1].variables).toEqual({ hp: 45, branch: "B-edited" });
		expect(session.messages[0].swipes[0].content).toBe("Swipe 0 text");
		expect(session.messages[0].swipes[0].variables).toEqual({ hp: 100, branch: "A" });

		// (b) getChatMessages(0, { include_swipes: true }) -> mutate data -> setChatMessages([msg])
		// preserves swipe variables & reasoning across all swipes
		const [msgWithSwipes] = helper.getChatMessages(0, { include_swipes: true });
		msgWithSwipes.data = { ...msgWithSwipes.data, hp: 30, shield: 10 };
		await helper.setChatMessages([msgWithSwipes]);
		expect(session.messages[0].swipes[0].variables).toEqual({ hp: 100, branch: "A" });
		expect(session.messages[0].swipes[0].reasoning).toBe("think-0");
		expect(session.messages[0].swipes[1].variables).toEqual({ hp: 30, branch: "B-edited", shield: 10 });
		expect(session.messages[0].swipes[1].reasoning).toBe("think-1");
		expect(session.messages[0].variables).toEqual({ hp: 30, branch: "B-edited", shield: 10 });

		// (c) switching swipe_id without data syncs target.variables to the newly active swipe
		await helper.setChatMessages([{ message_id: 0, swipe_id: 0 }]);
		expect(session.messages[0].swipeId).toBe(0);
		expect(session.messages[0].content).toBe("Swipe 0 text");
		expect(session.messages[0].reasoning).toBe("think-0");
		expect(session.messages[0].variables).toEqual({ hp: 100, branch: "A" });
		// Mutating target.variables must not alias swipe 0's variables object
		expect(session.messages[0].variables).not.toBe(session.messages[0].swipes[0].variables);
		expect(session.messages[0].swipes[1].variables).toEqual({ hp: 30, branch: "B-edited", shield: 10 });

		helper.dispose();
	});

	it("setChatMessages resets target.variables to {}, syncs content/reasoning, and clamps out-of-range swipe_id and shrunk swipes", async () => {
		const session: ChatSession = {
			id: "chat-set-messages-clamp-reset",
			characterId: "char-1",
			createdAt: 1,
			updatedAt: 1,
			messages: [
				{
					id: "m0",
					role: "assistant" as const,
					content: "Swipe 0 text",
					reasoning: "think-0",
					swipes: [
						{
							id: "s0-0",
							content: "Swipe 0 text",
							createdAt: 1,
							variables: { hp: 100, branch: "A" },
							reasoning: "think-0",
						},
						{
							id: "s0-1",
							content: "Swipe 1 plain",
							createdAt: 2,
							reasoning: "think-1",
						},
						{
							id: "s0-2",
							content: "Swipe 2 no reasoning",
							createdAt: 3,
						},
					],
					swipeId: 0,
					variables: { hp: 100, branch: "A" },
					createdAt: 1,
				},
			],
			variables: {},
		};
		const host = new InMemoryTavernHost({ session });
		const helper = new TavernHelper(host);

		// Switching to a swipe with variables === undefined MUST reset target.variables to {} (no leak)
		// and sync target.content and target.reasoning to the newly active swipe
		await helper.setChatMessages([{ message_id: 0, swipe_id: 1 }]);
		expect(session.messages[0].swipeId).toBe(1);
		expect(session.messages[0].content).toBe("Swipe 1 plain");
		expect(session.messages[0].reasoning).toBe("think-1");
		expect(session.messages[0].variables).toEqual({});
		expect(helper.getVariables({ type: "message" })).toEqual({});
		expect(session.messages[0].swipes[0].variables).toEqual({ hp: 100, branch: "A" });

		// Out-of-range swipe_id (too high) clamps to swipes.length - 1 and clears reasoning when undefined
		await helper.setChatMessages([{ message_id: 0, swipe_id: 99 }]);
		expect(session.messages[0].swipeId).toBe(2);
		expect(session.messages[0].content).toBe("Swipe 2 no reasoning");
		expect(session.messages[0].reasoning).toBeUndefined();
		expect(session.messages[0].variables).toEqual({});

		// Out-of-range swipe_id (negative) clamps to 0 and restores swipe 0's content, reasoning, and variables
		await helper.setChatMessages([{ message_id: 0, swipe_id: -5 }]);
		expect(session.messages[0].swipeId).toBe(0);
		expect(session.messages[0].content).toBe("Swipe 0 text");
		expect(session.messages[0].reasoning).toBe("think-0");
		expect(session.messages[0].variables).toEqual({ hp: 100, branch: "A" });

		// Move to swipe 2, then shrink swipes array to length 1: swipeId must clamp to 0 and sync from swipe 0
		await helper.setChatMessages([{ message_id: 0, swipe_id: 2 }]);
		expect(session.messages[0].swipeId).toBe(2);
		await helper.setChatMessages([{ message_id: 0, swipes: ["Swipe 0 shrunk"] }]);
		expect(session.messages[0].swipeId).toBe(0);
		expect(session.messages[0].content).toBe("Swipe 0 shrunk");
		expect(session.messages[0].reasoning).toBe("think-0");
		expect(session.messages[0].variables).toEqual({ hp: 100, branch: "A" });
		expect(session.messages[0].swipes).toHaveLength(1);

		helper.dispose();
	});

	it("createChatMessages populates distinct variables clones on both chatMsg and swipes[0] and survives swipe round-trips", async () => {
		const session: ChatSession = {
			id: "chat-create-messages-swipes",
			characterId: "char-1",
			createdAt: 1,
			updatedAt: 1,
			messages: [],
			variables: {},
		};
		const host = new InMemoryTavernHost({ session });
		const helper = new TavernHelper(host);

		const inputData = { hp: 75, inventory: { potions: 2 } };
		await helper.createChatMessages([
			{
				role: "assistant",
				message: "Initial swipe",
				data: inputData,
			},
		]);

		expect(session.messages).toHaveLength(1);
		const createdMsg = session.messages[0];
		expect(createdMsg.variables).toEqual({ hp: 75, inventory: { potions: 2 } });
		expect(createdMsg.swipes[0].variables).toEqual({ hp: 75, inventory: { potions: 2 } });
		// Must be distinct clones from inputData and from each other
		expect(createdMsg.variables).not.toBe(inputData);
		expect(createdMsg.swipes[0].variables).not.toBe(inputData);
		expect(createdMsg.swipes[0].variables).not.toBe(createdMsg.variables);

		// getChatMessages with include_swipes must return matching swipes_data[0]
		const [withSwipes] = helper.getChatMessages(0, { include_swipes: true });
		expect(withSwipes.swipes_data).toEqual([{ hp: 75, inventory: { potions: 2 } }]);

		// Add a second swipe, switch to swipe 1 (which has no variables), then switch back to swipe 0:
		// Swipe 0's variables must survive the round-trip intact
		await helper.setChatMessages([{ message_id: 0, swipes: ["Initial swipe", "Second swipe"], swipe_id: 1 }]);
		expect(createdMsg.swipeId).toBe(1);
		expect(createdMsg.variables).toEqual({});
		expect(createdMsg.swipes[0].variables).toEqual({ hp: 75, inventory: { potions: 2 } });

		await helper.setChatMessages([{ message_id: 0, swipe_id: 0 }]);
		expect(createdMsg.swipeId).toBe(0);
		expect(createdMsg.content).toBe("Initial swipe");
		expect(createdMsg.variables).toEqual({ hp: 75, inventory: { potions: 2 } });
		expect(helper.getVariables({ type: "message" })).toEqual({ hp: 75, inventory: { potions: 2 } });

		helper.dispose();
	});
});
