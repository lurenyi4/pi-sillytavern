import { mkdtemp, rm } from "node:fs/promises";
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
			responses: [recordAndReply, recordAndReply, recordAndReply, recordAndReply],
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
});
