import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FauxProvider } from "@pi-sillytavern/ai-bridge";
import { writeCharacterCardPng, writeZip } from "@pi-sillytavern/risu-compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

// Minimal valid 1x1 transparent PNG
const MINIMAL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

interface ParsedSseEvent {
	event: string;
	data: any;
}

function parseSseStream(raw: string): ParsedSseEvent[] {
	const events: ParsedSseEvent[] = [];
	for (const frame of raw.split("\n\n")) {
		const trimmed = frame.trim();
		if (!trimmed) continue;
		let event = "message";
		const dataLines: string[] = [];
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
		}
		if (dataLines.length > 0) {
			events.push({ event, data: JSON.parse(dataLines.join("\n")) });
		}
	}
	return events;
}

describe("@pi-sillytavern/server end-to-end HTTP + SSE lifecycle", () => {
	let tmpDir: string;
	let server: PiSillyTavernServer;
	let baseUrl: string;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pi-st-server-test-"));
		const faux = new FauxProvider({
			defaultChunkSize: 24,
			responses: [
				{
					reasoning: "Checking Tier 0 lore and archival rules.",
					content:
						'Greetings, traveler! Here is a status card:\n```html\n<div id="hud">Ready</div><script>window.TavernHelper.getVariables();</script>\n```',
				},
				{
					reasoning: "Turn 2 reasoning with cached prefix.",
					content: "The Orbital Archive remembers every turn while keeping the prefix byte-identical.",
				},
				{
					reasoning: "Turn 3 reasoning.",
					content: "Confirmed — cache hit ratio stays above 80% on consecutive turns.",
				},
			],
		});

		server = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: tmpDir,
			fauxProvider: faux,
		});
		const info = await server.start();
		baseUrl = info.url;
	});

	afterEach(async () => {
		await server.stop();
		await rm(tmpDir, { recursive: true, force: true });
	});

	it("serves /api/health and static web UI assets", async () => {
		const healthRes = await fetch(`${baseUrl}/api/health`);
		expect(healthRes.status).toBe(200);
		const health = (await healthRes.json()) as { status: string; packages: string[] };
		expect(health.status).toBe("ok");
		expect(health.packages).toContain("@pi-sillytavern/core");

		const indexRes = await fetch(`${baseUrl}/`);
		expect(indexRes.status).toBe(200);
		expect(indexRes.headers.get("content-type")).toContain("text/html");
		const html = await indexRes.text();
		expect(html).toContain("pi-sillytavern");
		expect(html).toContain("Live Cache HUD");

		const cssRes = await fetch(`${baseUrl}/styles.css`);
		expect(cssRes.status).toBe(200);
		expect(cssRes.headers.get("content-type")).toContain("text/css");
	});

	it("imports PNG/.charx card + ST preset, streams 2+ SSE turns with >80% cache hit rate, and executes TavernHelper iframe RPC", async () => {
		// 1. Build a rich V3 character card with substantial static Tier 0 description + [InitialVariables]
		const longWorldLore = "The Orbital Library of Alexandria floats in geosynchronous orbit above Earth. ".repeat(30);
		const charCardJson = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Lyra",
				description: `Lyra is the chief archivist of the Orbital Library. ${longWorldLore}`,
				personality: "Calm, precise, deeply knowledgeable, and witty.",
				scenario: "Inside the central crystal vault of the Orbital Library.",
				first_mes: "Welcome to the vault, {{user}}.",
				mes_example: "<START>\n{{user}}: Hello\n{{char}}: Welcome to the archive.",
				system_prompt:
					"You are Lyra, chief archivist. Maintain rich detail, consistent characterization, and concise prose.",
				character_book: {
					name: "Vault Book",
					entries: [
						{
							id: 1,
							keys: [],
							comment: "[InitialVariables]",
							content: "gold: 250\nrank: Initiate",
							enabled: true,
							constant: false,
							insertion_order: 1,
						},
						{
							id: 2,
							keys: ["vault"],
							comment: "Static Vault Lore",
							content: `The vault preserves immutable static knowledge. ${"Archive protocol omega. ".repeat(20)}`,
							enabled: true,
							constant: true,
							insertion_order: 2,
						},
					],
				},
				extensions: {},
			},
		};

		// Import as .charx ZIP with an embedded asset
		const assetBytes = new Uint8Array([1, 2, 3, 4, 5]);
		const charxBytes = writeZip([
			{ name: "card.json", data: new TextEncoder().encode(JSON.stringify(charCardJson)) },
			{ name: "assets/emblem.png", data: assetBytes },
		]);

		const importCardRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": "lyra.charx",
			},
			body: Buffer.from(charxBytes),
		});
		expect(importCardRes.status).toBe(201);
		const importedCard = (await importCardRes.json()) as {
			kind: string;
			format: string;
			id: string;
			name: string;
			assetsCount: number;
		};
		expect(importedCard.kind).toBe("character");
		expect(importedCard.format).toBe("charx");
		expect(importedCard.name).toBe("Lyra");
		expect(importedCard.assetsCount).toBe(1);

		// Verify embedded .charx asset is served
		const assetRes = await fetch(`${baseUrl}/api/assets/${encodeURIComponent(importedCard.id)}/assets/emblem.png`);
		expect(assetRes.status).toBe(200);
		const fetchedAsset = new Uint8Array(await assetRes.arrayBuffer());
		expect(Array.from(fetchedAsset)).toEqual([1, 2, 3, 4, 5]);

		// Also import a PNG V3 card
		const pngBytes = writeCharacterCardPng(new Uint8Array(MINIMAL_PNG), {
			id: "png-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Nova",
			description: "Starship navigator.",
			personality: "Bold",
			scenario: "Bridge",
			firstMes: "Course laid in.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "Stay in character as Nova.",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "test",
			characterVersion: "1.0",
			extensions: {},
		});
		const importPngRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/octet-stream", "X-Filename": "nova.png" },
			body: Buffer.from(pngBytes),
		});
		expect(importPngRes.status).toBe(201);

		// 2. Import a SillyTavern OpenAI JSON preset
		const stPreset = {
			name: "Cache-First ST Preset",
			temperature: 0.7,
			openai_max_tokens: 1024,
			prompts: [
				{
					identifier: "main",
					name: "Main System",
					role: "system",
					content: `Follow all roleplay guidelines carefully. ${"Maintain immutable Tier 0 directives. ".repeat(15)}`,
					enabled: true,
				},
				{
					identifier: "chatHistory",
					name: "Chat History",
					marker: true,
					enabled: true,
				},
			],
			prompt_order: [
				{
					character_id: 100000,
					order: [
						{ identifier: "main", enabled: true },
						{ identifier: "chatHistory", enabled: true },
					],
				},
			],
		};
		const importPresetRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "st-preset.json" },
			body: JSON.stringify(stPreset),
		});
		expect(importPresetRes.status).toBe(201);
		const importedPreset = (await importPresetRes.json()) as { kind: string; id: string; name: string };
		expect(importedPreset.kind).toBe("preset");

		// 3. Create a chat session
		const createChatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				characterId: importedCard.id,
				presetId: importedPreset.id,
			}),
		});
		expect(createChatRes.status).toBe(201);
		const chat = (await createChatRes.json()) as { id: string; messages: Array<{ id: string; content: string }> };
		expect(chat.messages.length).toBe(1);
		expect(chat.messages[0].content).toContain("Welcome to the vault");

		// 4. Stream Turn 1 via SSE
		const turn1Res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Show me the vault status." }),
		});
		expect(turn1Res.status).toBe(200);
		expect(turn1Res.headers.get("content-type")).toContain("text/event-stream");
		const turn1Events = parseSseStream(await turn1Res.text());

		const turn1Meta = turn1Events.find((e) => e.event === "meta")?.data;
		const turn1Thinking = turn1Events.filter((e) => e.event === "thinking");
		const turn1Tokens = turn1Events.filter((e) => e.event === "token");
		const turn1Done = turn1Events.find((e) => e.event === "done")?.data;

		expect(turn1Meta?.prefixHash).toBeTruthy();
		expect(turn1Thinking.length).toBeGreaterThan(0);
		expect(turn1Tokens.length).toBeGreaterThan(0);
		expect(turn1Done?.iframeBlocks?.length).toBe(1);
		expect(turn1Done.iframeBlocks[0].wrappedHtml).toContain("window.TavernHelper");

		// 5. Stream Turn 2 via SSE -> verify Tier 0 prefixHash stability & >80% cache hit rate
		const turn2Res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Tell me more about the archive." }),
		});
		expect(turn2Res.status).toBe(200);
		const turn2Events = parseSseStream(await turn2Res.text());
		const turn2Meta = turn2Events.find((e) => e.event === "meta")?.data;
		const turn2Usage = turn2Events.find((e) => e.event === "usage")?.data;
		const turn2Done = turn2Events.find((e) => e.event === "done")?.data;

		expect(turn2Meta.prefixHash).toBe(turn1Meta.prefixHash);
		expect(turn2Meta.tier0Preserved).toBe(true);
		expect(turn2Meta.tier1PrefixPreserved).toBe(true);
		expect(turn2Usage.cacheHitRate).toBeGreaterThan(0.8);
		expect(turn2Done.cacheReport.expectedPrefixHitRatio).toBeGreaterThan(0.8);

		// 6. Check /api/chats/:id/cache-diagnostics
		const diagRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/cache-diagnostics`);
		expect(diagRes.status).toBe(200);
		const diag = (await diagRes.json()) as { turns: Array<{ prefixHash: string; cacheHitRate: number }> };
		expect(diag.turns).toHaveLength(2);
		expect(diag.turns[1].prefixHash).toBe(diag.turns[0].prefixHash);
		expect(diag.turns[1].cacheHitRate).toBeGreaterThan(0.8);

		// 7. Execute TavernHelper iframe RPC via /api/chats/:id/rpc
		const rpcGetVarsRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-1",
				method: "getVariables",
				args: [{ type: "chat" }],
			}),
		});
		expect(rpcGetVarsRes.status).toBe(200);
		const rpcGetVars = (await rpcGetVarsRes.json()) as { result: Record<string, unknown> };
		expect(rpcGetVars.result.gold).toBe(250);
		expect(rpcGetVars.result.rank).toBe("Initiate");

		const rpcSetVarsRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-2",
				method: "insertOrAssignVariables",
				args: [{ gold: 500 }, { type: "chat" }],
			}),
		});
		expect(rpcSetVarsRes.status).toBe(200);

		const rpcVerifyRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-3",
				method: "getVariables",
				args: [{ type: "chat" }],
			}),
		});
		const rpcVerify = (await rpcVerifyRes.json()) as { result: Record<string, unknown> };
		expect(rpcVerify.result.gold).toBe(500);

		// Disallowed RPC method must be rejected
		const rpcDeniedRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-4",
				method: "constructor",
				args: [],
			}),
		});
		const rpcDenied = (await rpcDeniedRes.json()) as { error?: { code?: string } };
		expect(rpcDenied.error?.code).toBe("METHOD_NOT_ALLOWED");

		// 8. Slash command & message mutation
		const slashRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "slash", command: "/echo Hello from slash" }),
		});
		expect(slashRes.status).toBe(200);
		const slashJson = (await slashRes.json()) as { slashResult: string };
		expect(slashJson.slashResult).toBe("Hello from slash");
	});

	it("persists [GENERATE:BEFORE] EJS setvar across turns, forwards TavernHelper.injectPrompts to generateStream, and preserves swipe-scoped variables", async () => {
		const observedPrompts: string[] = [];
		const inspectServer = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: join(tmpDir, "ejs-inject-data"),
			fauxProvider: new FauxProvider({
				defaultChunkSize: 64,
				responses: [
					(req) => {
						observedPrompts.push(req.compiledPrompt.fullCanonical);
						return { content: `Observed turn ${observedPrompts.length}` };
					},
				],
			}),
		});
		const { url } = await inspectServer.start();
		try {
			// Import a character with [InitialVariables] and [GENERATE:BEFORE] that increments turnCounter via setvar
			const cardJson = {
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "Chronos",
					description: "Keeper of persistent state.",
					personality: "Methodical",
					scenario: "Clockwork chamber",
					first_mes: "The gears begin to turn.",
					system_prompt: "Stay in character as Chronos.",
					character_book: {
						name: "Chronos Book",
						entries: [
							{
								id: 1,
								keys: [],
								comment: "[InitialVariables]",
								content: "turnCounter: 0",
								enabled: true,
								constant: false,
								insertion_order: 1,
							},
							{
								id: 2,
								keys: [],
								comment: "[GENERATE:BEFORE]",
								content: "<% const next = Number(getvar('turnCounter') || 0) + 1; setvar('turnCounter', next); %>",
								enabled: true,
								constant: false,
								insertion_order: 2,
							},
						],
					},
					extensions: {},
				},
			};

			const importRes = await fetch(`${url}/api/import`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Filename": "chronos.json" },
				body: JSON.stringify(cardJson),
			});
			expect(importRes.status).toBe(201);
			const imported = (await importRes.json()) as { id: string };

			const createRes = await fetch(`${url}/api/chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ characterId: imported.id }),
			});
			expect(createRes.status).toBe(201);
			const chat = (await createRes.json()) as { id: string };

			// Turn 1: [GENERATE:BEFORE] increments turnCounter from 0 -> 1 and persists it
			const t1Res = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "First tick." }),
			});
			expect(t1Res.status).toBe(200);
			await t1Res.text();

			const varsAfterT1Res = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ __piStRpc: true, id: "v1", method: "getVariables", args: [{ type: "chat" }] }),
			});
			const varsAfterT1 = (await varsAfterT1Res.json()) as { result: Record<string, unknown> };
			expect(varsAfterT1.result.turnCounter).toBe(1);

			// Inject a prompt via TavernHelper.injectPrompts over /rpc
			const injectRpcRes = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					__piStRpc: true,
					id: "inj-1",
					method: "injectPrompts",
					args: [
						[
							{
								id: "quest-banner",
								role: "system",
								content: "[ACTIVE QUEST: Recover the Brass Astrolabe]",
								position: "in_chat",
								depth: 0,
							},
						],
					],
				}),
			});
			expect(injectRpcRes.status).toBe(200);

			// Also set message-scoped MVU stat_data via /rpc
			const msgVarRpcRes = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					__piStRpc: true,
					id: "mvu-1",
					method: "insertOrAssignVariables",
					args: [{ stat_data: { hp: 85, mana: 40 } }, { type: "message" }],
				}),
			});
			expect(msgVarRpcRes.status).toBe(200);

			// Turn 2: [GENERATE:BEFORE] should see turnCounter === 1 -> 2, and prompt should contain the RPC injection & MVU stat_data
			const t2Res = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "Second tick." }),
			});
			expect(t2Res.status).toBe(200);
			const t2Events = parseSseStream(await t2Res.text());
			const t2Done = t2Events.find((e) => e.event === "done")?.data;

			const varsAfterT2Res = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ __piStRpc: true, id: "v2", method: "getVariables", args: [{ type: "chat" }] }),
			});
			const varsAfterT2 = (await varsAfterT2Res.json()) as { result: Record<string, unknown> };
			expect(varsAfterT2.result.turnCounter).toBe(2);

			expect(observedPrompts).toHaveLength(2);
			expect(observedPrompts[1]).toContain("[ACTIVE QUEST: Recover the Brass Astrolabe]");
			expect(observedPrompts[1]).toContain('\\"hp\\":85');
			// Assistant message swipe snapshotted message-scoped MVU stat_data
			expect(t2Done.message.swipes[0].variables?.stat_data).toEqual({ hp: 85, mana: 40 });
		} finally {
			await inspectServer.stop();
		}
	});

	it("runs RisuAI Lua triggerscript across 2 SSE turns (onStart, onOutput, editDisplay, manual trigger) with 100% Tier 0 prefix stability", async () => {
		const luaCode = `
			function onStart(id)
				setChatVar(id, "lua_turns", "0")
				setState(id, "rpg", { gold = 100 })
			end

			function onOutput(id)
				local n = tonumber(getChatVar(id, "lua_turns")) or 0
				setChatVar(id, "lua_turns", tostring(n + 1))
				local rpg = getState(id, "rpg") or { gold = 0 }
				rpg.gold = (rpg.gold or 0) + 25
				setState(id, "rpg", rpg)
			end

			function onButtonClick(id, data)
				setChatVar(id, "manual_clicked", tostring(data))
			end

			listenEdit("editDisplay", function(id, text)
				local n = getChatVar(id, "lua_turns")
				return text .. " [LUA-HUD turns=" .. n .. "]"
			end)
		`;

		const cardJson = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Selene",
				description: `Selene is a clockwork oracle. ${"Immutable Tier 0 lore block. ".repeat(20)}`,
				personality: "Mysterious and precise.",
				scenario: "The Astral Observatory.",
				first_mes: "The gears turn in silence.",
				system_prompt: "You are Selene, the clockwork oracle.",
				extensions: {
					risuai: {
						triggerscript: [
							{
								comment: "Selene Lua Engine",
								type: "start",
								conditions: [],
								effect: [{ type: "triggerlua", code: luaCode }],
							},
						],
					},
				},
			},
		};

		// 1. Import character card with Lua triggerscript
		const importRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "selene.json" },
			body: JSON.stringify(cardJson),
		});
		expect(importRes.status).toBe(201);
		const imported = (await importRes.json()) as { id: string; triggerScriptsCount: number };
		expect(imported.triggerScriptsCount).toBe(1);

		// 2. Create chat -> onStart executes and editDisplay decorates firstMes without mutating stored content
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: imported.id, title: "Selene Lua Test" }),
		});
		expect(createRes.status).toBe(201);
		const chat = (await createRes.json()) as {
			id: string;
			variables: Record<string, unknown>;
			messages: Array<{ content: string; displayContent: string }>;
		};
		expect(chat.variables.lua_turns).toBe("0");
		expect(JSON.parse(String(chat.variables.rpg))).toEqual({ gold: 100 });
		expect(chat.messages[0].content).toBe("The gears turn in silence.");
		expect(chat.messages[0].displayContent).toContain("[LUA-HUD turns=0]");

		// 3. Turn 1 SSE
		const t1Res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Consult the astrolabe." }),
		});
		expect(t1Res.status).toBe(200);
		const t1Events = parseSseStream(await t1Res.text());
		const t1Meta = t1Events.find((e) => e.event === "meta")?.data;
		const t1Done = t1Events.find((e) => e.event === "done")?.data;
		expect(t1Meta.prefixHash).toBeTruthy();
		expect(t1Done.message.displayContent).toContain("[LUA-HUD turns=1]");
		expect(t1Done.message.content).not.toContain("[LUA-HUD");

		// Verify persisted state after Turn 1
		const viewAfterT1Res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}`);
		const viewAfterT1 = (await viewAfterT1Res.json()) as {
			variables: Record<string, unknown>;
			messages: Array<{ content: string; displayContent: string }>;
		};
		expect(viewAfterT1.variables.lua_turns).toBe("1");
		expect(JSON.parse(String(viewAfterT1.variables.rpg))).toEqual({ gold: 125 });

		// 4. Turn 2 SSE
		const t2Res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Read the second constellation." }),
		});
		expect(t2Res.status).toBe(200);
		const t2Events = parseSseStream(await t2Res.text());
		const t2Meta = t2Events.find((e) => e.event === "meta")?.data;
		const t2Done = t2Events.find((e) => e.event === "done")?.data;

		// Tier 0 prompt cache prefix hash MUST remain 100% identical across turns!
		expect(t2Meta.prefixHash).toBe(t1Meta.prefixHash);
		expect(t2Meta.tier0Preserved).toBe(true);

		// editDisplay decorates rendered output without mutating stored history
		expect(t2Done.message.displayContent).toContain("[LUA-HUD turns=2]");
		expect(t2Done.message.content).not.toContain("[LUA-HUD");

		const viewAfterT2Res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}`);
		const viewAfterT2 = (await viewAfterT2Res.json()) as {
			variables: Record<string, unknown>;
			messages: Array<{ content: string; displayContent: string }>;
		};
		expect(viewAfterT2.variables.lua_turns).toBe("2");
		expect(JSON.parse(String(viewAfterT2.variables.rpg))).toEqual({ gold: 150 });
		for (const msg of viewAfterT2.messages) {
			expect(msg.content).not.toContain("[LUA-HUD");
		}

		// 5. Manual trigger endpoint (`onButtonClick`)
		const manualRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/trigger`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ data: "orbit-pulse" }),
		});
		expect(manualRes.status).toBe(200);
		const manualPayload = (await manualRes.json()) as { chat: { variables: Record<string, unknown> } };
		expect(manualPayload.chat.variables.manual_clicked).toBe("orbit-pulse");
	});

	it("persists executeRpc mutations (setChatMessages, deleteChatMessages, rotateChatMessages, worldbooks, regexes, global vars) and slash /send across reloads", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "RPC Persistence Test" }),
		});
		expect(createRes.status).toBe(201);
		const chat = (await createRes.json()) as { id: string; messages: Array<{ id: string; content: string }> };

		// Create 2 more messages via executeRpc
		const createMsgsRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-1",
				method: "createChatMessages",
				args: [
					[
						{ role: "user", message: "Alpha message" },
						{ role: "assistant", message: "Beta message" },
					],
				],
			}),
		});
		expect(createMsgsRes.status).toBe(200);

		// Edit message 1 via setChatMessages
		const editRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-2",
				method: "setChatMessages",
				args: [[{ message_id: 1, message: "Alpha EDITED", name: "Captain" }]],
			}),
		});
		expect(editRes.status).toBe(200);

		let reloaded = await server.store.getChat(chat.id);
		expect(reloaded?.messages).toHaveLength(3);
		expect(reloaded?.messages[1].content).toBe("Alpha EDITED");
		expect(reloaded?.messages[1].name).toBe("Captain");

		// Rotate messages [1..2] so message 2 moves before message 1
		const rotateRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-3",
				method: "rotateChatMessages",
				args: [1, 2, 2],
			}),
		});
		expect(rotateRes.status).toBe(200);
		reloaded = await server.store.getChat(chat.id);
		expect(reloaded?.messages[1].content).toBe("Beta message");
		expect(reloaded?.messages[2].content).toBe("Alpha EDITED");

		// Delete message 1 via deleteChatMessages
		const delRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-4",
				method: "deleteChatMessages",
				args: [[1]],
			}),
		});
		expect(delRes.status).toBe(200);
		reloaded = await server.store.getChat(chat.id);
		expect(reloaded?.messages).toHaveLength(2);
		expect(reloaded?.messages[1].content).toBe("Alpha EDITED");

		// Worldbook createOrReplaceWorldbook + setLorebookEntries + deleteWorldbook persistence
		const wbCreateRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-5",
				method: "createOrReplaceWorldbook",
				args: [
					"Star Atlas",
					[
						{
							uid: "star-1",
							keys: ["sirius"],
							secondaryKeys: [],
							comment: "Sirius Entry",
							content: "Brightest star in the night sky.",
							constant: false,
							selective: false,
							insertionOrder: 10,
							enabled: true,
						},
					],
				],
			}),
		});
		expect(wbCreateRes.status).toBe(200);
		const storedWb = await server.store.getLorebook("wb-star-atlas");
		expect(storedWb).not.toBeNull();
		expect(storedWb?.entries[0].content).toBe("Brightest star in the night sky.");

		const wbUpdateRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-6",
				method: "setLorebookEntries",
				args: ["Star Atlas", [{ uid: "star-1", content: "Binary star system in Canis Major." }]],
			}),
		});
		expect(wbUpdateRes.status).toBe(200);
		const updatedWb = await server.store.getLorebook("wb-star-atlas");
		expect(updatedWb?.entries[0].content).toBe("Binary star system in Canis Major.");

		// Global variable + regex script persistence
		await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-7",
				method: "insertOrAssignVariables",
				args: [{ fleetStatus: "green" }, { type: "global" }],
			}),
		});
		expect((await server.store.getGlobalVariables()).fleetStatus).toBe("green");

		await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-8",
				method: "replaceTavernRegexes",
				args: [
					[
						{
							id: "rx-1",
							name: "Test Regex",
							findRegex: "foo",
							replaceString: "bar",
							placement: ["display"],
							disabled: false,
						},
					],
				],
			}),
		});
		const persistedRegexes = await server.store.listRegexScripts();
		expect(persistedRegexes.some((r) => r.id === "rx-1")).toBe(true);

		// Delete worldbook
		await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-9",
				method: "deleteWorldbook",
				args: ["Star Atlas"],
			}),
		});
		expect(await server.store.getLorebook("wb-star-atlas")).toBeNull();

		// Slash command /send persists new message across reloads
		const slashRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "slash", command: "/send Hello from slash!" }),
		});
		expect(slashRes.status).toBe(200);
		reloaded = await server.store.getChat(chat.id);
		expect(reloaded?.messages.some((m) => m.content === "Hello from slash!")).toBe(true);
	});

	it("honors trigger stopped flag (aborting LLM call), wires runCommand, seeds defaultVariables, and resolves assets & buttons", async () => {
		let llmCalls = 0;
		const countingFaux = new FauxProvider({
			responses: [
				() => {
					llmCalls++;
					return { content: "LLM SHOULD NOT BE CALLED WHEN STOPPED" };
				},
			],
		});
		const triggerServer = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: join(tmpDir, "trigger-stop"),
			fauxProvider: countingFaux,
		});
		const { url } = await triggerServer.start();

		try {
			const cardJson = {
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "Sentinel",
					description: "Security guardian.",
					first_mes: "Ready! {{button::Scan Sector::scan_now}} {{img::badge}} {{asset::badge}}",
					system_prompt: "You are Sentinel.",
					assets: [{ type: "icon", uri: "embeded://assets/badge.png", name: "badge", ext: "png" }],
					extensions: {
						risuai: {
							defaultVariables: "clearance=level-3\nshields=100",
							triggerscript: [
								{
									comment: "V1 Command + Stop on forbidden keyword",
									type: "input",
									conditions: [],
									effect: [{ type: "command", value: "/setvar key=cmd_ran yes" }, { type: "stop" }],
								},
								{
									comment: "Lua button handler",
									type: "start",
									conditions: [],
									effect: [
										{
											type: "triggerlua",
											code: `
												function onButtonClick(id, data)
													setChatVar(id, "last_btn", tostring(data))
												end
											`,
										},
									],
								},
							],
						},
					},
				},
			};

			const importRes = await fetch(`${url}/api/import`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Filename": "sentinel.json" },
				body: JSON.stringify(cardJson),
			});
			expect(importRes.status).toBe(201);
			const imported = (await importRes.json()) as { id: string };

			const createRes = await fetch(`${url}/api/chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ characterId: imported.id }),
			});
			expect(createRes.status).toBe(201);
			const chat = (await createRes.json()) as {
				id: string;
				variables: Record<string, unknown>;
				messages: Array<{ displayContent: string }>;
			};

			// defaultVariables seeded
			expect(chat.variables.clearance).toBe("level-3");
			expect(chat.variables.shields).toBe("100");

			// {{button::...}}, {{img::...}}, and {{asset::...}} resolved with /api/assets/<charId>/...
			expect(chat.messages[0].displayContent).toContain('class="risu-trigger-btn"');
			expect(chat.messages[0].displayContent).toContain('data-risu-trigger="scan_now"');
			expect(chat.messages[0].displayContent).toContain(
				`/api/assets/${encodeURIComponent(imported.id)}/assets/badge.png`,
			);

			// Clicking button via POST /api/chats/:id/trigger with triggerData
			const triggerRes = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/trigger`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "manual", triggerData: "scan_now" }),
			});
			expect(triggerRes.status).toBe(200);
			const triggerPayload = (await triggerRes.json()) as { chat: { variables: Record<string, unknown> } };
			expect(triggerPayload.chat.variables.last_btn).toBe("scan_now");

			// Generate with input trigger calling V1 command + stop -> LLM MUST NOT be called!
			const genRes = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "Trigger stop test" }),
			});
			expect(genRes.status).toBe(200);
			const events = parseSseStream(await genRes.text());
			const doneEvent = events.find((e) => e.event === "done");
			expect(doneEvent?.data.stoppedByTrigger).toBe(true);
			expect(llmCalls).toBe(0);

			// V1 `command` effect persisted via runCommand -> TavernHelper.triggerSlash
			const reloaded = await triggerServer.store.getChat(chat.id);
			expect(reloaded?.variables.cmd_ran).toBe("yes");
		} finally {
			await triggerServer.stop();
		}
	});

	it("supports regenerate / new swipe preserving Tier 0/1 prefix without duplicating messages", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Regenerate Test" }),
		});
		expect(createRes.status).toBe(201);
		const chat = (await createRes.json()) as { id: string };

		// Turn 1: generate initial assistant response
		const t1Res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Tell me a secret." }),
		});
		const t1Events = parseSseStream(await t1Res.text());
		const t1Meta = t1Events.find((e) => e.event === "meta")?.data;
		const t1Done = t1Events.find((e) => e.event === "done")?.data;
		const firstMsgId = t1Done.message.id;
		const firstContent = t1Done.message.content;

		const beforeRegen = await server.store.getChat(chat.id);
		expect(beforeRegen?.messages).toHaveLength(3); // firstMes + user + assistant

		// Regenerate last assistant message as swipe 2
		const regenRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ regenerate: true }),
		});
		expect(regenRes.status).toBe(200);
		const regenEvents = parseSseStream(await regenRes.text());
		const regenMeta = regenEvents.find((e) => e.event === "meta")?.data;
		const regenDone = regenEvents.find((e) => e.event === "done")?.data;

		// Tier 0 + Tier 1 prefix hash MUST stay 100% identical!
		expect(regenMeta.prefixHash).toBe(t1Meta.prefixHash);
		expect(regenMeta.stablePrefixHash).toBe(t1Meta.stablePrefixHash);
		expect(regenMeta.tier0Preserved).toBe(true);
		expect(regenMeta.tier1PrefixPreserved).toBe(true);

		// Same message ID, now with 2 swipes and swipeId = 1
		expect(regenDone.message.id).toBe(firstMsgId);
		expect(regenDone.message.swipes).toHaveLength(2);
		expect(regenDone.message.swipeId).toBe(1);
		expect(regenDone.message.swipes[0].content).toBe(firstContent);
		expect(regenDone.message.swipes[1].content).toBe(regenDone.message.content);
		expect(regenDone.message.content).not.toBe(firstContent);

		// Persisted cleanly without duplicating messages
		const afterRegen = await server.store.getChat(chat.id);
		expect(afterRegen?.messages).toHaveLength(3);
		expect(afterRegen?.messages[2].swipes).toHaveLength(2);
		expect(afterRegen?.messages[2].swipeId).toBe(1);
	});

	it("imports plaintext RisuAI module JSON (type: risuModule and type: risu) via /api/import", async () => {
		const moduleJsonA = {
			type: "risuModule",
			module: {
				id: "plaintext-mod-a",
				name: "Plaintext Risu Module A",
				description: "JSON module export",
				lorebook: [{ key: "nebula", comment: "Nebula", content: "Nebula lore.", alwaysActive: true }],
				regex: [{ comment: "Clean", in: "abc", out: "xyz", type: "editdisplay" }],
				trigger: [{ comment: "On Start", type: "start", conditions: [], effect: [] }],
			},
		};
		const resA = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "mod-a.json" },
			body: JSON.stringify(moduleJsonA),
		});
		expect(resA.status).toBe(201);
		const bodyA = (await resA.json()) as {
			kind: string;
			format: string;
			name: string;
			regexScriptsCount: number;
			triggerScriptsCount: number;
		};
		expect(bodyA.kind).toBe("module");
		expect(bodyA.format).toBe("risum-json");
		expect(bodyA.name).toBe("Plaintext Risu Module A");
		expect(bodyA.regexScriptsCount).toBe(1);
		expect(bodyA.triggerScriptsCount).toBe(1);

		const moduleJsonB = {
			type: "risu",
			id: "plaintext-mod-b",
			name: "Plaintext Risu Module B",
			lorebook: [{ key: "pulsar", comment: "Pulsar", content: "Pulsar lore.", alwaysActive: false }],
		};
		const resB = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "mod-b.json" },
			body: JSON.stringify(moduleJsonB),
		});
		expect(resB.status).toBe(201);
		const bodyB = (await resB.json()) as { kind: string; name: string };
		expect(bodyB.kind).toBe("module");
		expect(bodyB.name).toBe("Plaintext Risu Module B");
	});
});
