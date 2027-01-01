import { deflateSync } from "node:zlib";
import {
	crc32Parts,
	encodeRisum,
	hasZipEocd,
	isPngBuffer,
	parseCharacterCard,
	readZip,
	writeCharacterCardPng,
	writeZip,
} from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function makeChunk(type: string, data: Uint8Array): Uint8Array {
	const typeBytes = new Uint8Array([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)]);
	const crc = crc32Parts([typeBytes, data]);
	const out = new Uint8Array(12 + data.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length, false);
	out.set(typeBytes, 4);
	out.set(data, 8);
	view.setUint32(8 + data.length, crc, false);
	return out;
}

function makeTextChunk(keyword: string, text: string): Uint8Array {
	const k = Buffer.from(keyword, "latin1");
	const t = Buffer.from(text, "latin1");
	const data = new Uint8Array(k.length + 1 + t.length);
	data.set(k, 0);
	data[k.length] = 0;
	data.set(t, k.length + 1);
	return makeChunk("tEXt", data);
}

function makeCompressedITXtChunk(keyword: string, text: string): Uint8Array {
	const k = Buffer.from(keyword, "latin1");
	const compressed = new Uint8Array(deflateSync(Buffer.from(text, "utf-8")));
	// keyword \0 compressionFlag(1) compressionMethod(0) lang \0 translated \0 compressedText
	const data = new Uint8Array(k.length + 5 + compressed.length);
	data.set(k, 0);
	data[k.length] = 0;
	data[k.length + 1] = 1; // compressed
	data[k.length + 2] = 0; // zlib
	data[k.length + 3] = 0; // empty language tag
	data[k.length + 4] = 0; // empty translated keyword
	data.set(compressed, k.length + 5);
	return makeChunk("iTXt", data);
}

/** Creates a minimal valid 1x1 RGBA PNG with optional extra chunks before IEND. */
function createSyntheticPng(extraChunks: Uint8Array[] = []): Uint8Array {
	// 1x1 RGBA IHDR (13 bytes)
	const ihdr = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
	const idat = new Uint8Array(deflateSync(new Uint8Array([0, 255, 0, 0, 255])));
	const parts = [
		PNG_SIG,
		makeChunk("IHDR", ihdr),
		makeChunk("IDAT", idat),
		...extraChunks,
		makeChunk("IEND", new Uint8Array(0)),
	];
	const total = parts.reduce((acc, p) => acc + p.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

describe("Character Card parser & PNG writer", () => {
	it("parses PNG V2 (chara) and prefers V3 (ccv3) over V2 when both exist", () => {
		const v2Payload = Buffer.from(
			JSON.stringify({
				spec: "chara_card_v2",
				spec_version: "2.0",
				data: {
					name: "Aria V2",
					description: "V2 desc",
					personality: "Kind",
					scenario: "Tavern",
					first_mes: "Hello from V2",
					mes_example: "",
					creator_notes: "",
					system_prompt: "",
					post_history_instructions: "",
					alternate_greetings: ["Alt 1"],
					tags: ["fantasy"],
					creator: "alice",
					character_version: "2.0",
					extensions: {},
				},
			}),
			"utf-8",
		).toString("base64");

		const v3Payload = Buffer.from(
			JSON.stringify({
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "Aria V3",
					nickname: "Ari",
					description: "V3 desc",
					personality: "Brave",
					scenario: "Citadel",
					first_mes: "Hello from V3",
					mes_example: "<START>\n{{user}}: Hi\n{{char}}: Hey!",
					creator_notes: "Made for V3",
					system_prompt: "Stay in character.",
					post_history_instructions: "End with action.",
					alternate_greetings: ["Alt V3"],
					group_only_greetings: ["Group hi"],
					tags: ["fantasy", "v3"],
					creator: "alice",
					character_version: "3.0",
					extensions: {
						risuai: {
							backgroundHTML: "<style>.bg{}</style>",
							customScripts: [
								{
									comment: "Hide OOC",
									in: "\\(OOC:.*?\\)",
									out: "",
									type: "editdisplay",
									flag: "gi",
									ableFlag: true,
								},
							],
						},
					},
				},
			}),
			"utf-8",
		).toString("base64");

		const pngV2Only = createSyntheticPng([makeTextChunk("chara", v2Payload)]);
		const parsedV2 = parseCharacterCard(pngV2Only);
		expect(parsedV2.format).toBe("png-v2");
		expect(parsedV2.card.name).toBe("Aria V2");
		expect(parsedV2.avatar).toEqual(pngV2Only);

		const pngBoth = createSyntheticPng([makeTextChunk("chara", v2Payload), makeCompressedITXtChunk("ccv3", v3Payload)]);
		const parsedV3 = parseCharacterCard(pngBoth);
		expect(parsedV3.format).toBe("png-v3");
		expect(parsedV3.card.spec).toBe("chara_card_v3");
		expect(parsedV3.card.name).toBe("Aria V3");
		expect(parsedV3.card.nickname).toBe("Ari");
		expect(parsedV3.card.groupOnlyGreetings).toEqual(["Group hi"]);
		expect(parsedV3.regexScripts).toHaveLength(1);
		expect(parsedV3.regexScripts[0].markdownOnly).toBe(true);
		expect((parsedV3.card.extensions.risuai as Record<string, unknown>).backgroundHTML).toBe("<style>.bg{}</style>");
	});

	it("writes valid CRC32-checked PNG tEXt chunks and round-trips", () => {
		const basePng = createSyntheticPng();
		expect(isPngBuffer(basePng)).toBe(true);

		const cardJson = JSON.stringify({
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Luna",
				description: "Moon mage",
				personality: "Calm",
				scenario: "Observatory",
				first_mes: "The stars align.",
				mes_example: "",
				creator_notes: "Notes",
				system_prompt: "Sys",
				post_history_instructions: "PHI",
				alternate_greetings: ["Second greeting"],
				tags: ["mage"],
				creator: "dev",
				character_version: "1.0",
				extensions: { custom: true },
			},
		});

		const initial = parseCharacterCard(cardJson);
		const exportedPng = writeCharacterCardPng(basePng, initial.card, { spec: "both" });
		const reparsed = parseCharacterCard(exportedPng);

		expect(reparsed.format).toBe("png-v3");
		expect(reparsed.card.name).toBe("Luna");
		expect(reparsed.card.description).toBe("Moon mage");
		expect(reparsed.card.alternateGreetings).toEqual(["Second greeting"]);
		expect(reparsed.card.extensions).toEqual({ custom: true });

		// Verify CRC32 of every chunk in exported PNG
		const view = new DataView(exportedPng.buffer, exportedPng.byteOffset, exportedPng.byteLength);
		let offset = 8;
		while (offset + 12 <= exportedPng.length) {
			const len = view.getUint32(offset, false);
			const typeBytes = exportedPng.subarray(offset + 4, offset + 8);
			const dataBytes = exportedPng.subarray(offset + 8, offset + 8 + len);
			const storedCrc = view.getUint32(offset + 8 + len, false);
			expect(storedCrc).toBe(crc32Parts([typeBytes, dataBytes]));
			offset += 12 + len;
		}
	});

	it("parses .charx ZIP bundles with card.json, embedded module.risum, and assets", () => {
		const cardJson = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Kael",
				description: "Knight of Ash",
				personality: "Stoic",
				scenario: "Ruins",
				first_mes: "Hold your ground.",
				mes_example: "",
				creator_notes: "",
				system_prompt: "",
				post_history_instructions: "",
				alternate_greetings: [],
				tags: ["knight"],
				creator: "studio",
				character_version: "1.2",
				assets: [{ type: "icon", uri: "embeded://assets/icon/image/main.png", name: "main", ext: "png" }],
				character_book: {
					name: "Kingdom Lore",
					entries: [
						{
							id: 1,
							keys: ["ash"],
							content: "The Ashlands burned a century ago.",
							enabled: true,
							constant: false,
							insertion_order: 10,
						},
					],
				},
				extensions: {},
			},
		};

		const risumBytes = encodeRisum(
			{
				id: "mod-combat",
				name: "Combat HUD",
				description: "Adds combat formatting",
				lorebook: [
					{
						key: "sword",
						content: "Steel blades dull against obsidian.",
						alwaysActive: false,
						insertorder: 20,
					},
				],
				regex: [
					{
						comment: "Bold HP",
						in: "HP:(\\d+)",
						out: "**HP: $1**",
						type: "editdisplay",
						flag: "g",
						ableFlag: true,
					},
				],
				assets: [["hud_icon", "", "png"]],
			},
			[new Uint8Array([1, 2, 3, 4])],
		);

		const iconPng = createSyntheticPng();
		const charxBytes = writeZip([
			{ name: "card.json", data: new TextEncoder().encode(JSON.stringify(cardJson)) },
			{ name: "module.risum", data: risumBytes },
			{ name: "assets/icon/image/main.png", data: iconPng },
			{ name: "assets/other/bg.txt", data: new TextEncoder().encode("background data") },
		]);

		const bundle = parseCharacterCard(charxBytes, "kael.charx");
		expect(bundle.format).toBe("charx");
		expect(bundle.card.name).toBe("Kael");
		expect(bundle.lorebooks).toHaveLength(2);
		expect(bundle.modules).toHaveLength(1);
		expect(bundle.modules[0].name).toBe("Combat HUD");
		expect(bundle.regexScripts).toHaveLength(1);
		expect(bundle.regexScripts[0].scriptName).toBe("Bold HP");
		expect(bundle.avatar).toEqual(iconPng);
		expect(bundle.assets.get("assets/other/bg.txt")).toEqual(new TextEncoder().encode("background data"));
		expect(bundle.assets.get("module/hud_icon")).toEqual(new Uint8Array([1, 2, 3, 4]));
	});

	it("parses legacy V1 JSON character cards", () => {
		const v1 = JSON.stringify({
			name: "Classic Bot",
			description: "Simple V1 card",
			personality: "Friendly",
			scenario: "Chatroom",
			first_mes: "Hi!",
			mes_example: "",
		});
		const bundle = parseCharacterCard(v1);
		expect(bundle.format).toBe("json-v1");
		expect(bundle.card.name).toBe("Classic Bot");
		expect(bundle.card.spec).toBe("chara_card_v2");
	});

	it("parses JPEG polyglot .charx archives and preserves leading JPEG bytes as avatar when no icon asset exists", () => {
		const fakeJpegHeader = new Uint8Array([
			0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
			0x00, 0xff, 0xd9,
		]);
		const cardJson = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "Polyglot Knight",
				description: "Stored inside a JPEG+ZIP polyglot.",
				personality: "Resilient",
				scenario: "Borderlands",
				first_mes: "Greetings!",
				extensions: {},
			},
		};
		const zipBytes = writeZip([
			{ name: "card.json", data: new TextEncoder().encode(JSON.stringify(cardJson)) },
			{ name: "assets/banner.txt", data: new TextEncoder().encode("banner-payload") },
		]);

		const polyglot = new Uint8Array(fakeJpegHeader.length + zipBytes.length);
		polyglot.set(fakeJpegHeader, 0);
		polyglot.set(zipBytes, fakeJpegHeader.length);

		expect(hasZipEocd(polyglot)).toBe(true);
		// Parse without passing a .charx filename to prove magic + EOCD auto-detection works
		const bundle = parseCharacterCard(polyglot);
		expect(bundle.format).toBe("charx");
		expect(bundle.card.name).toBe("Polyglot Knight");
		expect(bundle.assets.get("assets/banner.txt")).toEqual(new TextEncoder().encode("banner-payload"));
		expect(bundle.avatar).toEqual(fakeJpegHeader);
	});

	it("extracts RisuAI PNG chara-ext-asset_: and chara-ext-asset_ chunks into bundle.assets", () => {
		const v3Payload = Buffer.from(
			JSON.stringify({
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "Asset Mage",
					description: "Carries embedded PNG extension assets.",
					personality: "Resourceful",
					scenario: "Atelier",
					first_mes: "Behold!",
					extensions: {},
				},
			}),
			"utf-8",
		).toString("base64");

		const spriteBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
		const voiceBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 9, 8, 7]);
		const pngWithAssets = createSyntheticPng([
			makeTextChunk("ccv3", v3Payload),
			makeTextChunk("chara-ext-asset_:0", Buffer.from(spriteBytes).toString("base64")),
			makeCompressedITXtChunk("chara-ext-asset_voice_intro", Buffer.from(voiceBytes).toString("base64")),
		]);

		const bundle = parseCharacterCard(pngWithAssets);
		expect(bundle.format).toBe("png-v3");
		expect(bundle.card.name).toBe("Asset Mage");
		expect(bundle.assets.get("__asset:0")).toEqual(spriteBytes);
		expect(bundle.assets.get("__asset:voice_intro")).toEqual(voiceBytes);
	});

	it("normalizes V2 extensions.risuai.emotions & additionalAssets into card.assets and preserves defaultVariables/backgroundHTML", () => {
		const v2Card = JSON.stringify({
			spec: "chara_card_v2",
			spec_version: "2.0",
			data: {
				name: "Risu V2 Hero",
				description: "Hero with V2 risuai assets",
				extensions: {
					risuai: {
						emotions: [
							["happy", "0"],
							["sad", "__asset:1"],
						],
						additionalAssets: [
							["bgm_town", "2", "mp3"],
							["portrait", "https://example.com/p.webp"],
						],
						defaultVariables: "hp=100\nmp=50",
						backgroundHTML: "<div class='bg'></div>",
					},
				},
			},
		});

		const bundle = parseCharacterCard(v2Card);
		expect(bundle.format).toBe("json-v2");
		expect(bundle.card.assets).toEqual([
			{ type: "emotion", name: "happy", uri: "__asset:0", ext: "png" },
			{ type: "emotion", name: "sad", uri: "__asset:1", ext: "png" },
			{ type: "x_risu_asset", name: "bgm_town", uri: "__asset:2", ext: "mp3" },
			{ type: "x_risu_asset", name: "portrait", uri: "https://example.com/p.webp", ext: "webp" },
		]);
		const risuai = bundle.card.extensions.risuai as Record<string, unknown>;
		expect(risuai.defaultVariables).toBe("hp=100\nmp=50");
		expect(risuai.backgroundHTML).toBe("<div class='bg'></div>");
	});

	it("rejects synthetic ZIP decompression bombs and excessive entry counts without OOM", () => {
		// 1. Single entry exceeding 32 MiB default cap (40 MiB of zeros compresses to ~40 KiB)
		const bombPayload = new Uint8Array(40 * 1024 * 1024);
		const bombZip = writeZip([{ name: "card.json", data: bombPayload, compress: true }]);
		expect(() => readZip(bombZip)).toThrow(/Invalid ZIP archive.*exceeds maximum allowed/i);
		expect(() => parseCharacterCard(bombZip, "bomb.charx")).toThrow(/Invalid ZIP archive.*exceeds maximum allowed/i);

		// 2. Cumulative total decompressed size cap via custom option
		const mediumZip = writeZip([
			{ name: "a.bin", data: new Uint8Array(1024), compress: true },
			{ name: "b.bin", data: new Uint8Array(1024), compress: true },
		]);
		expect(() => readZip(mediumZip, { maxEntryBytes: 2048, maxTotalBytes: 1500 })).toThrow(
			/Invalid ZIP archive.*exceeds maximum allowed/i,
		);

		// 3. Excessive ZIP entry count (> 2000 default cap)
		const manyEntries = Array.from({ length: 2005 }, (_, i) => ({
			name: `e${i}.txt`,
			data: new Uint8Array(0),
			compress: false,
		}));
		const manyZip = writeZip(manyEntries);
		expect(() => readZip(manyZip)).toThrow(/Invalid ZIP archive: entry count 2005 exceeds maximum allowed/i);
	});

	it("rejects PNG iTXt and zTXt decompression bombs cleanly without OOM", () => {
		// 20 MiB of zeros compresses to ~20 KiB, exceeding 16 MiB per-chunk cap
		const compressedBomb = new Uint8Array(deflateSync(new Uint8Array(20 * 1024 * 1024)));

		// iTXt bomb
		const kw = Buffer.from("chara", "latin1");
		const itxtData = new Uint8Array(kw.length + 5 + compressedBomb.length);
		itxtData.set(kw, 0);
		itxtData[kw.length] = 0;
		itxtData[kw.length + 1] = 1; // compressed
		itxtData[kw.length + 2] = 0; // zlib
		itxtData[kw.length + 3] = 0; // empty language tag
		itxtData[kw.length + 4] = 0; // empty translated keyword
		itxtData.set(compressedBomb, kw.length + 5);
		const itxtBombPng = createSyntheticPng([makeChunk("iTXt", itxtData)]);
		expect(() => parseCharacterCard(itxtBombPng, "itxt-bomb.png")).toThrow(
			/Invalid PNG iTXt chunk.*exceeds maximum allowed/i,
		);

		// zTXt bomb
		const ztxtData = new Uint8Array(kw.length + 2 + compressedBomb.length);
		ztxtData.set(kw, 0);
		ztxtData[kw.length] = 0;
		ztxtData[kw.length + 1] = 0; // zlib compression method
		ztxtData.set(compressedBomb, kw.length + 2);
		const ztxtBombPng = createSyntheticPng([makeChunk("zTXt", ztxtData)]);
		expect(() => parseCharacterCard(ztxtBombPng, "ztxt-bomb.png")).toThrow(
			/Invalid PNG zTXt chunk.*exceeds maximum allowed/i,
		);
	});

	it("parses PNG cards with URL-safe base64 (unpadded) and JSON cards with UTF-8 BOM", () => {
		const cardPayload = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "UrlSafe Card 碧蓝",
				description: "Uses URL-safe base64",
				first_mes: "Hello??>>??",
				extensions: {},
			},
		};
		// Convert standard base64 to URL-safe unpadded base64
		const b64Url = Buffer.from(JSON.stringify(cardPayload), "utf-8")
			.toString("base64")
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
		const kw = Buffer.from("ccv3", "latin1");
		const txt = Buffer.from(b64Url, "latin1");
		const chunkData = new Uint8Array(kw.length + 1 + txt.length);
		chunkData.set(kw, 0);
		chunkData[kw.length] = 0;
		chunkData.set(txt, kw.length + 1);
		const png = createSyntheticPng([makeChunk("tEXt", chunkData)]);

		const parsedPng = parseCharacterCard(png, "urlsafe.png");
		expect(parsedPng.format).toBe("png-v3");
		expect(parsedPng.card.name).toBe("UrlSafe Card 碧蓝");

		const bomJson = `\uFEFF${JSON.stringify(cardPayload)}`;
		const parsedBomStr = parseCharacterCard(bomJson, "bom.json");
		expect(parsedBomStr.card.name).toBe("UrlSafe Card 碧蓝");
		const parsedBomBytes = parseCharacterCard(new TextEncoder().encode(bomJson), "bom.json");
		expect(parsedBomBytes.card.name).toBe("UrlSafe Card 碧蓝");
	});
});
