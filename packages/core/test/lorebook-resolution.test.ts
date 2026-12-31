import { describe, expect, it } from "vitest";
import {
	findLorebookByRef,
	getCharacterWorldbookBindings,
	resolveActiveLorebooksForCharacter,
} from "../src/lorebook-resolution.js";
import type { CharacterCard, Lorebook } from "../src/types.js";

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
	return {
		id: "char-a",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Alice",
		description: "",
		personality: "",
		scenario: "",
		firstMes: "Hello",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "",
		characterVersion: "",
		extensions: {},
		...overrides,
	};
}

function makeBook(overrides: Partial<Lorebook> = {}): Lorebook {
	return {
		id: "book-1",
		name: "Book One",
		enabled: true,
		scope: "global",
		entries: [],
		...overrides,
	};
}

describe("lorebook-resolution", () => {
	it("findLorebookByRef matches by exact ID first, then case-insensitive name", () => {
		const books: Lorebook[] = [
			makeBook({ id: "lb-1", name: "Eldoria Lore" }),
			makeBook({ id: "lb-2", name: "Shadow Realm" }),
		];
		expect(findLorebookByRef("lb-2", books)?.id).toBe("lb-2");
		expect(findLorebookByRef("  eldoria lore  ", books)?.id).toBe("lb-1");
		expect(findLorebookByRef("", books)).toBeUndefined();
		expect(findLorebookByRef("missing", books)).toBeUndefined();
	});

	it("getCharacterWorldbookBindings resolves primary and auxiliary refs across ST/TauriTavern keys", () => {
		const card = makeCard({
			extensions: {
				world: "Primary Book",
				extra_worldbooks: ["Aux One", "Primary Book"],
				charLore: [{ name: "Aux Two" }, "Aux One"],
			},
		});
		const bindings = getCharacterWorldbookBindings(card);
		expect(bindings.primary).toBe("Primary Book");
		expect(bindings.additional).toEqual(["Aux One", "Aux Two"]);
	});

	it("respects explicit unbinding when extensions.world is empty string", () => {
		const bookA = makeBook({ id: "lb-a", name: "Alice Book", scope: "character", boundCharacterId: "char-a" });
		const card = makeCard({
			id: "char-a",
			extensions: { world: "" },
			characterBook: bookA,
		});
		const bindings = getCharacterWorldbookBindings(card);
		expect(bindings.primary).toBeNull();

		const active = resolveActiveLorebooksForCharacter(card, [bookA]);
		expect(active).toHaveLength(0);
	});

	it("resolves [primary, ...auxiliary, ...global], deduplicates by ID, and strictly isolates other characters' bound lorebooks", () => {
		const bookA = makeBook({ id: "lb-a", name: "Alice Private", scope: "character", boundCharacterId: "char-a" });
		const bookB = makeBook({ id: "lb-b", name: "Bob Private", scope: "character", boundCharacterId: "char-b" });
		const auxBook = makeBook({ id: "lb-aux", name: "Shared Aux", scope: "character" });
		const globalBook = makeBook({ id: "lb-global", name: "World Global", scope: "global" });
		const disabledGlobal = makeBook({ id: "lb-off", name: "Disabled", scope: "global", enabled: false });

		const allBooks = [globalBook, bookB, bookA, auxBook, disabledGlobal];

		const alice = makeCard({
			id: "char-a",
			extensions: { world: "Alice Private", extraWorldbooks: ["Shared Aux", "World Global"] },
		});
		const bob = makeCard({
			id: "char-b",
			extensions: { world: "Bob Private" },
		});

		const aliceActive = resolveActiveLorebooksForCharacter(alice, allBooks);
		expect(aliceActive.map((b) => b.id)).toEqual(["lb-a", "lb-aux", "lb-global"]);

		const bobActive = resolveActiveLorebooksForCharacter(bob, allBooks);
		expect(bobActive.map((b) => b.id)).toEqual(["lb-b", "lb-global"]);
		expect(bobActive.some((b) => b.id === "lb-a")).toBe(false);
	});
});
