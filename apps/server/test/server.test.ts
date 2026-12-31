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

	it("supports settings keySource, clearApiKey, and POST /api/settings/test", async () => {
		const prevGemini = process.env.GEMINI_API_KEY;
		const prevDeepSeek = process.env.DEEPSEEK_API_KEY;
		delete process.env.GEMINI_API_KEY;
		delete process.env.DEEPSEEK_API_KEY;

		try {
			// Default settings -> keySource: none
			const initialRes = await fetch(`${baseUrl}/api/settings`);
			expect(initialRes.status).toBe(200);
			const initial = (await initialRes.json()) as Record<string, unknown>;
			expect(initial.provider).toBe("faux");
			expect(initial.keySource).toBe("none");
			expect(initial.hasApiKey).toBe(false);
			expect(initial.apiKey).toBeUndefined();

			// Test faux immediately succeeds
			const testFauxRes = await fetch(`${baseUrl}/api/settings/test`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "faux", model: "faux-demo" }),
			});
			expect(testFauxRes.status).toBe(200);
			const testFaux = (await testFauxRes.json()) as { ok: boolean; provider: string; model: string; message: string };
			expect(testFaux.ok).toBe(true);
			expect(testFaux.provider).toBe("faux");
			expect(testFaux.model).toBe("faux-demo");

			// Test gemini without key returns ok: false
			const testGeminiRes = await fetch(`${baseUrl}/api/settings/test`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "gemini", model: "gemini-2.5-flash" }),
			});
			expect(testGeminiRes.status).toBe(200);
			const testGemini = (await testGeminiRes.json()) as { ok: boolean; provider: string; message: string };
			expect(testGemini.ok).toBe(false);
			expect(testGemini.provider).toBe("gemini");
			expect(testGemini.message).toContain("GEMINI_API_KEY");

			// Save key via PUT -> keySource: settings, raw key never returned
			const saveKeyRes = await fetch(`${baseUrl}/api/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "gemini", model: "gemini-2.5-flash", apiKey: "secret-test-key" }),
			});
			expect(saveKeyRes.status).toBe(200);
			const saved = (await saveKeyRes.json()) as Record<string, unknown>;
			expect(saved.keySource).toBe("settings");
			expect(saved.hasApiKey).toBe(true);
			expect(saved.apiKey).toBeUndefined();

			// Clear saved key via PUT clearApiKey: true
			const clearRes = await fetch(`${baseUrl}/api/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ clearApiKey: true }),
			});
			expect(clearRes.status).toBe(200);
			const cleared = (await clearRes.json()) as Record<string, unknown>;
			expect(cleared.keySource).toBe("none");
			expect(cleared.hasApiKey).toBe(false);

			// Env var fallback -> keySource: env
			process.env.GEMINI_API_KEY = "env-test-key";
			const envRes = await fetch(`${baseUrl}/api/settings`);
			const envSettings = (await envRes.json()) as Record<string, unknown>;
			expect(envSettings.keySource).toBe("env");
			expect(envSettings.hasApiKey).toBe(true);
			expect(envSettings.apiKey).toBeUndefined();
		} finally {
			if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
			else delete process.env.GEMINI_API_KEY;
			if (prevDeepSeek !== undefined) process.env.DEEPSEEK_API_KEY = prevDeepSeek;
			else delete process.env.DEEPSEEK_API_KEY;
		}
	});

	it("manages modules, lorebooks, and presets (list, toggle enabled, delete) and enforces enabled state at runtime", async () => {
		const observedPrompts: string[] = [];
		const mgmtServer = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: join(tmpDir, "mgmt-assets-data"),
			fauxProvider: new FauxProvider({
				defaultChunkSize: 64,
				responses: [
					(req) => {
						observedPrompts.push(req.compiledPrompt.fullCanonical);
						return { content: "MAGIC_TOKEN reply" };
					},
				],
			}),
		});
		const { url } = await mgmtServer.start();
		try {
			// 1. Import a Risu module with lorebook + regex + trigger
			const modJson = {
				type: "risuModule",
				module: {
					id: "toggle-mod",
					name: "Toggleable Module",
					description: "Tests module toggle",
					lorebook: [
						{
							key: "nebula",
							comment: "Module Lore",
							content: "MODULE_SECRET_LORE_BLOCK",
							alwaysActive: true,
						},
					],
					regex: [{ comment: "Replace Token", in: "MAGIC_TOKEN", out: "REPLACED_TOKEN", type: "editdisplay" }],
					trigger: [
						{
							comment: "Set Flag",
							type: "input",
							conditions: [],
							effect: [{ type: "setvar", operator: "=", var: "mod_ran", value: "yes" }],
						},
					],
				},
			};
			const impModRes = await fetch(`${url}/api/import`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Filename": "toggle-mod.json" },
				body: JSON.stringify(modJson),
			});
			expect(impModRes.status).toBe(201);
			const impMod = (await impModRes.json()) as { id: string };

			// List modules
			const listModsRes = await fetch(`${url}/api/modules`);
			expect(listModsRes.status).toBe(200);
			const listMods = (await listModsRes.json()) as {
				modules: Array<{ id: string; enabled: boolean; regexCount: number; triggerCount: number }>;
			};
			expect(listMods.modules).toHaveLength(1);
			expect(listMods.modules[0].enabled).toBe(true);
			expect(listMods.modules[0].regexCount).toBe(1);
			expect(listMods.modules[0].triggerCount).toBe(1);

			// 2. Import standalone lorebook
			const lbRes = await fetch(`${url}/api/lorebooks`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					id: "standalone-lb",
					name: "Standalone Lore",
					entries: [
						{
							uid: "e1",
							keys: ["constellation"],
							secondaryKeys: [],
							comment: "Constellation",
							content: "STANDALONE_LORE_MARKER",
							constant: true,
							selective: false,
							insertionOrder: 1,
							enabled: true,
						},
					],
				}),
			});
			expect(lbRes.status).toBe(201);

			// 3. Import preset and verify delete
			const presetRes = await fetch(`${url}/api/presets`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id: "temp-preset", name: "Temp Preset", promptBlocks: [] }),
			});
			expect(presetRes.status).toBe(201);
			const delPresetRes = await fetch(`${url}/api/presets/temp-preset`, { method: "DELETE" });
			expect(delPresetRes.status).toBe(200);
			const presetsAfter = (await (await fetch(`${url}/api/presets`)).json()) as { presets: unknown[] };
			expect(presetsAfter.presets).toHaveLength(0);

			// 4. Create chat and run Turn 1 with module & lorebook ENABLED
			const chatRes = await fetch(`${url}/api/chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "Toggle Test" }),
			});
			const chat = (await chatRes.json()) as { id: string };

			const t1Res = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "Turn 1" }),
			});
			const t1Events = parseSseStream(await t1Res.text());
			const t1Done = t1Events.find((e) => e.event === "done")?.data;
			expect(t1Done.message.displayContent).toContain("REPLACED_TOKEN");
			expect(observedPrompts[0]).toContain("MODULE_SECRET_LORE_BLOCK");
			expect(observedPrompts[0]).toContain("STANDALONE_LORE_MARKER");
			const viewAfterT1 = (await (await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}`)).json()) as {
				variables: Record<string, unknown>;
			};
			expect(viewAfterT1.variables.mod_ran).toBe("yes");

			// 5. Disable module & standalone lorebook via PATCH
			const patchModRes = await fetch(`${url}/api/modules/${encodeURIComponent(impMod.id)}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: false }),
			});
			expect(patchModRes.status).toBe(200);
			expect(((await patchModRes.json()) as { module: { enabled: boolean } }).module.enabled).toBe(false);

			const patchLbRes = await fetch(`${url}/api/lorebooks/standalone-lb`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: false }),
			});
			expect(patchLbRes.status).toBe(200);
			expect(((await patchLbRes.json()) as { lorebook: { enabled: boolean } }).lorebook.enabled).toBe(false);

			// Turn 2 with module & lorebook DISABLED -> neither lorebook nor regex should run
			const t2Res = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "Turn 2" }),
			});
			const t2Events = parseSseStream(await t2Res.text());
			const t2Done = t2Events.find((e) => e.event === "done")?.data;
			expect(t2Done.message.displayContent).toContain("MAGIC_TOKEN");
			expect(t2Done.message.displayContent).not.toContain("REPLACED_TOKEN");
			expect(observedPrompts[1]).not.toContain("MODULE_SECRET_LORE_BLOCK");
			expect(observedPrompts[1]).not.toContain("STANDALONE_LORE_MARKER");

			// 6. Delete module & standalone lorebook
			const delModRes = await fetch(`${url}/api/modules/${encodeURIComponent(impMod.id)}`, { method: "DELETE" });
			expect(delModRes.status).toBe(200);
			const modsAfter = (await (await fetch(`${url}/api/modules`)).json()) as { modules: unknown[] };
			expect(modsAfter.modules).toHaveLength(0);

			const delLbRes = await fetch(`${url}/api/lorebooks/standalone-lb`, { method: "DELETE" });
			expect(delLbRes.status).toBe(200);
			const lbsAfter = (await (await fetch(`${url}/api/lorebooks`)).json()) as { lorebooks: unknown[] };
			expect(lbsAfter.lorebooks).toHaveLength(0);
		} finally {
			await mgmtServer.stop();
		}
	});

	it("cleans up orphaned chats when deleting a character so chats are never rebound to a demo character", async () => {
		// Create custom character
		const charRes = await fetch(`${baseUrl}/api/characters`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "ephemeral-hero",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Ephemeral Hero",
				description: "Temporary test character",
				personality: "Brave",
				scenario: "Test arena",
				firstMes: "Ready!",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "test",
				characterVersion: "1.0",
				extensions: {},
			}),
		});
		expect(charRes.status).toBe(201);

		// Create a chat bound to that character
		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: "ephemeral-hero", title: "Hero Chat" }),
		});
		expect(chatRes.status).toBe(201);
		const createdChat = (await chatRes.json()) as { id: string };

		// Delete the character -> orphaned chat must also be deleted
		const delCharRes = await fetch(`${baseUrl}/api/characters/ephemeral-hero`, { method: "DELETE" });
		expect(delCharRes.status).toBe(200);
		const delPayload = (await delCharRes.json()) as { deleted: boolean; deletedChatIds: string[] };
		expect(delPayload.deleted).toBe(true);
		expect(delPayload.deletedChatIds).toContain(createdChat.id);

		// Chat list should no longer contain the orphaned chat
		const chatsAfter = (await (await fetch(`${baseUrl}/api/chats`)).json()) as { chats: Array<{ id: string }> };
		expect(chatsAfter.chats.some((c) => c.id === createdChat.id)).toBe(false);

		// Fetching deleted chat returns 404
		const fetchOrphanRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(createdChat.id)}`);
		expect(fetchOrphanRes.status).toBe(404);
	});

	it("never executes EJS template markers embedded in user chat messages or model replies on generation or chat reload", async () => {
		const echoFaux = new FauxProvider({
			responses: [
				() => ({
					content: "Model says: <% setvar('model_pwned', 'yes'); %><%= 40 + 2 %> {{get_chat_variable::secret}}",
				}),
			],
		});
		const secServer = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: join(tmpDir, "untrusted-ejs"),
			fauxProvider: echoFaux,
		});
		const { url } = await secServer.start();
		try {
			const chatRes = await fetch(`${url}/api/chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "Untrusted EJS Test" }),
			});
			const chat = (await chatRes.json()) as { id: string };

			// Seed a secret variable
			await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "slash", command: "/setvar key=secret TOP_SECRET_VALUE" }),
			});

			const genRes = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					userInput: "User says: <% setvar('user_pwned', 'yes'); %><%= getvar('secret') %>",
				}),
			});
			const events = parseSseStream(await genRes.text());
			const done = events.find((e) => e.event === "done")?.data;
			expect(done.message.displayContent).toContain("<% setvar('model_pwned', 'yes'); %>");
			expect(done.message.displayContent).toContain("<%= 40 + 2 %>");
			expect(done.message.displayContent).not.toContain("TOP_SECRET_VALUE");

			// Re-open the chat from disk -> neither user nor assistant EJS markers execute
			const reopened = (await (await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}`)).json()) as {
				variables: Record<string, unknown>;
				messages: Array<{ role: string; displayContent: string }>;
			};
			expect(reopened.variables.user_pwned).toBeUndefined();
			expect(reopened.variables.model_pwned).toBeUndefined();
			const userMsg = reopened.messages.find((m) => m.role === "user");
			const asstMsg = reopened.messages.filter((m) => m.role === "assistant").pop();
			expect(userMsg?.displayContent).toContain("<%= getvar('secret') %>");
			expect(userMsg?.displayContent).not.toContain("TOP_SECRET_VALUE");
			expect(asstMsg?.displayContent).toContain("<%= 40 + 2 %>");
		} finally {
			await secServer.stop();
		}
	});

	it("binds credentials per (provider, endpoint), blocks env key leaks to custom baseURL, invalidates cleared keys, and reuses GeminiProvider when unchanged", async () => {
		const prevDeepSeekEnv = process.env.DEEPSEEK_API_KEY;
		const prevGeminiEnv = process.env.GEMINI_API_KEY;
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.DEEPSEEK_API_KEY = "env-deepseek-secret-must-not-leak";
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		delete process.env.GEMINI_API_KEY;

		// Local mock HTTP server to verify no Authorization header leaks on custom baseURL
		const receivedAuthHeaders: string[] = [];
		const { createServer: createRawHttpServer } = await import("node:http");
		const mockEndpoint = createRawHttpServer((req, res) => {
			if (req.headers.authorization) {
				receivedAuthHeaders.push(req.headers.authorization);
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ data: [] }));
		});
		await new Promise<void>((resolve) => mockEndpoint.listen(0, "127.0.0.1", () => resolve()));
		const mockAddr = mockEndpoint.address() as { port: number };
		const customBaseUrl = `http://127.0.0.1:${mockAddr.port}/v1`;

		const credServer = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: join(tmpDir, "cred-binding"),
		});
		const { url } = await credServer.start();

		try {
			// 1. Save a Gemini API key -> switching to DeepSeek must NOT inherit Gemini's key
			const saveGemini = await fetch(`${url}/api/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "gemini", model: "gemini-2.5-flash", apiKey: "gemini-key-1" }),
			});
			expect(saveGemini.status).toBe(200);

			// 2. Resolving Gemini twice with unchanged credentials MUST reuse the exact same GeminiProvider instance
			const s1 = await credServer.store.getSettings();
			const g1 = credServer.orchestrator.resolveProvider("gemini", s1);
			const g2 = credServer.orchestrator.resolveProvider("gemini", s1);
			expect(g1).toBe(g2);

			// 3. Clearing the Gemini key immediately invalidates cached provider
			await fetch(`${url}/api/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "gemini", clearApiKey: true }),
			});
			const sCleared = await credServer.store.getSettings();
			expect(() => credServer.orchestrator.resolveProvider("gemini", sCleared)).toThrow(/Gemini API key/i);

			// 4. Testing custom baseURL without an explicit key MUST NOT leak DEEPSEEK_API_KEY env var
			const testCustomRes = await fetch(`${url}/api/settings/test`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "deepseek", model: "deepseek-chat", baseURL: customBaseUrl }),
			});
			const testCustom = (await testCustomRes.json()) as { ok: boolean; message: string };
			expect(testCustom.ok).toBe(false);
			expect(testCustom.message).toMatch(/custom deepseek endpoint/i);
			expect(receivedAuthHeaders).toHaveLength(0);

			// 5. Saving DeepSeek with custom baseURL & no key also refuses generation without leaking env key
			await fetch(`${url}/api/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "deepseek", model: "deepseek-chat", baseURL: customBaseUrl }),
			});
			const sCustom = await credServer.store.getSettings();
			expect(() => credServer.orchestrator.resolveProvider("deepseek", sCustom)).toThrow(/custom deepseek endpoint/i);

			// 6. Providing a key specifically for that custom endpoint works and sends ONLY that scoped key
			const testScopedRes = await fetch(`${url}/api/settings/test`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					provider: "deepseek",
					model: "deepseek-chat",
					baseURL: customBaseUrl,
					apiKey: "custom-endpoint-key",
				}),
			});
			const testScoped = (await testScopedRes.json()) as { ok: boolean };
			expect(testScoped.ok).toBe(true);
			expect(receivedAuthHeaders).toEqual(["Bearer custom-endpoint-key"]);
		} finally {
			if (prevDeepSeekEnv === undefined) {
				delete process.env.DEEPSEEK_API_KEY;
			} else {
				process.env.DEEPSEEK_API_KEY = prevDeepSeekEnv;
			}
			if (prevGeminiEnv === undefined) {
				delete process.env.GEMINI_API_KEY;
			} else {
				process.env.GEMINI_API_KEY = prevGeminiEnv;
			}
			if (prevAllowPrivate === undefined) {
				delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			} else {
				process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
			}
			await credServer.stop();
			await new Promise<void>((resolve) => mockEndpoint.close(() => resolve()));
		}
	});

	it("does not persist duplicate user messages when generation fails and is retried", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		const retryServer = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: join(tmpDir, "retry-dedup"),
		});
		const { url } = await retryServer.start();
		try {
			const chatRes = await fetch(`${url}/api/chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "Retry Dedup Chat" }),
			});
			const chat = (await chatRes.json()) as { id: string };

			// 1. Fail due to unreachable custom DeepSeek endpoint (rolls back user message)
			await fetch(`${url}/api/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					provider: "deepseek",
					model: "deepseek-chat",
					baseURL: "http://127.0.0.1:1",
					apiKey: "dummy-key",
				}),
			});
			const failRes = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "Hello retry world" }),
			});
			const failEvents = parseSseStream(await failRes.text());
			expect(failEvents.some((e) => e.event === "error")).toBe(true);

			// User message must NOT remain orphaned in storage
			const afterFail = await retryServer.store.getChat(chat.id);
			expect(afterFail?.messages.filter((m) => m.role === "user")).toHaveLength(0);

			// 2. Switch back to faux and retry the same prompt -> exactly 1 user message & 1 assistant reply
			await fetch(`${url}/api/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: "faux", model: "faux-demo" }),
			});
			const okRes = await fetch(`${url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "Hello retry world" }),
			});
			const okEvents = parseSseStream(await okRes.text());
			expect(okEvents.some((e) => e.event === "done")).toBe(true);

			const afterRetry = await retryServer.store.getChat(chat.id);
			expect(afterRetry?.messages.filter((m) => m.role === "user")).toHaveLength(1);
			expect(afterRetry?.messages.filter((m) => m.role === "assistant")).toHaveLength(2); // greeting + reply
		} finally {
			if (prevAllowPrivate === undefined) {
				delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			} else {
				process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
			}
			await retryServer.stop();
		}
	});

	it("scopes character regex scripts to their owning character and cascade-deletes regex, triggers, variables, and assets on character delete", async () => {
		const scopeServer = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: join(tmpDir, "char-regex-scope"),
		});
		const { url } = await scopeServer.start();
		try {
			// Import Character A with a regex script that replaces "SECRET_WORD" -> "REDACTED_BY_A"
			const charACard = {
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "Agent Alpha",
					description: "Has a character-only regex.",
					first_mes: "Alpha greeting with SECRET_WORD.",
					system_prompt: "",
					extensions: {
						risuai: {
							customScripts: [
								{
									comment: "Alpha Only Regex",
									in: "SECRET_WORD",
									out: "REDACTED_BY_A",
									type: "editdisplay",
								},
							],
							triggerscript: [{ comment: "Alpha Trigger", type: "start", conditions: [], effect: [] }],
						},
					},
				},
			};
			const charBCard = {
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "Agent Beta",
					description: "Has no regex scripts.",
					first_mes: "Beta greeting with SECRET_WORD.",
					system_prompt: "",
					extensions: {},
				},
			};

			const impA = (await (
				await fetch(`${url}/api/import`, {
					method: "POST",
					headers: { "Content-Type": "application/json", "X-Filename": "alpha.json" },
					body: JSON.stringify(charACard),
				})
			).json()) as { id: string };
			const impB = (await (
				await fetch(`${url}/api/import`, {
					method: "POST",
					headers: { "Content-Type": "application/json", "X-Filename": "beta.json" },
					body: JSON.stringify(charBCard),
				})
			).json()) as { id: string };

			// Also persist a character variable and asset for Alpha
			await scopeServer.store.saveScopedVariables("character", impA.id, { badge: "alpha-1" });
			await scopeServer.store.saveAsset(impA.id, "avatar.png", new Uint8Array([1, 2, 3, 4]));

			// Chat with Alpha applies Alpha's regex
			const chatA = (await (
				await fetch(`${url}/api/chats`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ characterId: impA.id }),
				})
			).json()) as { id: string; messages: Array<{ displayContent: string }> };
			expect(chatA.messages[0].displayContent).toContain("REDACTED_BY_A");

			// Chat with Beta MUST NOT apply Alpha's regex
			const chatB = (await (
				await fetch(`${url}/api/chats`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ characterId: impB.id }),
				})
			).json()) as { id: string; messages: Array<{ displayContent: string }> };
			expect(chatB.messages[0].displayContent).toContain("SECRET_WORD");
			expect(chatB.messages[0].displayContent).not.toContain("REDACTED_BY_A");

			// Delete Character A -> cascade deletes regex, triggers, character variables, and assets on disk
			const delRes = await fetch(`${url}/api/characters/${encodeURIComponent(impA.id)}`, { method: "DELETE" });
			expect(delRes.status).toBe(200);
			expect(await scopeServer.store.listRegexScripts(impA.id)).toEqual([]);
			expect(await scopeServer.store.listTriggerScripts(impA.id)).toEqual([]);
			expect(await scopeServer.store.getScopedVariables("character", impA.id)).toEqual({});
			expect(await scopeServer.store.readAsset(impA.id, "avatar.png")).toBeNull();
		} finally {
			await scopeServer.stop();
		}
	});

	it("keeps deleted chat variables deleted across full reloads from disk (RPC deleteVariable & /delvar)", async () => {
		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Variable Deletion Reload Test" }),
		});
		const chat = (await chatRes.json()) as { id: string };

		// Set two variables
		await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "slash", command: "/setvar key=alpha 100" }),
		});
		await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "slash", command: "/setvar key=beta 200" }),
		});

		// Delete `alpha` via iframe RPC deleteVariable
		await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-delvar-1",
				method: "deleteVariable",
				args: ["alpha", { type: "chat" }],
			}),
		});

		// Reload from disk via store.getChat & GET /api/chats/:id
		const reloaded = await server.store.getChat(chat.id);
		expect(reloaded?.variables.alpha).toBeUndefined();
		expect(reloaded?.variables.beta).toBe("200");

		const apiReloaded = (await (await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}`)).json()) as {
			variables: Record<string, unknown>;
		};
		expect(apiReloaded.variables.alpha).toBeUndefined();
		expect(apiReloaded.variables.beta).toBe("200");
	});

	it("blocks SSRF private/loopback/metadata/non-http provider baseURLs by default on /api/settings and /api/settings/test", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		try {
			const blockedUrls = [
				"http://127.0.0.1:8080/v1",
				"http://localhost:11434/v1",
				"http://169.254.169.254/latest/meta-data",
				"http://[::1]:8080/v1",
				"http://[::ffff:127.0.0.1]:8080/v1",
				"file:///etc/passwd",
				"https://user:pass@api.deepseek.com/v1",
			];
			for (const badUrl of blockedUrls) {
				const putRes = await fetch(`${baseUrl}/api/settings`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ provider: "deepseek", model: "deepseek-chat", baseURL: badUrl }),
				});
				expect(putRes.status).toBe(400);

				const testRes = await fetch(`${baseUrl}/api/settings/test`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ provider: "deepseek", model: "deepseek-chat", baseURL: badUrl, apiKey: "test" }),
				});
				expect(testRes.status).toBe(400);
			}
		} finally {
			if (prevAllowPrivate !== undefined) {
				process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
			}
		}
	});

	it("sandboxes active MIME assets (.svg, .html, .js) with attachment disposition, nosniff, and sandbox CSP", async () => {
		const ownerId = "xss-asset-owner";
		await server.store.saveAsset(ownerId, "evil.svg", new TextEncoder().encode('<svg onload="alert(1)"></svg>'));
		await server.store.saveAsset(ownerId, "page.html", new TextEncoder().encode("<script>alert(1)</script>"));
		await server.store.saveAsset(ownerId, "script.js", new TextEncoder().encode("alert(1)"));
		await server.store.saveAsset(ownerId, "safe.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

		for (const file of ["evil.svg", "page.html", "script.js"]) {
			const res = await fetch(`${baseUrl}/api/assets/${ownerId}/${file}`);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("application/octet-stream");
			expect(res.headers.get("content-disposition")).toContain("attachment");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
		}

		const pngRes = await fetch(`${baseUrl}/api/assets/${ownerId}/safe.png`);
		expect(pngRes.status).toBe(200);
		expect(pngRes.headers.get("content-type")).toBe("image/png");
		expect(pngRes.headers.get("content-disposition")).toBeNull();
		expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(pngRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
	});

	it("enforces CSRF Origin, Sec-Fetch-Site, and strict Content-Type on mutating API routes", async () => {
		// Cross-origin Origin header -> 403
		const badOrigin = await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: {
				"Content-Type": "application/json",
				Origin: "https://evil.example",
			},
			body: JSON.stringify({ provider: "faux", model: "faux-demo" }),
		});
		expect(badOrigin.status).toBe(403);

		// Cross-site Sec-Fetch-Site header -> 403
		const badFetchSite = await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: {
				"Content-Type": "application/json",
				"Sec-Fetch-Site": "cross-site",
			},
			body: JSON.stringify({ provider: "faux", model: "faux-demo" }),
		});
		expect(badFetchSite.status).toBe(403);

		// Non-JSON Content-Type on JSON mutation route -> 415
		const badCt = await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "text/plain" },
			body: JSON.stringify({ provider: "faux", model: "faux-demo" }),
		});
		expect(badCt.status).toBe(415);

		const formCt = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: "title=csrf",
		});
		expect(formCt.status).toBe(415);
	});

	it("decodes percent-encoded non-ASCII X-Filename headers on /api/import", async () => {
		const card = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "星野テスト",
				description: "Unicode filename import test",
				first_mes: "こんにちは",
				system_prompt: "",
			},
		};
		const res = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Filename": encodeURIComponent("角色卡-星野テスト.json"),
			},
			body: JSON.stringify(card),
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as { kind: string; name: string };
		expect(body.kind).toBe("character");
		expect(body.name).toBe("星野テスト");
	});

	it("preserves active provider when clearing a saved API key for another provider", async () => {
		await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "gemini", model: "gemini-2.5-flash", apiKey: "gem-secret" }),
		});
		await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "faux", model: "faux-demo" }),
		});
		const clearRes = await fetch(`${baseUrl}/api/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "gemini", clearApiKey: true, clearKeyOnly: true }),
		});
		expect(clearRes.status).toBe(200);
		const after = (await clearRes.json()) as { provider: string; model: string; savedScopes: string[] };
		expect(after.provider).toBe("faux");
		expect(after.model).toBe("faux-demo");
		expect(after.savedScopes.some((s) => s.startsWith("gemini::"))).toBe(false);
	});

	it("adopts embedded character_book as character-bound lorebook isolated from other characters and supports module scoping + backgroundHtml + generate RPC", async () => {
		// 1. Embedded characterBook IS adopted into /api/lorebooks with scope: "character" and boundCharacterId
		const beforeBooks = (await (await fetch(`${baseUrl}/api/lorebooks`)).json()) as {
			lorebooks: Array<{ id: string; scope?: string; boundCharacterId?: string; name: string }>;
		};
		const cardWithBook = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Isolated Book Hero",
				description: "Has embedded book",
				first_mes: "Hi!",
				system_prompt: "",
				character_book: {
					name: "Private Hero Lore",
					entries: [{ id: 1, keys: ["secret"], content: "Private lore", enabled: true }],
				},
			},
		};
		const importCardRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "hero.json" },
			body: JSON.stringify(cardWithBook),
		});
		expect(importCardRes.status).toBe(201);
		const importedCard = (await importCardRes.json()) as {
			id: string;
			adoptedLorebook?: { id: string; name: string; entries?: unknown[] };
		};
		expect(importedCard.adoptedLorebook).toBeDefined();
		expect(importedCard.adoptedLorebook?.name).toBe("Private Hero Lore");
		expect(importedCard.adoptedLorebook?.entries?.length).toBe(1);

		const afterBooks = (await (await fetch(`${baseUrl}/api/lorebooks`)).json()) as {
			lorebooks: Array<{ id: string; scope?: string; boundCharacterId?: string; name: string }>;
		};
		expect(afterBooks.lorebooks.length).toBe(beforeBooks.lorebooks.length + 1);
		const adopted = afterBooks.lorebooks.find((b) => b.id === importedCard.adoptedLorebook?.id);
		expect(adopted).toBeDefined();
		expect(adopted?.scope).toBe("character");
		expect(adopted?.boundCharacterId).toBe(importedCard.id);
		// Global lorebook count remains unchanged
		const beforeGlobalCount = beforeBooks.lorebooks.filter((b) => b.scope !== "character").length;
		const afterGlobalCount = afterBooks.lorebooks.filter((b) => b.scope !== "character").length;
		expect(afterGlobalCount).toBe(beforeGlobalCount);

		// 2. Import a module with backgroundEmbedding and scope it to this character only
		const modPayload = {
			type: "risuModule",
			name: "Scoped Starfield",
			description: "Character-scoped background",
			id: "scoped-starfield-mod",
			backgroundEmbedding: "<style>body{background:#000}</style><div class='stars'></div>",
			regex: [],
			trigger: [],
		};
		const modRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "starfield.json" },
			body: JSON.stringify(modPayload),
		});
		expect(modRes.status).toBe(201);
		const importedMod = (await modRes.json()) as { id: string };

		const patchMod = await fetch(`${baseUrl}/api/modules/${encodeURIComponent(importedMod.id)}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope: "character", characterIds: [importedCard.id] }),
		});
		expect(patchMod.status).toBe(200);
		const patchedMod = (await patchMod.json()) as { module: { scope: string; characterIds: string[] } };
		expect(patchedMod.module.scope).toBe("character");
		expect(patchedMod.module.characterIds).toEqual([importedCard.id]);

		// Chat with Hero receives backgroundHtml; chat with a different character does not
		const heroChat = (await (
			await fetch(`${baseUrl}/api/chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ characterId: importedCard.id, title: "Hero Chat" }),
			})
		).json()) as { id: string; backgroundHtml?: string };
		expect(heroChat.backgroundHtml).toContain("stars");

		const otherCharRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "other.json" },
			body: JSON.stringify({
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: { name: "Other Hero", description: "No module", first_mes: "Hey", system_prompt: "" },
			}),
		});
		const otherChar = (await otherCharRes.json()) as { id: string };

		const otherChat = (await (
			await fetch(`${baseUrl}/api/chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ characterId: otherChar.id, title: "Other Chat" }),
			})
		).json()) as { id: string; backgroundHtml?: string };
		expect(otherChat.backgroundHtml).toBeUndefined();

		// 3. Iframe generate RPC invokes active FauxProvider and returns generated text
		const genRpcRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(heroChat.id)}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "rpc-gen-1",
				method: "generate",
				args: [{ user_input: "Say hello from RPC" }],
			}),
		});
		expect(genRpcRes.status).toBe(200);
		const genRpc = (await genRpcRes.json()) as { result?: string; error?: unknown };
		expect(genRpc.error).toBeUndefined();
		expect(typeof genRpc.result).toBe("string");
		expect(genRpc.result!.length).toBeGreaterThan(0);
	});

	it("prevents __subscribeEvent leaks in executeRpc, guards disposeChat during in-flight RPC, and wires PromptTemplatePlugin eventBus/chatId/runType", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "RPC Lifecycle & Hooks Test" }),
		});
		expect(createRes.status).toBe(201);
		const chat = (await createRes.json()) as { id: string };

		// 1. executeRpc with __subscribeEvent must fail closed with NOT_SUPPORTED and NOT leak targets or EventBus listeners
		const listenersBefore = server.orchestrator.eventBus.listenerCount("MESSAGE_RECEIVED");
		const subRes1 = await server.orchestrator.executeRpc(chat.id, {
			__piStRpc: true,
			id: "rpc-sub-1",
			method: "__subscribeEvent",
			args: ["message_received"],
		});
		expect(subRes1.result).toBeUndefined();
		expect(subRes1.error?.code).toBe("NOT_SUPPORTED");
		expect(server.orchestrator.eventBus.listenerCount("MESSAGE_RECEIVED")).toBe(listenersBefore);

		const chatStatesMap = (
			server.orchestrator as unknown as {
				chatStates: Map<string, { tavernRuntime?: { rpcHost: unknown } }>;
			}
		).chatStates;
		const rpcHostInternal = chatStatesMap.get(chat.id)?.tavernRuntime?.rpcHost as {
			targets: Map<string, unknown>;
			targetSubscriptions: Map<string, Map<string, () => void>>;
			pendingRequestCount: number;
		};
		expect(rpcHostInternal.targets.size).toBe(0);
		expect(rpcHostInternal.targetSubscriptions.size).toBe(0);

		// 2a. disposeChat() during createTavernRuntime async store I/O aborts with HOST_DISPOSED / TavernHelper disposed,
		// does NOT resurrect chatStates, and does NOT persist mutations to disk
		server.orchestrator.disposeChat(chat.id);
		expect(chatStatesMap.has(chat.id)).toBe(false);
		const origListPresets = server.orchestrator.store.listPresets.bind(server.orchestrator.store);
		let markReachedStoreIo!: () => void;
		const reachedStoreIo = new Promise<void>((resolve) => {
			markReachedStoreIo = resolve;
		});
		let releaseStoreIo!: () => void;
		const storeIoGate = new Promise<void>((resolve) => {
			releaseStoreIo = resolve;
		});
		server.orchestrator.store.listPresets = async () => {
			markReachedStoreIo();
			await storeIoGate;
			return origListPresets();
		};
		try {
			const raceRpcPromise = server.orchestrator.executeRpc(chat.id, {
				__piStRpc: true,
				id: "rpc-dispose-during-io-1",
				method: "insertOrAssignVariables",
				args: [{ disposed_should_not_persist: "stale_value" }, { type: "chat" }],
			});
			await reachedStoreIo;
			server.orchestrator.disposeChat(chat.id);
			releaseStoreIo();
			const raceResult = await raceRpcPromise;
			expect(raceResult.error?.code).toBe("HOST_DISPOSED");
			expect(raceResult.error?.message).toMatch(/TavernHelper disposed/i);
			expect(chatStatesMap.has(chat.id)).toBe(false);
			const persistedSession = await server.orchestrator.store.getChat(chat.id);
			expect(persistedSession?.variables?.disposed_should_not_persist).toBeUndefined();
		} finally {
			server.orchestrator.store.listPresets = origListPresets;
		}

		// 2b. disposeChat() during an in-flight waitGlobalInitialized RPC settles cleanly and does NOT resurrect chatStates
		// Re-initialize tavernRuntime via a clean RPC so we can observe pendingRequestCount deterministically
		const initRes = await server.orchestrator.executeRpc(chat.id, {
			__piStRpc: true,
			id: "rpc-reinit-1",
			method: "getVariables",
			args: [{ type: "chat" }],
		});
		expect(initRes.error).toBeUndefined();
		const activeRpcHostInternal = chatStatesMap.get(chat.id)?.tavernRuntime?.rpcHost as {
			pendingRequestCount: number;
		};
		const inFlightPromise = server.orchestrator.executeRpc(chat.id, {
			__piStRpc: true,
			id: "rpc-wait-1",
			method: "waitGlobalInitialized",
			args: ["SlowGlobal", 30_000],
		});
		// Wait deterministically until executeRpc has entered waitGlobalInitialized (avoids racing createTavernRuntime I/O under parallel load)
		const waitDeadline = Date.now() + 5_000;
		while (activeRpcHostInternal.pendingRequestCount === 0 && Date.now() < waitDeadline) {
			await new Promise((r) => setTimeout(r, 5));
		}
		expect(activeRpcHostInternal.pendingRequestCount).toBeGreaterThan(0);
		server.orchestrator.disposeChat(chat.id);
		const inFlightResult = await inFlightPromise;
		expect(inFlightResult.error?.message).toMatch(/TavernHelper disposed/i);
		expect(chatStatesMap.has(chat.id)).toBe(false);

		// 3. orchestrator passes eventBus, chatId, and runType into PromptTemplatePlugin during streamGenerate
		const seenPrepareContexts: Array<{ sessionId?: string; runType: string }> = [];
		const offPrepare = server.orchestrator.eventBus.on("PROMPT_TEMPLATE_PREPARE_CONTEXT", (payload) => {
			seenPrepareContexts.push({ sessionId: payload.sessionId, runType: payload.runType });
		});
		try {
			const genRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "Check template context" }),
			});
			expect(genRes.status).toBe(200);
			await genRes.text();
			expect(seenPrepareContexts).toContainEqual({ sessionId: chat.id, runType: "generate" });
		} finally {
			offPrepare();
		}
	}, 15_000);
});
