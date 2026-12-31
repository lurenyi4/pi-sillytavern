import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FauxProvider, type GenerateRequest } from "@pi-sillytavern/ai-bridge";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

describe("Character-Bound Lorebook & SillyTavern Parity", () => {
	let dataDir: string;
	let server: PiSillyTavernServer;
	let baseUrl: string;
	const capturedRequests: GenerateRequest[] = [];

	beforeAll(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "pi-st-parity-"));
		const recordAndReply = (req: GenerateRequest) => {
			capturedRequests.push(req);
			return { content: "Parity test reply." };
		};
		const faux = new FauxProvider({
			responses: Array.from({ length: 30 }, () => recordAndReply),
		});
		server = createServer({ dataDir, port: 0, host: "127.0.0.1", fauxProvider: faux });
		const started = await server.start();
		baseUrl = started.url;
	});

	afterAll(async () => {
		if (server) await server.stop();
		await rm(dataDir, { recursive: true, force: true });
	});

	it("adopts embedded character_book with preserved name, isolates across characters, populates alternate_greetings swipes, and supports world_info regex", async () => {
		// Import Character A with embedded character_book + alternate_greetings + world_info regex
		const cardA = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Elara",
				description: "Elara is an arcane scholar.",
				first_mes: "Greeting one for {{user}}.",
				alternate_greetings: ["Greeting two for {{user}}.", "Greeting three for {{user}}."],
				post_history_instructions: "Keep answers concise.",
				creator_notes: "Parity test card",
				extensions: {
					regex_scripts: [
						{
							id: "rx-wi-1",
							scriptName: "World Info Replacer",
							findRegex: "SECRET_MOONSTONE_LORE_RAW",
							replaceString: "SECRET_MOONSTONE_LORE_TRANSFORMED",
							placement: [5], // world_info
							promptOnly: true,
							disabled: false,
						},
					],
				},
				character_book: {
					name: "Elara Arcane Grimoire",
					entries: [
						{
							id: 1,
							keys: ["moonstone"],
							content: "SECRET_MOONSTONE_LORE_RAW",
							enabled: true,
							constant: false,
							insertion_order: 100,
							position: "at_depth",
							depth: 1,
							role: "system",
						},
					],
				},
			},
		};

		const importARes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "elara.json" },
			body: JSON.stringify(cardA),
		});
		expect(importARes.status).toBe(201);
		const importedA = (await importARes.json()) as {
			id: string;
			adoptedLorebook?: { id: string; name: string; entries?: unknown[] };
		};
		expect(importedA.adoptedLorebook?.name).toBe("Elara Arcane Grimoire");
		expect(importedA.adoptedLorebook?.entries?.length).toBe(1);

		// Verify Character A extensions.world is linked to adopted lorebook
		const charADetail = (await (await fetch(`${baseUrl}/api/characters/${importedA.id}`)).json()) as {
			character: { extensions?: { world?: string }; alternateGreetings?: string[]; postHistoryInstructions?: string };
		};
		expect(charADetail.character.extensions?.world).toBe(importedA.adoptedLorebook?.id);
		expect(charADetail.character.alternateGreetings).toHaveLength(2);
		expect(charADetail.character.postHistoryInstructions).toBe("Keep answers concise.");

		// Import a second card with the SAME character_book name to verify non-clobbering IDs
		const cardAClone = {
			...cardA,
			data: { ...cardA.data, name: "Elara Clone" },
		};
		const importCloneRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "elara-clone.json" },
			body: JSON.stringify(cardAClone),
		});
		expect(importCloneRes.status).toBe(201);
		const importedClone = (await importCloneRes.json()) as {
			id: string;
			adoptedLorebook?: { id: string; name: string };
		};
		expect(importedClone.adoptedLorebook?.id).toBeDefined();
		expect(importedClone.adoptedLorebook?.id).not.toBe(importedA.adoptedLorebook?.id);

		// Import Character B without any lorebook
		const importBRes = await fetch(`${baseUrl}/api/import`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Filename": "brent.json" },
			body: JSON.stringify({
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: { name: "Brent", description: "A blacksmith.", first_mes: "Hammer time." },
			}),
		});
		expect(importBRes.status).toBe(201);
		const importedB = (await importBRes.json()) as { id: string };

		// Create chat with Character A -> opening message should have 3 swipes (first_mes + 2 alternate_greetings)
		const chatARes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: importedA.id, title: "Elara Chat" }),
		});
		expect(chatARes.status).toBe(201);
		const chatA = (await chatARes.json()) as {
			id: string;
			messages: Array<{ content: string; swipes: Array<{ content: string }> }>;
		};
		expect(chatA.messages).toHaveLength(1);
		expect(chatA.messages[0].swipes).toHaveLength(3);
		expect(chatA.messages[0].swipes[0].content).toContain("Greeting one");
		expect(chatA.messages[0].swipes[1].content).toContain("Greeting two");
		expect(chatA.messages[0].swipes[2].content).toContain("Greeting three");

		// Send trigger keyword "moonstone" in Character A's chat -> adopted lorebook MUST inject & world_info regex MUST run
		capturedRequests.length = 0;
		const genARes = await fetch(`${baseUrl}/api/chats/${chatA.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Tell me about the moonstone." }),
		});
		expect(genARes.status).toBe(200);
		await genARes.text();
		expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
		const promptA = capturedRequests[capturedRequests.length - 1].compiledPrompt.fullCanonical;
		expect(promptA).toContain("SECRET_MOONSTONE_LORE_TRANSFORMED");
		expect(promptA).not.toContain("SECRET_MOONSTONE_LORE_RAW");

		// Send exact same trigger keyword "moonstone" in Character B's chat -> Character A's bound lorebook MUST NOT leak!
		const chatBRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: importedB.id, title: "Brent Chat" }),
		});
		expect(chatBRes.status).toBe(201);
		const chatB = (await chatBRes.json()) as { id: string };

		capturedRequests.length = 0;
		const genBRes = await fetch(`${baseUrl}/api/chats/${chatB.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Tell me about the moonstone." }),
		});
		expect(genBRes.status).toBe(200);
		await genBRes.text();
		expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
		const promptB = capturedRequests[capturedRequests.length - 1].compiledPrompt.fullCanonical;
		expect(promptB).not.toContain("SECRET_MOONSTONE_LORE");

		// Create a new lorebook via POST /api/lorebooks and bind as auxiliary to Character A
		const createBookRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Aux Alchemy",
				scope: "character",
				entries: [
					{
						uid: "aux-1",
						keys: ["elixir"],
						secondaryKeys: [],
						content: "AUX_ELIXIR_LORE",
						constant: false,
						selective: false,
						insertionOrder: 50,
						enabled: true,
					},
				],
			}),
		});
		expect(createBookRes.status).toBe(201);
		const createdAux = (await createBookRes.json()) as { lorebook: { id: string; name: string } };

		// Bind auxiliary lorebook via PUT /api/characters/:id
		const updateCharRes = await fetch(`${baseUrl}/api/characters/${importedA.id}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				extensions: {
					world: importedA.adoptedLorebook?.id,
					extraWorldbooks: [createdAux.lorebook.id],
				},
			}),
		});
		expect(updateCharRes.status).toBe(200);

		// Verify auxiliary lorebook triggers in Character A's chat
		capturedRequests.length = 0;
		const genAAuxRes = await fetch(`${baseUrl}/api/chats/${chatA.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Brew an elixir." }),
		});
		expect(genAAuxRes.status).toBe(200);
		await genAAuxRes.text();
		expect(capturedRequests[capturedRequests.length - 1].compiledPrompt.fullCanonical).toContain("AUX_ELIXIR_LORE");

		// Update primary lorebook via PUT /api/lorebooks/:id and verify sync with Character A
		const updateBookRes = await fetch(`${baseUrl}/api/lorebooks/${importedA.adoptedLorebook?.id}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Elara Arcane Grimoire",
				entries: [
					{
						uid: "1",
						keys: ["moonstone"],
						secondaryKeys: [],
						content: "UPDATED_MOONSTONE_LORE",
						constant: false,
						selective: false,
						insertionOrder: 100,
						enabled: true,
						position: "at_depth",
						depth: 1,
						role: "system",
					},
				],
			}),
		});
		expect(updateBookRes.status).toBe(200);
		const charAAfterBookEdit = (await (await fetch(`${baseUrl}/api/characters/${importedA.id}`)).json()) as {
			character: { characterBook?: { entries: Array<{ content: string }> } };
		};
		expect(charAAfterBookEdit.character.characterBook?.entries[0]?.content).toBe("UPDATED_MOONSTONE_LORE");

		// Delete Character A Clone -> its exclusive adopted lorebook should be deleted, while Character A's remains
		const delCloneRes = await fetch(`${baseUrl}/api/characters/${importedClone.id}`, { method: "DELETE" });
		expect(delCloneRes.status).toBe(200);
		const delCloneJson = (await delCloneRes.json()) as { deletedLorebookIds?: string[] };
		expect(delCloneJson.deletedLorebookIds).toContain(importedClone.adoptedLorebook?.id);

		const booksAfterDelete = (await (await fetch(`${baseUrl}/api/lorebooks`)).json()) as {
			lorebooks: Array<{ id: string }>;
		};
		expect(booksAfterDelete.lorebooks.some((b) => b.id === importedClone.adoptedLorebook?.id)).toBe(false);
		expect(booksAfterDelete.lorebooks.some((b) => b.id === importedA.adoptedLorebook?.id)).toBe(true);
	});

	it("auto-adopts legacy pre-PR character.characterBook on load and preserves it across unrelated PUT edits", async () => {
		// Simulate a legacy pre-PR character JSON directly on disk: has characterBook, no extensions.world, no lorebooks/ file
		const legacyChar = {
			id: "legacy-char-1",
			spec: "chara_card_v2",
			specVersion: "2.0",
			name: "Legacy Sage",
			description: "An ancient sage.",
			personality: "Wise",
			scenario: "Library",
			firstMes: "Greetings, traveler.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "",
			characterVersion: "",
			extensions: {},
			characterBook: {
				id: "legacy-sage-book",
				name: "Legacy Sage Tome",
				enabled: true,
				entries: [
					{
						uid: "leg-1",
						keys: ["prophecy"],
						secondaryKeys: [],
						comment: "Prophecy",
						content: "LEGACY_PROPHECY_CONTENT",
						constant: false,
						selective: false,
						insertionOrder: 100,
						enabled: true,
					},
				],
			},
		};
		await writeFile(join(dataDir, "characters", "legacy-char-1.json"), JSON.stringify(legacyChar, null, 2), "utf8");

		// GET /api/lorebooks must auto-adopt and expose the legacy characterBook
		const lorebooksRes = await fetch(`${baseUrl}/api/lorebooks`);
		expect(lorebooksRes.status).toBe(200);
		const { lorebooks } = (await lorebooksRes.json()) as {
			lorebooks: Array<{ id: string; name: string; scope?: string; boundCharacterId?: string; entryCount?: number }>;
		};
		const adopted = lorebooks.find((b) => b.name === "Legacy Sage Tome");
		expect(adopted).toBeDefined();
		expect(adopted?.scope).toBe("character");
		expect(adopted?.boundCharacterId).toBe("legacy-char-1");
		expect(adopted?.entryCount).toBe(1);

		// Unrelated PUT edit to character (e.g. description only) must NOT wipe characterBook or extensions.world
		const editRes = await fetch(`${baseUrl}/api/characters/legacy-char-1`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ description: "Updated ancient sage description." }),
		});
		expect(editRes.status).toBe(200);
		const edited = (await editRes.json()) as {
			character: {
				description: string;
				extensions?: { world?: string };
				characterBook?: { id: string; entries: Array<{ content: string }> };
			};
		};
		expect(edited.character.description).toBe("Updated ancient sage description.");
		expect(edited.character.extensions?.world).toBe(adopted?.id);
		expect(edited.character.characterBook?.entries[0]?.content).toBe("LEGACY_PROPHECY_CONTENT");
	});

	it("synchronizes bidirectional bindings on POST/PATCH lorebooks, PUT character unbind, TavernHelper.getCharWorldbookNames, and lorebook renames", async () => {
		// Create a fresh character with no lorebooks
		const charRes = await fetch(`${baseUrl}/api/characters`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "sync-char-1",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Sync Hero",
				description: "Hero for sync tests.",
				personality: "",
				scenario: "",
				firstMes: "Ready.",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "",
				extensions: {},
			}),
		});
		expect(charRes.status).toBe(201);

		// 1. POST /api/lorebooks with scope: "character" and boundCharacterId -> links immediately and activates in chat
		const postBookRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Hero Codex",
				scope: "character",
				boundCharacterId: "sync-char-1",
				entries: [
					{
						uid: "hc-1",
						keys: ["aegis"],
						secondaryKeys: [],
						content: "HERO_AEGIS_LORE",
						constant: false,
						selective: false,
						insertionOrder: 50,
						enabled: true,
					},
				],
			}),
		});
		expect(postBookRes.status).toBe(201);
		const { lorebook: heroBook } = (await postBookRes.json()) as { lorebook: { id: string; name: string } };

		const charAfterPost = (await (await fetch(`${baseUrl}/api/characters/sync-char-1`)).json()) as {
			character: { extensions?: { world?: string } };
		};
		expect(charAfterPost.character.extensions?.world).toBe(heroBook.id);

		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: "sync-char-1", title: "Sync Chat" }),
		});
		expect(chatRes.status).toBe(201);
		const syncChat = (await chatRes.json()) as { id: string };

		capturedRequests.length = 0;
		const genRes = await fetch(`${baseUrl}/api/chats/${syncChat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Raise the aegis!" }),
		});
		expect(genRes.status).toBe(200);
		await genRes.text();
		expect(capturedRequests[capturedRequests.length - 1].compiledPrompt.fullCanonical).toContain("HERO_AEGIS_LORE");

		// 2. Name-bound lorebook survives rename by migrating character.extensions.world to stable ID
		await fetch(`${baseUrl}/api/characters/sync-char-1`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ extensions: { world: "Hero Codex" } }),
		});
		const renameRes = await fetch(`${baseUrl}/api/lorebooks/${heroBook.id}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "Renamed Hero Codex" }),
		});
		expect(renameRes.status).toBe(200);
		const charAfterRename = (await (await fetch(`${baseUrl}/api/characters/sync-char-1`)).json()) as {
			character: { extensions?: { world?: string } };
		};
		expect(charAfterRename.character.extensions?.world).toBe(heroBook.id);

		// 3. PUT /api/characters/:id with extensions.world: "" clears boundCharacterId AND TavernHelper.getCharWorldbookNames returns primary: null
		const unbindRes = await fetch(`${baseUrl}/api/characters/sync-char-1`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ extensions: { world: "" } }),
		});
		expect(unbindRes.status).toBe(200);

		const bookAfterUnbind = (await (await fetch(`${baseUrl}/api/lorebooks/${heroBook.id}`)).json()) as {
			lorebook: { boundCharacterId?: string };
		};
		expect(bookAfterUnbind.lorebook.boundCharacterId).toBeUndefined();

		const rpcRes = await fetch(`${baseUrl}/api/chats/${syncChat.id}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				kind: "request",
				id: "rpc-get-wb-1",
				method: "getCharWorldbookNames",
				args: [],
			}),
		});
		expect(rpcRes.status).toBe(200);
		const rpcJson = (await rpcRes.json()) as { result?: { primary: string | null; additional: string[] } };
		expect(rpcJson.result?.primary).toBeNull();

		// 4. PATCH /api/lorebooks/:id to bind a global lorebook to sync-char-1 immediately activates it in chat
		const globalBookRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Patch Bind Tome",
				scope: "global",
				entries: [
					{
						uid: "pb-1",
						keys: ["sunblade"],
						secondaryKeys: [],
						content: "PATCH_BOUND_SUNBLADE_LORE",
						constant: false,
						selective: false,
						insertionOrder: 40,
						enabled: true,
					},
				],
			}),
		});
		expect(globalBookRes.status).toBe(201);
		const { lorebook: patchBook } = (await globalBookRes.json()) as { lorebook: { id: string } };

		const patchBindRes = await fetch(`${baseUrl}/api/lorebooks/${patchBook.id}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope: "character", boundCharacterId: "sync-char-1" }),
		});
		expect(patchBindRes.status).toBe(200);

		capturedRequests.length = 0;
		const genPatchRes = await fetch(`${baseUrl}/api/chats/${syncChat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Draw the sunblade!" }),
		});
		expect(genPatchRes.status).toBe(200);
		await genPatchRes.text();
		expect(capturedRequests[capturedRequests.length - 1].compiledPrompt.fullCanonical).toContain(
			"PATCH_BOUND_SUNBLADE_LORE",
		);
	});

	it("allocates unique suffixed IDs on duplicate POST /api/lorebooks and preserves selectiveLogic, extensions, and 0/false boundaries on PUT", async () => {
		const firstRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Duplicate Book",
				entries: [
					{
						uid: "orig-1",
						keys: ["alpha"],
						secondaryKeys: [],
						content: "ORIGINAL_CONTENT",
						constant: false,
						selective: false,
						insertionOrder: 10,
						enabled: true,
					},
				],
			}),
		});
		expect(firstRes.status).toBe(201);
		const first = (await firstRes.json()) as { lorebook: { id: string } };

		const secondRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Duplicate Book",
				entries: [
					{
						uid: "dup-1",
						keys: ["beta"],
						secondaryKeys: [],
						content: "SECOND_CONTENT",
						constant: false,
						selective: false,
						insertionOrder: 20,
						enabled: true,
					},
				],
			}),
		});
		expect(secondRes.status).toBe(201);
		const second = (await secondRes.json()) as { lorebook: { id: string } };
		expect(second.lorebook.id).not.toBe(first.lorebook.id);
		expect(second.lorebook.id).toBe(`${first.lorebook.id}-2`);

		// Original lorebook must remain completely intact
		const checkFirst = (await (await fetch(`${baseUrl}/api/lorebooks/${first.lorebook.id}`)).json()) as {
			lorebook: { entries: Array<{ content: string }> };
		};
		expect(checkFirst.lorebook.entries[0]?.content).toBe("ORIGINAL_CONTENT");

		// PUT /api/lorebooks/:id preserves selectiveLogic, extensions, and 0/false boundary values
		const putRes = await fetch(`${baseUrl}/api/lorebooks/${second.lorebook.id}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Duplicate Book",
				entries: [
					{
						uid: "boundary-1",
						keys: ["magic"],
						secondaryKeys: ["cursed"],
						comment: "Boundary Entry",
						content: "BOUNDARY_CONTENT",
						constant: false,
						selective: false,
						selectiveLogic: "NOT_ANY",
						insertionOrder: 0,
						enabled: false,
						position: "at_depth",
						depth: 0,
						role: "system",
						probability: 0,
						extensions: { st_prompt_template: { decorator: "@@depth 0" }, customFlag: true },
					},
				],
			}),
		});
		expect(putRes.status).toBe(200);
		const updated = (await putRes.json()) as {
			lorebook: {
				entries: Array<{
					selectiveLogic?: string;
					extensions?: Record<string, unknown>;
					depth?: number;
					probability?: number;
					insertionOrder: number;
					enabled: boolean;
					constant: boolean;
					selective: boolean;
				}>;
			};
		};
		const entry = updated.lorebook.entries[0];
		expect(entry.selectiveLogic).toBe("NOT_ANY");
		expect(entry.extensions).toEqual({ st_prompt_template: { decorator: "@@depth 0" }, customFlag: true });
		expect(entry.depth).toBe(0);
		expect(entry.probability).toBe(0);
		expect(entry.insertionOrder).toBe(0);
		expect(entry.enabled).toBe(false);
		expect(entry.constant).toBe(false);
		expect(entry.selective).toBe(false);
	});

	it("does not overwrite character.characterBook when mutating an auxiliary character-bound lorebook via TavernHelper RPC", async () => {
		// Create character with primary lorebook and auxiliary lorebook (both with boundCharacterId === char.id)
		const charRes = await fetch(`${baseUrl}/api/characters`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "rpc-aux-char",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Aux Test Char",
				description: "Has primary and aux lorebooks.",
				personality: "",
				scenario: "",
				firstMes: "Hi.",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "",
				extensions: {},
			}),
		});
		expect(charRes.status).toBe(201);

		const primaryRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Primary Char Book",
				scope: "character",
				boundCharacterId: "rpc-aux-char",
				entries: [
					{
						uid: "p-1",
						keys: ["primary"],
						secondaryKeys: [],
						content: "PRIMARY_BOOK_CONTENT",
						constant: false,
						selective: false,
						insertionOrder: 10,
						enabled: true,
					},
				],
			}),
		});
		expect(primaryRes.status).toBe(201);
		const { lorebook: primaryBook } = (await primaryRes.json()) as { lorebook: { id: string; name: string } };

		const auxRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Auxiliary Charx Book",
				scope: "character",
				boundCharacterId: "rpc-aux-char",
				entries: [
					{
						uid: "a-1",
						keys: ["aux"],
						secondaryKeys: [],
						content: "AUX_INITIAL",
						constant: false,
						selective: false,
						insertionOrder: 20,
						enabled: true,
					},
				],
			}),
		});
		expect(auxRes.status).toBe(201);
		const { lorebook: auxBook } = (await auxRes.json()) as { lorebook: { id: string; name: string } };

		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: "rpc-aux-char", title: "Aux RPC Chat" }),
		});
		expect(chatRes.status).toBe(201);
		const auxChat = (await chatRes.json()) as { id: string };

		// Mutate the auxiliary lorebook via TavernHelper RPC createLorebookEntries
		const rpcRes = await fetch(`${baseUrl}/api/chats/${auxChat.id}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				kind: "request",
				id: "rpc-mut-aux",
				method: "createLorebookEntries",
				args: [
					auxBook.name,
					[
						{
							comment: "Added via RPC",
							content: "AUX_MUTATED_VIA_RPC",
							keys: ["auxnew"],
							enabled: true,
						},
					],
				],
			}),
		});
		expect(rpcRes.status).toBe(200);

		// Auxiliary lorebook should be updated on disk, while character.characterBook MUST remain Primary Char Book
		const auxAfter = (await (await fetch(`${baseUrl}/api/lorebooks/${auxBook.id}`)).json()) as {
			lorebook: { entries: Array<{ content: string }> };
		};
		expect(auxAfter.lorebook.entries.some((e) => e.content === "AUX_MUTATED_VIA_RPC")).toBe(true);

		const charAfter = (await (await fetch(`${baseUrl}/api/characters/rpc-aux-char`)).json()) as {
			character: { characterBook?: { id: string; name: string; entries: Array<{ content: string }> } };
		};
		expect(charAfter.character.characterBook?.id).toBe(primaryBook.id);
		expect(charAfter.character.characterBook?.name).toBe("Primary Char Book");
		expect(charAfter.character.characterBook?.entries[0]?.content).toBe("PRIMARY_BOOK_CONTENT");
	});

	it("populates opening message swipes cleanly when firstMes is empty and alternateGreetings is non-empty", async () => {
		const charRes = await fetch(`${baseUrl}/api/characters`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "alt-only-char",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Alt Only",
				description: "Only alternate greetings.",
				personality: "",
				scenario: "",
				firstMes: "   ",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: ["Alt greeting one for {{user}}.", "Alt greeting two for {{user}}."],
				tags: [],
				creator: "",
				characterVersion: "",
				extensions: {},
			}),
		});
		expect(charRes.status).toBe(201);

		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: "alt-only-char", title: "Alt Greeting Chat" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as {
			messages: Array<{ content: string; swipeId: number; swipes: Array<{ content: string }> }>;
		};
		expect(chat.messages).toHaveLength(1);
		expect(chat.messages[0].swipeId).toBe(0);
		expect(chat.messages[0].swipes).toHaveLength(2);
		expect(chat.messages[0].content).toContain("Alt greeting one");
		expect(chat.messages[0].swipes[0].content).toContain("Alt greeting one");
		expect(chat.messages[0].swipes[1].content).toContain("Alt greeting two");
	});

	it("clears legacy extra_worldbooks, charLore, and worldbooks keys on PUT /api/characters/:id, clears boundCharacterId, and stops chat injection", async () => {
		const aux1Res = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "legacy-aux-1",
				name: "Legacy Aux One",
				scope: "character",
				boundCharacterId: "legacy-aux-char",
				entries: [
					{
						uid: "la-1",
						keys: ["relic"],
						secondaryKeys: [],
						content: "LEGACY_AUX_ONE_SECRET",
						constant: true,
						selective: false,
						insertionOrder: 10,
						enabled: true,
					},
				],
			}),
		});
		expect(aux1Res.status).toBe(201);

		const aux2Res = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "legacy-aux-2",
				name: "Legacy Aux Two",
				scope: "character",
				boundCharacterId: "legacy-aux-char",
				entries: [
					{
						uid: "la-2",
						keys: ["relic"],
						secondaryKeys: [],
						content: "LEGACY_AUX_TWO_SECRET",
						constant: true,
						selective: false,
						insertionOrder: 20,
						enabled: true,
					},
				],
			}),
		});
		expect(aux2Res.status).toBe(201);

		const aux3Res = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "legacy-aux-3",
				name: "Legacy Aux Three",
				scope: "character",
				boundCharacterId: "legacy-aux-char",
				entries: [
					{
						uid: "la-3",
						keys: ["relic"],
						secondaryKeys: [],
						content: "LEGACY_AUX_THREE_SECRET",
						constant: true,
						selective: false,
						insertionOrder: 30,
						enabled: true,
					},
				],
			}),
		});
		expect(aux3Res.status).toBe(201);

		const charRes = await fetch(`${baseUrl}/api/characters`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "legacy-aux-char",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Legacy Aux Character",
				description: "Has legacy auxiliary lorebook keys.",
				personality: "",
				scenario: "",
				firstMes: "Hello.",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "",
				extensions: {
					world: "",
					extra_worldbooks: ["Legacy Aux One"],
					charLore: [{ name: "Legacy Aux Two" }],
					worldbooks: ["legacy-aux-3"],
				},
			}),
		});
		expect(charRes.status).toBe(201);

		// Confirm all 3 legacy auxiliary lorebooks inject before clearing
		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: "legacy-aux-char", title: "Legacy Aux Chat" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as { id: string };

		const beforeIdx = capturedRequests.length;
		const beforeSend = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Tell me about the relic." }),
		});
		expect(beforeSend.status).toBe(200);
		await beforeSend.text();
		const beforePrompt = capturedRequests[beforeIdx]?.compiledPrompt.fullCanonical ?? "";
		expect(beforePrompt).toContain("LEGACY_AUX_ONE_SECRET");
		expect(beforePrompt).toContain("LEGACY_AUX_TWO_SECRET");
		expect(beforePrompt).toContain("LEGACY_AUX_THREE_SECRET");

		// Update character via PUT with extraWorldbooks: [] (omitting legacy keys)
		const putRes = await fetch(`${baseUrl}/api/characters/legacy-aux-char`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				extensions: {
					extraWorldbooks: [],
				},
			}),
		});
		expect(putRes.status).toBe(200);
		const putData = (await putRes.json()) as {
			character: { extensions: Record<string, unknown> };
		};
		expect(putData.character.extensions.extraWorldbooks).toEqual([]);
		expect("extra_worldbooks" in putData.character.extensions).toBe(false);
		expect("charLore" in putData.character.extensions).toBe(false);
		expect("worldbooks" in putData.character.extensions).toBe(false);

		// Verify boundCharacterId was cleared on all 3 previously owned auxiliary lorebooks
		for (const bookId of ["legacy-aux-1", "legacy-aux-2", "legacy-aux-3"]) {
			const lbRes = await fetch(`${baseUrl}/api/lorebooks/${bookId}`);
			expect(lbRes.status).toBe(200);
			const lbData = (await lbRes.json()) as { lorebook: { boundCharacterId?: string } };
			expect(lbData.lorebook.boundCharacterId).toBeUndefined();
		}

		// Confirm none of the 3 legacy auxiliary lorebooks inject in chat anymore
		const afterIdx = capturedRequests.length;
		const afterSend = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Tell me about the relic again." }),
		});
		expect(afterSend.status).toBe(200);
		await afterSend.text();
		const afterPrompt = capturedRequests[afterIdx]?.compiledPrompt.fullCanonical ?? "";
		expect(afterPrompt).not.toContain("LEGACY_AUX_ONE_SECRET");
		expect(afterPrompt).not.toContain("LEGACY_AUX_TWO_SECRET");
		expect(afterPrompt).not.toContain("LEGACY_AUX_THREE_SECRET");
	});

	it("auto-adopts legacy pre-PR character with BOTH characterBook and non-empty extensions.world while skipping explicitly unbound extensions.world === ''", async () => {
		// Write two pre-PR character files directly on disk without creating files in lorebooks/
		const legacyWithWorldCard = {
			id: "legacy-both-world-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Legacy Both World",
			description: "Exported from SillyTavern with both character_book and extensions.world.",
			personality: "",
			scenario: "",
			firstMes: "Greetings.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "",
			characterVersion: "",
			extensions: {
				world: "Old Book Name",
			},
			characterBook: {
				id: "old-book-id",
				name: "Old Book Name",
				enabled: true,
				entries: [
					{
						uid: "old-1",
						keys: ["sunstone"],
						secondaryKeys: [],
						comment: "Sunstone",
						content: "LEGACY_BOTH_WORLD_ADOPTED_LORE",
						constant: false,
						selective: false,
						insertionOrder: 50,
						enabled: true,
					},
				],
			},
		};
		await writeFile(
			join(dataDir, "characters", "legacy-both-world-char.json"),
			JSON.stringify(legacyWithWorldCard, null, 2),
			"utf8",
		);

		const unboundCard = {
			id: "legacy-unbound-world-char",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Legacy Unbound World",
			description: "Explicitly unbound with extensions.world === ''.",
			personality: "",
			scenario: "",
			firstMes: "Hello.",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "",
			characterVersion: "",
			extensions: {
				world: "",
			},
			characterBook: {
				id: "should-not-resurrect-book",
				name: "Should Not Resurrect",
				enabled: true,
				entries: [
					{
						uid: "snr-1",
						keys: ["sunstone"],
						secondaryKeys: [],
						content: "UNBOUND_SHOULD_NOT_APPEAR",
						constant: true,
						selective: false,
						insertionOrder: 50,
						enabled: true,
					},
				],
			},
		};
		await writeFile(
			join(dataDir, "characters", "legacy-unbound-world-char.json"),
			JSON.stringify(unboundCard, null, 2),
			"utf8",
		);

		// GET /api/characters/:id should auto-adopt legacy-both-world-char
		const charRes = await fetch(`${baseUrl}/api/characters/legacy-both-world-char`);
		expect(charRes.status).toBe(200);
		const charData = (await charRes.json()) as {
			character: { extensions: { world?: string }; characterBook?: { id: string; name: string } };
		};
		expect(charData.character.extensions.world).toBe("old-book-id");
		expect(charData.character.characterBook?.id).toBe("old-book-id");

		// GET /api/lorebooks should include the adopted book and NOT the explicitly unbound one
		const listRes = await fetch(`${baseUrl}/api/lorebooks`);
		expect(listRes.status).toBe(200);
		const listData = (await listRes.json()) as {
			lorebooks: Array<{ id: string; name: string; scope: string; boundCharacterId?: string }>;
		};
		const adopted = listData.lorebooks.find((b) => b.id === "old-book-id");
		expect(adopted).toBeDefined();
		expect(adopted?.name).toBe("Old Book Name");
		expect(adopted?.scope).toBe("character");
		expect(adopted?.boundCharacterId).toBe("legacy-both-world-char");
		expect(listData.lorebooks.some((b) => b.id === "should-not-resurrect-book")).toBe(false);

		// Verify the explicitly unbound character stays unbound
		const unboundRes = await fetch(`${baseUrl}/api/characters/legacy-unbound-world-char`);
		expect(unboundRes.status).toBe(200);
		const unboundData = (await unboundRes.json()) as {
			character: { extensions: { world?: string } };
		};
		expect(unboundData.character.extensions.world).toBe("");

		// Verify adopted lorebook is injected in chat for legacy-both-world-char
		const chatRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ characterId: "legacy-both-world-char", title: "Legacy Both Chat" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as { id: string };

		const reqIdx = capturedRequests.length;
		const sendRes = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Tell me about the sunstone." }),
		});
		expect(sendRes.status).toBe(200);
		await sendRes.text();
		const promptText = capturedRequests[reqIdx]?.compiledPrompt.fullCanonical ?? "";
		expect(promptText).toContain("LEGACY_BOTH_WORLD_ADOPTED_LORE");
		expect(promptText).not.toContain("UNBOUND_SHOULD_NOT_APPEAR");
	});

	it("cleans up character bindings and characterBook on DELETE /api/lorebooks/:id without resurrection and allows clean primary re-binding", async () => {
		const charRes = await fetch(`${baseUrl}/api/characters`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "delete-lb-char",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Delete Lorebook Char",
				description: "Tests lorebook deletion cleanup.",
				personality: "",
				scenario: "",
				firstMes: "Hi.",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "",
				extensions: {},
			}),
		});
		expect(charRes.status).toBe(201);

		// Create primary and auxiliary character-bound lorebooks
		const primaryRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "del-primary-book",
				name: "Primary To Delete",
				scope: "character",
				boundCharacterId: "delete-lb-char",
				entries: [
					{
						uid: "dp-1",
						keys: ["old"],
						secondaryKeys: [],
						content: "OLD_PRIMARY_CONTENT",
						constant: false,
						selective: false,
						insertionOrder: 10,
						enabled: true,
					},
				],
			}),
		});
		expect(primaryRes.status).toBe(201);

		const auxRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "del-aux-book",
				name: "Aux To Delete",
				scope: "character",
				boundCharacterId: "delete-lb-char",
				entries: [],
			}),
		});
		expect(auxRes.status).toBe(201);

		// Delete both the primary and auxiliary lorebooks
		const delPrimary = await fetch(`${baseUrl}/api/lorebooks/del-primary-book`, { method: "DELETE" });
		expect(delPrimary.status).toBe(200);

		const delAux = await fetch(`${baseUrl}/api/lorebooks/del-aux-book`, { method: "DELETE" });
		expect(delAux.status).toBe(200);

		// Verify character's characterBook is cleared, extensions.world === "", and extraWorldbooks stripped
		const charAfterDel = (await (await fetch(`${baseUrl}/api/characters/delete-lb-char`)).json()) as {
			character: {
				characterBook?: unknown;
				extensions: { world?: string; extraWorldbooks?: string[] };
			};
		};
		expect(charAfterDel.character.characterBook).toBeUndefined();
		expect(charAfterDel.character.extensions.world).toBe("");
		expect(charAfterDel.character.extensions.extraWorldbooks).toEqual([]);

		// Verify deleted lorebooks do NOT resurrect on subsequent listLorebooks() or getCharacter()
		const listAfterDel = (await (await fetch(`${baseUrl}/api/lorebooks`)).json()) as {
			lorebooks: Array<{ id: string }>;
		};
		expect(listAfterDel.lorebooks.some((b) => b.id === "del-primary-book")).toBe(false);
		expect(listAfterDel.lorebooks.some((b) => b.id === "del-aux-book")).toBe(false);

		const charReRead = (await (await fetch(`${baseUrl}/api/characters/delete-lb-char`)).json()) as {
			character: { characterBook?: unknown; extensions: { world?: string } };
		};
		expect(charReRead.character.characterBook).toBeUndefined();
		expect(charReRead.character.extensions.world).toBe("");

		// Create a new character-bound lorebook and verify it cleanly becomes the character's primary lorebook
		const newPrimaryRes = await fetch(`${baseUrl}/api/lorebooks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "new-primary-book",
				name: "Fresh Primary Book",
				scope: "character",
				boundCharacterId: "delete-lb-char",
				entries: [
					{
						uid: "np-1",
						keys: ["fresh"],
						secondaryKeys: [],
						content: "FRESH_PRIMARY_CONTENT",
						constant: false,
						selective: false,
						insertionOrder: 10,
						enabled: true,
					},
				],
			}),
		});
		expect(newPrimaryRes.status).toBe(201);

		const charAfterRebind = (await (await fetch(`${baseUrl}/api/characters/delete-lb-char`)).json()) as {
			character: {
				characterBook?: { id: string; name: string };
				extensions: { world?: string; extraWorldbooks?: string[] };
			};
		};
		expect(charAfterRebind.character.extensions.world).toBe("new-primary-book");
		expect(charAfterRebind.character.characterBook?.id).toBe("new-primary-book");
		expect(charAfterRebind.character.characterBook?.name).toBe("Fresh Primary Book");
		expect(charAfterRebind.character.extensions.extraWorldbooks).toEqual([]);
	});
});
