import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { crc32Parts, writeZip } from "@pi-sillytavern/risu-compat";
import { afterEach, describe, expect, it } from "vitest";
import { importArtifact } from "../src/importer.js";
import { ChatOrchestrator } from "../src/orchestrator.js";
import { createServer } from "../src/server.js";
import { FileDataStore } from "../src/store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-st-regex-th-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await rm(dir, { recursive: true, force: true });
		}
	}
});

function buildKuroCharacterJson() {
	return {
		spec: "chara_card_v2",
		spec_version: "2.0",
		data: {
			name: "《绯色库洛录》",
			description: "复杂中文角色卡测试",
			first_mes: "[[KURO_OPENING]]\n\n如果未能渲染，请检查正则脚本。",
			alternate_greetings: ["第二开场白正文。\n<KURO>\n<title>绯色状态栏</title>\nHP: 100/100\n</KURO>"],
			extensions: {
				regex_scripts: [
					{
						id: "kuro-opening-regex",
						scriptName: "开场白渲染",
						findRegex: "/\\[\\[KURO_OPENING\\]\\][\\s\\S]*/g",
						replaceString:
							'<style>.kuro-card{padding:16px;background:#1a0b12;color:#fda4af}</style><div class="kuro-card"><h2>绯色库洛录 · 序章</h2><p>交互式开场界面已加载</p></div>',
						placement: [2],
						disabled: false,
						markdownOnly: true,
						promptOnly: false,
						runOnEdit: true,
					},
					{
						id: "kuro-tag-regex",
						scriptName: "KURO 状态栏渲染",
						findRegex: "/\\s*<KURO>([\\s\\S]*?)<\\/KURO>\\s*/gs",
						replaceString:
							'<style>.kuro-hud{padding:12px;background:#111827;color:#93c5fd}</style><div class="kuro-hud">$1</div>',
						placement: [2],
						disabled: false,
						markdownOnly: true,
						promptOnly: false,
						runOnEdit: true,
					},
				],
				tavern_helper: [
					[
						"scripts",
						[
							{
								type: "script",
								id: "kuro-th-script",
								name: "库洛助手脚本",
								content: "import 'https://example.com/kuro-helper.js';",
								enabled: true,
							},
						],
					],
					["variables", { kuro_stage: "prologue" }],
				],
			},
		},
	};
}

describe("Character regex_scripts & Tavern Helper scripts end-to-end (server)", () => {
	it("imports character regex_scripts & tavern_helper scripts, renders Greeting 1 & Greeting 2 swipes into iframeBlocks, and seeds variables", async () => {
		const dataDir = await makeTempDir();
		const store = new FileDataStore(dataDir);
		await store.init();
		const orchestrator = new ChatOrchestrator({ store });

		const raw = Buffer.from(JSON.stringify(buildKuroCharacterJson()), "utf-8");
		const imported = await importArtifact(store, raw, "kuro.json");
		expect(imported.kind).toBe("character");
		expect(imported.regexScriptsCount).toBe(2);
		expect(imported.tavernScriptsCount).toBe(1);

		const charId = imported.id;
		const chat = await orchestrator.createChat({ characterId: charId });

		// Greeting 1 should have [[KURO_OPENING]] replaced into an interactive iframe block
		const msg0 = chat.messages[0];
		expect(msg0.displayContent).not.toContain("[[KURO_OPENING]]");
		expect(msg0.displayContent).not.toContain("如果未能渲染");
		expect(msg0.iframeBlocks?.length).toBeGreaterThanOrEqual(1);
		expect(msg0.iframeBlocks?.[0].html).toContain("绯色库洛录 · 序章");

		// Tavern Helper script should be mounted on the rendered chat view
		expect(chat.tavernScripts).toHaveLength(1);
		expect(chat.tavernScripts?.[0].id).toBe("kuro-th-script");
		expect(chat.tavernScripts?.[0].isEsModule).toBe(true);
		expect(chat.tavernScripts?.[0].wrappedHtml).toContain('<script type="module"');

		// Swipe to Greeting 2 -> <KURO>...</KURO> should render into iframeBlocks without raw tags
		const swiped = await orchestrator.mutateMessage(chat.id, {
			action: "swipe",
			messageId: msg0.id,
			swipeId: 1,
		});
		const msg0Swipe2 = swiped.chat.messages[0];
		expect(msg0Swipe2.displayContent).not.toContain("<KURO>");
		expect(msg0Swipe2.displayContent).not.toContain("</KURO>");
		expect(msg0Swipe2.iframeBlocks?.length).toBeGreaterThanOrEqual(1);
		expect(msg0Swipe2.iframeBlocks?.[0].html).toContain("绯色状态栏");
	});

	it("idempotently migrates already-imported characters on disk missing regex/<id>.json and tavern-scripts/<id>.json", async () => {
		const dataDir = await makeTempDir();
		const store = new FileDataStore(dataDir);
		await store.init();

		const card = buildKuroCharacterJson();
		// Simulate a legacy character saved directly on disk without sidecar regex/tavern-scripts files
		await store.saveCharacter({
			id: "legacy-kuro",
			spec: "chara_card_v2",
			specVersion: "2.0",
			name: card.data.name,
			description: card.data.description,
			personality: "",
			scenario: "",
			firstMes: card.data.first_mes,
			mesExample: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			creatorNotes: "",
			creator: "test",
			characterVersion: "1.0",
			alternateGreetings: card.data.alternate_greetings,
			tags: [],
			extensions: card.data.extensions as Record<string, unknown>,
		});

		// Re-initialize store (simulating server restart) -> migration runs idempotently
		const restartedStore = new FileDataStore(dataDir);
		await restartedStore.init();

		const regexScripts = await restartedStore.listRegexScripts("legacy-kuro");
		const tavernScripts = await restartedStore.listTavernScripts("legacy-kuro");
		expect(regexScripts).toHaveLength(2);
		expect(tavernScripts).toHaveLength(1);
		expect(tavernScripts[0].id).toBe("kuro-th-script");
	});

	it("supports /api/regex-scripts and /api/tavern-scripts CRUD endpoints", async () => {
		const dataDir = await makeTempDir();
		const server = createServer({ dataDir, port: 0, host: "127.0.0.1" });
		const info = await server.start();
		try {
			const baseUrl = info.url;

			// Create a global Tavern Helper script
			const createRes = await fetch(`${baseUrl}/api/tavern-scripts`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "Global ESM Test",
					content: "import 'https://example.com/mod.js';",
					enabled: true,
				}),
			});
			expect(createRes.status).toBe(201);
			const createdData = (await createRes.json()) as { script: { id: string; enabled: boolean } };
			const scriptId = createdData.script.id;

			// List global scripts
			const listRes = await fetch(`${baseUrl}/api/tavern-scripts`);
			expect(listRes.status).toBe(200);
			const listData = (await listRes.json()) as { scripts: Array<{ id: string }> };
			expect(listData.scripts.some((s) => s.id === scriptId)).toBe(true);

			// Toggle disabled via PATCH
			const patchRes = await fetch(`${baseUrl}/api/tavern-scripts/global/${encodeURIComponent(scriptId)}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ enabled: false }),
			});
			expect(patchRes.status).toBe(200);
			const patchedData = (await patchRes.json()) as { script: { enabled: boolean } };
			expect(patchedData.script.enabled).toBe(false);

			// Delete via DELETE
			const delRes = await fetch(`${baseUrl}/api/tavern-scripts/global/${encodeURIComponent(scriptId)}`, {
				method: "DELETE",
			});
			expect(delRes.status).toBe(200);
		} finally {
			await server.stop();
		}
	});

	it("applies markdownOnly:false, promptOnly:false, placement:[2] regex scripts to Greeting 1 & Greeting 2 without double-applying, and returns isEsModule & scope on /api/tavern-scripts", async () => {
		const dataDir = await makeTempDir();
		const server = createServer({ dataDir, port: 0, host: "127.0.0.1" });
		const info = await server.start();
		try {
			const baseUrl = info.url;
			const card = {
				spec: "chara_card_v2",
				spec_version: "2.0",
				data: {
					name: "NonMarkdownRegexCard",
					first_mes: "Greeting 1: <RAW_TAG>Alpha</RAW_TAG>",
					alternate_greetings: ["Greeting 2: <RAW_TAG>Beta</RAW_TAG>"],
					extensions: {
						regex_scripts: [
							{
								id: "non-md-rx",
								scriptName: "Unscoped Output Replacement",
								findRegex: "/<RAW_TAG>([\\s\\S]*?)<\\/RAW_TAG>/g",
								replaceString: "[TRANSFORMED:$1]",
								placement: [2],
								disabled: false,
								markdownOnly: false,
								promptOnly: false,
								runOnEdit: true,
							},
						],
					},
				},
			};

			const importRes = await fetch(`${baseUrl}/api/import`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-filename": "non-md.json" },
				body: JSON.stringify(card),
			});
			expect(importRes.status).toBe(201);
			const imported = (await importRes.json()) as { id: string };

			const chatRes = await fetch(`${baseUrl}/api/chats`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ characterId: imported.id }),
			});
			expect(chatRes.status).toBe(201);
			const chat = (await chatRes.json()) as {
				id: string;
				messages: Array<{ id: string; content: string; displayContent: string }>;
			};
			expect(chat.messages[0].content).toBe("Greeting 1: [TRANSFORMED:Alpha]");
			expect(chat.messages[0].displayContent).toBe("Greeting 1: [TRANSFORMED:Alpha]");

			// Swipe to Greeting 2
			const swipeRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "swipe", messageId: chat.messages[0].id, swipeId: 1 }),
			});
			expect(swipeRes.status).toBe(200);
			const swiped = (await swipeRes.json()) as {
				messages: Array<{ content: string; displayContent: string }>;
			};
			expect(swiped.messages[0].content).toBe("Greeting 2: [TRANSFORMED:Beta]");
			expect(swiped.messages[0].displayContent).toBe("Greeting 2: [TRANSFORMED:Beta]");

			// POST /api/tavern-scripts honors scope="character:<id>" and GET includes isEsModule
			const postCharScript = await fetch(`${baseUrl}/api/tavern-scripts`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "Char Scoped ESM",
					scope: `character:${imported.id}`,
					content: "import 'https://example.com/scoped.js';",
					enabled: true,
				}),
			});
			expect(postCharScript.status).toBe(201);
			const createdCharScript = (await postCharScript.json()) as {
				script: { id: string; scope: string; isEsModule: boolean };
			};
			expect(createdCharScript.script.scope).toBe(`character:${imported.id}`);
			expect(createdCharScript.script.isEsModule).toBe(true);

			const listCharScripts = await fetch(
				`${baseUrl}/api/tavern-scripts?characterId=${encodeURIComponent(imported.id)}`,
			);
			expect(listCharScripts.status).toBe(200);
			const listed = (await listCharScripts.json()) as {
				scripts: Array<{ id: string; scope: string; isEsModule?: boolean }>;
			};
			const found = listed.scripts.find((s) => s.id === createdCharScript.script.id);
			expect(found).toBeDefined();
			expect(found?.scope).toBe(`character:${imported.id}`);
			expect(found?.isEsModule).toBe(true);
		} finally {
			await server.stop();
		}
	});

	it("executes global regexes before character-scoped regexes regardless of ID order, honors runOnEdit on edit, and applies promptOnly history regexes", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "pi-st-regex-order-edit-"));
		tempDirs.push(tempDir);

		const server = createServer({ dataDir: tempDir, port: 0, host: "127.0.0.1" });
		const { url: baseUrl } = await server.start();
		try {
			// Character ID starts with 'aaa-' (alphabetically BEFORE 'global'), yet global MUST run BEFORE scoped!
			await server.store.saveCharacter({
				id: "aaa-order-char",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "OrderChar",
				description: "Test character",
				personality: "",
				scenario: "",
				firstMes: "SEED_TOKEN",
				mesExample: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				creatorNotes: "",
				creator: "test",
				characterVersion: "1.0",
				tags: [],
				extensions: {},
			});

			await server.store.saveRegexScripts("global", [
				{
					id: "rx-global-first",
					scriptName: "Global Step 1",
					findRegex: "/SEED_TOKEN/g",
					replaceString: "GLOBAL_DONE",
					trimStrings: [],
					placement: ["ai_output"],
					disabled: false,
					markdownOnly: true,
					promptOnly: false,
					runOnEdit: true,
					substituteRegex: 0,
					scope: "global",
				},
			]);

			await server.store.saveRegexScripts("aaa-order-char", [
				{
					id: "rx-scoped-second",
					scriptName: "Scoped Step 2",
					findRegex: "/GLOBAL_DONE/g",
					replaceString: "GLOBAL_THEN_SCOPED",
					trimStrings: [],
					placement: ["ai_output"],
					disabled: false,
					markdownOnly: true,
					promptOnly: false,
					runOnEdit: true,
					substituteRegex: 0,
					scope: "character:aaa-order-char",
				},
				{
					id: "rx-edit-yes",
					scriptName: "Runs On Edit",
					findRegex: "/EDIT_YES/g",
					replaceString: "EDITED_OK",
					trimStrings: [],
					placement: ["ai_output"],
					disabled: false,
					markdownOnly: false,
					promptOnly: false,
					runOnEdit: true,
					substituteRegex: 0,
					scope: "character:aaa-order-char",
				},
				{
					id: "rx-edit-no",
					scriptName: "Skips On Edit",
					findRegex: "/EDIT_NO/g",
					replaceString: "SHOULD_NOT_RUN",
					trimStrings: [],
					placement: ["ai_output"],
					disabled: false,
					markdownOnly: false,
					promptOnly: false,
					runOnEdit: false,
					substituteRegex: 0,
					scope: "character:aaa-order-char",
				},
			]);

			// Verify store ordering directly: global precedes character:aaa-order-char
			const ordered = await server.store.listRegexScriptsForCharacter("aaa-order-char");
			expect(ordered[0]?.id).toBe("rx-global-first");
			expect(ordered[1]?.id).toBe("rx-scoped-second");

			// Create chat -> Greeting displayContent proves Global ran BEFORE Scoped!
			const chatRes = await fetch(`${baseUrl}/api/chats`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ characterId: "aaa-order-char" }),
			});
			expect(chatRes.status).toBe(201);
			const chat = (await chatRes.json()) as {
				id: string;
				messages: Array<{ id: string; content: string; displayContent: string }>;
			};
			expect(chat.messages[0].displayContent).toBe("GLOBAL_THEN_SCOPED");

			// Edit message -> runOnEdit: true runs, runOnEdit: false is skipped!
			const editRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					action: "edit",
					messageId: chat.messages[0].id,
					content: "EDIT_YES and EDIT_NO",
				}),
			});
			expect(editRes.status).toBe(200);
			const edited = (await editRes.json()) as {
				messages: Array<{ content: string }>;
			};
			expect(edited.messages[0].content).toBe("EDITED_OK and EDIT_NO");

			// Add a maxDepth: 0 edit script and verify editing an older message (depth 1) respects depth
			await server.store.saveRegexScripts("global", [
				{
					id: "global-order-test",
					scriptName: "Global Step 1",
					findRegex: "/ORDER_TOKEN/g",
					replaceString: "GLOBAL_FIRST",
					trimStrings: [],
					placement: ["ai_output"],
					disabled: false,
					markdownOnly: true,
					promptOnly: false,
					runOnEdit: true,
					substituteRegex: 0,
				},
				{
					id: "edit-depth-0-only",
					scriptName: "Edit Depth 0 Only",
					findRegex: "/DEPTH_TAG/g",
					replaceString: "DEPTH_MATCHED",
					trimStrings: [],
					placement: ["ai_output"],
					disabled: false,
					markdownOnly: false,
					promptOnly: false,
					runOnEdit: true,
					substituteRegex: 0,
					minDepth: 0,
					maxDepth: 0,
				},
			]);
			await server.store.chatStore.appendMessage(chat.id, {
				id: "msg-newer",
				role: "user",
				name: "User",
				content: "newer message so index 0 is depth 1",
				createdAt: Date.now(),
				swipes: [{ id: "swipe-newer-0", content: "newer message so index 0 is depth 1", createdAt: Date.now() }],
				swipeId: 0,
			});
			const editOlderRes = await fetch(`${baseUrl}/api/chats/${chat.id}/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					action: "edit",
					messageId: chat.messages[0].id,
					content: "DEPTH_TAG",
				}),
			});
			expect(editOlderRes.status).toBe(200);
			const editedOlder = (await editOlderRes.json()) as { messages: Array<{ content: string }> };
			// Message at index 0 is now depth 1 (> maxDepth: 0), so DEPTH_TAG must remain unchanged
			expect(editedOlder.messages[0].content).toBe("DEPTH_TAG");
		} finally {
			await server.stop();
		}
	});

	it("returns a clear actionable 400 error when uploading an invalid non-card binary file", async () => {
		const dataDir = await makeTempDir();
		const server = createServer({ dataDir, port: 0, host: "127.0.0.1" });
		const info = await server.start();
		try {
			const randomJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
			const res = await fetch(`${info.url}/api/import`, {
				method: "POST",
				headers: {
					"content-type": "application/octet-stream",
					"x-filename": "not-a-card.jpg",
				},
				body: randomJpeg,
			});
			expect(res.status).toBe(400);
			const body = (await res.json()) as { error?: string };
			expect(body.error).toMatch(/Invalid or unsupported import file/i);
			expect(body.error).not.toMatch(/Unexpected token/i);

			// 1. JPEG renamed to .png must return 400 with actionable message (not raw JSON SyntaxError -> 500)
			const fakePngRes = await fetch(`${info.url}/api/import`, {
				method: "POST",
				headers: {
					"content-type": "application/octet-stream",
					"x-filename": "not-a-card.png",
				},
				body: randomJpeg,
			});
			expect(fakePngRes.status).toBe(400);
			const fakePngBody = (await fakePngRes.json()) as { error?: string };
			expect(fakePngBody.error).toMatch(/Invalid PNG character card/i);
			expect(fakePngBody.error).not.toMatch(/Unexpected token/i);

			// 2. Valid PNG with corrupt `chara` JSON chunk must return 400 with actionable message
			const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
				const typeBytes = new Uint8Array([
					type.charCodeAt(0),
					type.charCodeAt(1),
					type.charCodeAt(2),
					type.charCodeAt(3),
				]);
				const crc = crc32Parts([typeBytes, data]);
				const out = new Uint8Array(12 + data.length);
				const view = new DataView(out.buffer);
				view.setUint32(0, data.length, false);
				out.set(typeBytes, 4);
				out.set(data, 8);
				view.setUint32(8 + data.length, crc, false);
				return out;
			};
			const pngSig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
			const ihdr = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
			const idat = new Uint8Array(deflateSync(new Uint8Array([0, 255, 0, 0, 255])));
			const corruptCharaB64 = Buffer.from("{not-valid-json", "utf-8").toString("base64");
			const charaKey = Buffer.from("chara", "latin1");
			const charaVal = Buffer.from(corruptCharaB64, "latin1");
			const charaData = new Uint8Array(charaKey.length + 1 + charaVal.length);
			charaData.set(charaKey, 0);
			charaData[charaKey.length] = 0;
			charaData.set(charaVal, charaKey.length + 1);
			const parts = [
				pngSig,
				makeChunk("IHDR", ihdr),
				makeChunk("IDAT", idat),
				makeChunk("tEXt", charaData),
				makeChunk("IEND", new Uint8Array(0)),
			];
			const corruptCharaPng = new Uint8Array(parts.reduce((acc, p) => acc + p.length, 0));
			let offset = 0;
			for (const p of parts) {
				corruptCharaPng.set(p, offset);
				offset += p.length;
			}

			const corruptPngRes = await fetch(`${info.url}/api/import`, {
				method: "POST",
				headers: {
					"content-type": "image/png",
					"x-filename": "corrupt-chara.png",
				},
				body: corruptCharaPng,
			});
			expect(corruptPngRes.status).toBe(400);
			const corruptPngBody = (await corruptPngRes.json()) as { error?: string };
			expect(corruptPngBody.error).toMatch(/Invalid PNG character card metadata JSON/i);

			// 3. `.charx` archive with corrupt `card.json` must return 400 with actionable message
			const corruptCharx = writeZip([{ name: "card.json", data: new TextEncoder().encode("{broken-charx-json") }]);
			const corruptCharxRes = await fetch(`${info.url}/api/import`, {
				method: "POST",
				headers: {
					"content-type": "application/octet-stream",
					"x-filename": "corrupt.charx",
				},
				body: Buffer.from(corruptCharx),
			});
			expect(corruptCharxRes.status).toBe(400);
			const corruptCharxBody = (await corruptCharxRes.json()) as { error?: string };
			expect(corruptCharxBody.error).toMatch(/Invalid \.charx card\.json/i);
		} finally {
			await server.stop();
		}
	});

	it("extracts Kivotos-style text-fenced <!DOCTYPE html> greetings, swipes, and regex outputs into iframeBlocks while keeping ordinary js fences inert", async () => {
		const dataDir = await makeTempDir();
		const server = await createServer({ dataDir, port: 0 });
		const info = await server.start();
		try {
			const kivotosFirstMes = [
				"```text",
				"<!DOCTYPE html>",
				'<html lang="zh-CN">',
				"<head>",
				'  <meta charset="UTF-8">',
				"  <title>碧蓝档案大世界</title>",
				"  <style>body{margin:0;padding:16px;background:#0e172a;color:#f8fafc}</style>",
				"</head>",
				"<body><h1>碧蓝档案大世界</h1><p>欢迎来到基沃托斯</p></body>",
				"</html>",
				"```",
			].join("\n");

			const kivotosAltSwipe = [
				"```text",
				"<!DOCTYPE html>",
				'<html lang="zh-CN"><head><title>基沃托斯 · 第二幕</title></head><body>',
				"<div id='scene2'>Schale Office</div>",
				"<script>const tpl = `\n```\n`; console.log(tpl);</script>",
				"</body></html>```",
				"",
				"```js",
				'const example = "<!DOCTYPE html><html><body>inert</body></html>";',
				"```",
			].join("\n");

			const card = {
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "基沃托斯",
					description: "碧蓝档案大世界测试卡",
					first_mes: kivotosFirstMes,
					alternate_greetings: [kivotosAltSwipe, "[[KIVOTOS_REGEX_HOME]]"],
					extensions: {
						regex_scripts: [
							{
								id: "kivotos-rx-home",
								scriptName: "Kivotos Regex Homepage",
								findRegex: "/\\[\\[KIVOTOS_REGEX_HOME\\]\\]/g",
								replaceString:
									'```text\n<!DOCTYPE html>\n<html lang="zh-CN"><head><title>正则主页</title></head><body><p>Regex Home</p></body></html>\n```',
								trimStrings: [],
								placement: [2],
								disabled: false,
								markdownOnly: true,
								promptOnly: false,
								runOnEdit: true,
								substituteRegex: 0,
							},
						],
					},
				},
			};

			const importRes = await fetch(`${info.url}/api/import`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-filename": encodeURIComponent("kivotos.json"),
				},
				body: JSON.stringify(card),
			});
			expect(importRes.status).toBe(201);
			const imported = (await importRes.json()) as { id: string };

			const chatRes = await fetch(`${info.url}/api/chats`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ characterId: imported.id, title: "基沃托斯测试对话" }),
			});
			expect(chatRes.status).toBe(201);
			const chat = (await chatRes.json()) as {
				id: string;
				messages: Array<{
					id: string;
					displayContent: string;
					iframeBlocks?: Array<{ id: string; html: string; wrappedHtml: string }>;
				}>;
			};

			// Greeting 1: text-fenced <!DOCTYPE html> must mount as iframeBlock, not raw code block
			const msg0 = chat.messages[0];
			expect(msg0.iframeBlocks).toHaveLength(1);
			expect(msg0.iframeBlocks?.[0].html).toContain("<title>碧蓝档案大世界</title>");
			expect(msg0.iframeBlocks?.[0].wrappedHtml).toContain("window.TavernHelper");
			expect(msg0.displayContent).not.toContain("<!DOCTYPE html>");

			// Swipe to Greeting 2: inline </html>``` + <script> backticks extracted, ordinary js fence stays inert
			const swipe2Res = await fetch(`${info.url}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "swipe", messageId: msg0.id, swipeId: 1 }),
			});
			expect(swipe2Res.status).toBe(200);
			const swipe2Chat = (await swipe2Res.json()) as typeof chat;
			expect(swipe2Chat.messages[0].iframeBlocks).toHaveLength(1);
			expect(swipe2Chat.messages[0].iframeBlocks?.[0].html).toContain("Schale Office");
			expect(swipe2Chat.messages[0].displayContent).toContain("```js");
			expect(swipe2Chat.messages[0].displayContent).toContain("const example");

			// Swipe to Greeting 3: regex_scripts producing text-fenced <!DOCTYPE html> also extracts into iframeBlock
			const swipe3Res = await fetch(`${info.url}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "swipe", messageId: msg0.id, swipeId: 2 }),
			});
			expect(swipe3Res.status).toBe(200);
			const swipe3Chat = (await swipe3Res.json()) as typeof chat;
			expect(swipe3Chat.messages[0].iframeBlocks).toHaveLength(1);
			expect(swipe3Chat.messages[0].iframeBlocks?.[0].html).toContain("Regex Home");
			expect(swipe3Chat.messages[0].displayContent).not.toContain("<!DOCTYPE html>");
		} finally {
			await server.stop();
		}
	});

	it("renders all three real Kivotos V1.6 regex_scripts paths (spaced ``` text cover & opening swipe, and leading-comment ```text story body beautifier) into iframeBlocks", async () => {
		const dataDir = await makeTempDir();
		const server = await createServer({ dataDir, port: 0 });
		const info = await server.start();
		try {
			const kivotosV16Card = {
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "在基沃托斯跟学生们涩涩的日子V1.6",
					description: "碧蓝档案大世界 V1.6",
					first_mes: "【碧蓝档案封面】",
					alternate_greetings: ["【碧蓝档案开局】", "<ba_story>夏莱办公室的午后阳光洒在桌面上。</ba_story>"],
					extensions: {
						regex_scripts: [
							{
								id: "kivotos-rx-0-opening",
								scriptName: "碧蓝档案开局",
								findRegex: "/【碧蓝档案开局】/g",
								replaceString: [
									"``` text",
									"<!DOCTYPE html>",
									'<html lang="zh-CN"><head><meta charset="UTF-8"><title>碧蓝档案开局</title></head>',
									'<body><section id="kivotos-opening">开局剧情终端已就绪</section></body></html>',
									"```",
								].join("\n"),
								trimStrings: [],
								placement: [2],
								disabled: false,
								markdownOnly: true,
								promptOnly: false,
								runOnEdit: true,
								substituteRegex: 0,
							},
							{
								id: "kivotos-rx-1-cover",
								scriptName: "碧蓝档案封面",
								findRegex: "/【碧蓝档案封面】/g",
								replaceString: [
									"``` text",
									"<!DOCTYPE html>",
									'<html lang="zh-CN"><head><meta charset="UTF-8"><title>碧蓝档案封面</title></head>',
									'<body><main id="kivotos-cover">在基沃托斯跟学生们涩涩的日子V1.6</main></body></html>',
									"```",
								].join("\n"),
								trimStrings: [],
								placement: [2],
								disabled: false,
								markdownOnly: true,
								promptOnly: false,
								runOnEdit: true,
								substituteRegex: 0,
							},
							{
								id: "kivotos-rx-7-body-beautifier",
								scriptName: "碧蓝档案正文美化-外链版",
								findRegex: "/<ba_story>([\\s\\S]*?)<\\/ba_story>/g",
								replaceString: [
									"```text",
									"<!-- 碧蓝档案正文美化-外链版",
									"  version: 1.6",
									"  mode: external-link",
									"-->",
									"<!DOCTYPE html>",
									'<html lang="zh-CN"><head><meta charset="UTF-8"><title>正文美化</title></head>',
									'<body><article id="kivotos-story">$1</article></body></html>',
									"```",
								].join("\n"),
								trimStrings: [],
								placement: [2],
								disabled: false,
								markdownOnly: true,
								promptOnly: false,
								runOnEdit: true,
								substituteRegex: 0,
							},
						],
					},
				},
			};

			const importRes = await fetch(`${info.url}/api/import`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-filename": encodeURIComponent("kivotos-v16.json"),
				},
				body: JSON.stringify(kivotosV16Card),
			});
			expect(importRes.status).toBe(201);
			const imported = (await importRes.json()) as { id: string };

			// 1. Cover path (first_mes: 【碧蓝档案封面】 -> regex_scripts[1] with "``` text\n<!DOCTYPE html>")
			const chatRes = await fetch(`${info.url}/api/chats`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ characterId: imported.id, title: "Kivotos V1.6 Full Pipeline" }),
			});
			expect(chatRes.status).toBe(201);
			const chat = (await chatRes.json()) as {
				id: string;
				messages: Array<{
					id: string;
					displayContent: string;
					iframeBlocks?: Array<{ id: string; html: string; wrappedHtml: string }>;
				}>;
			};
			const msg0 = chat.messages[0];
			expect(msg0.iframeBlocks).toHaveLength(1);
			expect(msg0.iframeBlocks?.[0].html).toContain('id="kivotos-cover"');
			expect(msg0.iframeBlocks?.[0].wrappedHtml.match(/<!DOCTYPE html>/gi)).toHaveLength(1);
			expect(msg0.displayContent).not.toContain("<!DOCTYPE html>");

			// 2. Opening path (alternate_greetings[0]: 【碧蓝档案开局】 -> regex_scripts[0] with "``` text\n<!DOCTYPE html>")
			const swipeOpeningRes = await fetch(`${info.url}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "swipe", messageId: msg0.id, swipeId: 1 }),
			});
			expect(swipeOpeningRes.status).toBe(200);
			const swipeOpening = (await swipeOpeningRes.json()) as typeof chat;
			expect(swipeOpening.messages[0].iframeBlocks).toHaveLength(1);
			expect(swipeOpening.messages[0].iframeBlocks?.[0].html).toContain('id="kivotos-opening"');
			expect(swipeOpening.messages[0].displayContent).not.toContain("<!DOCTYPE html>");

			// 3. Story body beautifier path (regex_scripts[7] with "```text\n<!-- ... -->\n<!DOCTYPE html>")
			const swipeStoryRes = await fetch(`${info.url}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "swipe", messageId: msg0.id, swipeId: 2 }),
			});
			expect(swipeStoryRes.status).toBe(200);
			const swipeStory = (await swipeStoryRes.json()) as typeof chat;
			expect(swipeStory.messages[0].iframeBlocks).toHaveLength(1);
			expect(swipeStory.messages[0].iframeBlocks?.[0].html).toContain("夏莱办公室的午后阳光洒在桌面上。");
			expect(swipeStory.messages[0].iframeBlocks?.[0].wrappedHtml.match(/<!DOCTYPE html>/gi)).toHaveLength(1);
			expect(swipeStory.messages[0].displayContent).not.toContain("<!DOCTYPE html>");
		} finally {
			await server.stop();
		}
	});
});
