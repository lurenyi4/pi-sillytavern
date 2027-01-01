import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FauxProvider, GeminiProvider } from "@pi-sillytavern/ai-bridge";
import type { CharacterCard, Lorebook } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";
import { ChatOrchestrator } from "../src/orchestrator.ts";
import { FileDataStore, type StoredModule } from "../src/store.ts";
import { createSsrfSafeFetch, isPrivateOrReservedIpv6, validateProviderBaseUrl } from "../src/url-validator.ts";

function rawHttpRequest(
	port: number,
	opts: { method: string; path: string; hostHeader: string; body?: string; contentType?: string },
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				port,
				method: opts.method,
				path: opts.path,
				headers: {
					host: opts.hostHeader,
					...(opts.contentType ? { "content-type": opts.contentType } : {}),
					...(opts.body ? { "content-length": String(Buffer.byteLength(opts.body)) } : {}),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
				});
			},
		);
		req.on("error", reject);
		if (opts.body) req.write(opts.body);
		req.end();
	});
}

describe("Audit P0/P1/P2 server, SSRF, orchestrator, and store fixes", () => {
	let tmpDir: string;
	let server: PiSillyTavernServer;
	let baseUrl: string;
	let port: number;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pi-st-audit-fixes-"));
		server = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: tmpDir,
			fauxProvider: new FauxProvider({
				responses: [{ content: "Audit reply" }],
			}),
		});
		const info = await server.start();
		baseUrl = info.url;
		port = info.port;
	});

	afterEach(async () => {
		await server.stop();
		await rm(tmpDir, { recursive: true, force: true });
		delete process.env.PI_ST_ALLOWED_HOSTS;
	});

	it("blocks special-use IPv6 transition/reserved ranges in isPrivateOrReservedIpv6 and validateProviderBaseUrl", async () => {
		for (const ip of [
			"::127.0.0.1",
			"::7f00:1",
			"64:ff9b:1::1",
			"100::1",
			"2001::1",
			"2002:7f00:1::1",
			"2001:db8::1",
			"::ffff:127.0.0.1",
		]) {
			expect(isPrivateOrReservedIpv6(ip), `expected ${ip} to be blocked`).toBe(true);
		}
		expect(isPrivateOrReservedIpv6("2606:4700:4700::1111")).toBe(false);

		await expect(validateProviderBaseUrl("http://[::127.0.0.1]/v1")).rejects.toThrow(/blocked|private|loopback/i);
		await expect(validateProviderBaseUrl("http://[64:ff9b:1::1]/v1")).rejects.toThrow(/blocked|private/i);
		await expect(validateProviderBaseUrl("http://[2002:7f00:1::]/v1")).rejects.toThrow(/blocked|private/i);
	});

	it("pins pre-validated IP and rejects 3xx redirects in createSsrfSafeFetch", async () => {
		const targetServer = createHttpServer((req, res) => {
			if (req.url === "/redirect") {
				res.writeHead(302, { location: "http://127.0.0.1/secret" });
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ hostHeader: req.headers.host, ok: true }));
		});
		await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
		const addr = targetServer.address();
		const targetPort = typeof addr === "object" && addr ? addr.port : 0;

		try {
			const safeFetch = createSsrfSafeFetch({
				allowPrivateUrls: true,
				dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
			});

			// Normal request succeeds with pinned IP and preserves Host header
			const okRes = await safeFetch(`http://pinned.example:${targetPort}/ok`);
			expect(okRes.status).toBe(200);
			const okJson = (await okRes.json()) as { hostHeader: string; ok: boolean };
			expect(okJson.ok).toBe(true);
			expect(okJson.hostHeader).toBe(`pinned.example:${targetPort}`);

			// 302 redirect is rejected
			await expect(safeFetch(`http://pinned.example:${targetPort}/redirect`)).rejects.toThrow(/redirect/i);
		} finally {
			await new Promise<void>((resolve) => targetServer.close(() => resolve()));
		}
	});

	it("enforces strict Host header allowlist on mutating /api/* routes (DNS rebinding guard)", async () => {
		// Disallowed Host on mutating POST -> 403
		const evilRes = await rawHttpRequest(port, {
			method: "POST",
			path: "/api/chats",
			hostHeader: "evil.example:3000",
			contentType: "application/json",
			body: JSON.stringify({ characterId: "char-seraphina" }),
		});
		expect(evilRes.status).toBe(403);
		expect(evilRes.body).toContain("Disallowed Host header");

		// Allowed localhost Host -> succeeds (201)
		const okRes = await rawHttpRequest(port, {
			method: "POST",
			path: "/api/chats",
			hostHeader: `127.0.0.1:${port}`,
			contentType: "application/json",
			body: JSON.stringify({ characterId: "char-seraphina" }),
		});
		expect(okRes.status).toBe(201);

		// Extra host via PI_ST_ALLOWED_HOSTS -> succeeds
		process.env.PI_ST_ALLOWED_HOSTS = "my-tailscale.local";
		const allowedCustomRes = await rawHttpRequest(port, {
			method: "POST",
			path: "/api/chats",
			hostHeader: `my-tailscale.local:${port}`,
			contentType: "application/json",
			body: JSON.stringify({ characterId: "char-seraphina" }),
		});
		expect(allowedCustomRes.status).toBe(201);
	});

	it("enforces Host header allowlist on GET and HEAD /api/* routes (DNS rebinding guard, CWE-350)", async () => {
		// Disallowed Host on GET /api/settings -> 403
		const rebindSettings = await rawHttpRequest(port, {
			method: "GET",
			path: "/api/settings",
			hostHeader: `rebind.example:${port}`,
		});
		expect(rebindSettings.status).toBe(403);
		expect(rebindSettings.body).toContain("Disallowed Host header");

		// Disallowed Host on GET /api/chats -> 403
		const rebindChats = await rawHttpRequest(port, {
			method: "GET",
			path: "/api/chats",
			hostHeader: `rebind.example:${port}`,
		});
		expect(rebindChats.status).toBe(403);

		// Disallowed Host on HEAD /api/health -> 403
		const rebindHead = await rawHttpRequest(port, {
			method: "HEAD",
			path: "/api/health",
			hostHeader: `rebind.example:${port}`,
		});
		expect(rebindHead.status).toBe(403);

		// Malformed Host header on GET /api/settings -> 400
		const badHost = await rawHttpRequest(port, {
			method: "GET",
			path: "/api/settings",
			hostHeader: "bad host/path",
		});
		expect(badHost.status).toBe(400);

		// Allowed localhost and 127.0.0.1 -> 200
		const okLocalhost = await rawHttpRequest(port, {
			method: "GET",
			path: "/api/settings",
			hostHeader: `localhost:${port}`,
		});
		expect(okLocalhost.status).toBe(200);

		const okLoopback = await rawHttpRequest(port, {
			method: "GET",
			path: "/api/settings",
			hostHeader: `127.0.0.1:${port}`,
		});
		expect(okLoopback.status).toBe(200);

		// Allowed custom host via PI_ST_ALLOWED_HOSTS -> 200
		process.env.PI_ST_ALLOWED_HOSTS = "my-tailscale.local";
		const okCustom = await rawHttpRequest(port, {
			method: "GET",
			path: "/api/settings",
			hostHeader: `my-tailscale.local:${port}`,
		});
		expect(okCustom.status).toBe(200);
	});

	it("handles non-ASCII asset filenames via RFC 5987, rejects multipart/form-data on /api/import, and serves 204 /favicon.ico", async () => {
		// 1. /favicon.ico -> 204
		const favRes = await fetch(`${baseUrl}/favicon.ico`);
		expect(favRes.status).toBe(204);

		// 2. /api/import with multipart/form-data -> 415
		const mpRes = await fetch(`${baseUrl}/api/import?filename=card.json`, {
			method: "POST",
			headers: { "content-type": "multipart/form-data; boundary=----test" },
			body: "------test--",
		});
		expect(mpRes.status).toBe(415);

		// 3. Asset with non-ASCII filename -> 200 with RFC 5987 Content-Disposition
		await server.store.saveAsset("owner-1", "脚本.html", Buffer.from("<div>hello</div>", "utf8"));
		const assetRes = await fetch(`${baseUrl}/api/assets/owner-1/${encodeURIComponent("脚本.html")}`);
		expect(assetRes.status).toBe(200);
		const cd = assetRes.headers.get("content-disposition") ?? "";
		expect(cd).toContain("attachment;");
		expect(cd).toContain("filename*=");
		expect(cd).toContain(encodeURIComponent("脚本.html"));
	});

	it("prunes orphaned characterIds and chatIds from modules when deleting characters or chats", async () => {
		const mod: StoredModule = {
			id: "mod-prune-test",
			name: "PruneModule",
			description: "",
			regexScripts: [],
			assetKeys: [],
			enabled: true,
			characterIds: ["char-prune", "char-keep"],
			chatIds: ["chat-prune", "chat-keep"],
			createdAt: Date.now(),
		};
		await server.store.saveModule(mod);

		const charCard: CharacterCard = {
			id: "char-prune",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "Prunable",
			description: "",
			personality: "",
			scenario: "",
			firstMes: "",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "",
			characterVersion: "1.0",
			extensions: {},
		};
		await server.store.saveCharacter(charCard);
		await server.store.chatStore.createSession({ id: "chat-prune", characterId: "char-prune", title: "Temp Chat" });

		await server.store.deleteChat("chat-prune");
		let updatedMod = await server.store.getModule("mod-prune-test");
		expect(updatedMod?.chatIds).toEqual(["chat-keep"]);
		expect(updatedMod?.characterIds).toEqual(["char-prune", "char-keep"]);

		await server.store.deleteCharacter("char-prune");
		updatedMod = await server.store.getModule("mod-prune-test");
		expect(updatedMod?.characterIds).toEqual(["char-keep"]);
	});

	it("fixes orchestrator generateRaw isolation, embedded characterBook in runtime, render-hook variable isolation, and session.variables sync", async () => {
		const orchDir = await mkdtemp(join(tmpdir(), "pi-st-orch-audit-"));
		try {
			const store = new FileDataStore(orchDir);
			await store.init();

			const faux = new FauxProvider({
				responses: [{ content: "RAW_OK" }, { content: "STREAM_OK" }],
			});

			const embeddedBook: Lorebook = {
				id: "embedded-lb-1",
				name: "Embedded Book",
				entries: [
					{
						uid: "emb-1",
						keys: ["secret"],
						secondaryKeys: [],
						comment: "Embedded Entry",
						content: "EMBEDDED_LORE_CONTENT",
						constant: false,
						selective: false,
						insertionOrder: 1,
						enabled: true,
					},
					{
						uid: "render-hook-1",
						keys: [],
						secondaryKeys: [],
						comment: "[RENDER:AFTER]",
						content:
							"<% setvar('render_count', Number(getvar('render_count') || 0) + 1); %>[R=<%= getvar('render_count') %>]",
						constant: false,
						selective: false,
						insertionOrder: 2,
						enabled: true,
					},
					{
						uid: "prompt-mut-1",
						keys: [],
						secondaryKeys: [],
						comment: "Mutate var in prompt",
						content: "<% setvar('synced_flag', 'from_template'); %>",
						constant: true,
						selective: false,
						insertionOrder: 3,
						enabled: true,
					},
				],
			};

			const character: CharacterCard = {
				id: "char-orch-test",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "OrchHero",
				description: "UNIQUE_CHARACTER_DESC_DO_NOT_LEAK_INTO_RAW",
				personality: "Brave",
				scenario: "Castle",
				firstMes: "Hello!",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "UNIQUE_SYSTEM_PROMPT_DO_NOT_LEAK",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "test",
				characterVersion: "1.0",
				extensions: {},
				characterBook: embeddedBook,
			};
			await store.saveCharacter(character);
			const session = await store.chatStore.createSession({
				id: "chat-orch-test",
				characterId: character.id,
				title: "Orch Test",
			});
			await store.chatStore.appendMessage(session.id, {
				id: "m1",
				role: "assistant",
				content: "Msg 1",
				swipes: [{ id: "m1-s0", content: "Msg 1", createdAt: 1 }],
				swipeId: 0,
				createdAt: 1,
			});
			await store.chatStore.appendMessage(session.id, {
				id: "m2",
				role: "assistant",
				content: "Msg 2",
				swipes: [{ id: "m2-s0", content: "Msg 2", createdAt: 2 }],
				swipeId: 0,
				createdAt: 2,
			});

			const orchestrator = new ChatOrchestrator({
				store,
				fauxProvider: faux,
			});

			// 1. Embedded characterBook is visible to TavernHelper RPC (getWorldbookNames)
			const wbRpc = await orchestrator.executeRpc(session.id, {
				__piStRpc: true,
				id: "rpc-wb",
				method: "getWorldbookNames",
				args: [],
			});
			expect(wbRpc?.result).toContain("Embedded Book");

			// 2. TavernHelper.generateRaw sends ONLY raw prompt without character/preset/lorebooks
			const rawRpc = await orchestrator.executeRpc(session.id, {
				__piStRpc: true,
				id: "rpc-raw",
				method: "generateRaw",
				args: [{ user_input: "ONLY_RAW_USER_PROMPT", ordered_prompts: ["user_input"] }],
			});
			expect(rawRpc?.result).toBe("RAW_OK");
			expect(faux.recordedRequests).toHaveLength(1);
			const rawAllText = faux.recordedRequests[0].compiledPrompt.allMessages.map((m) => m.content).join("\n");
			expect(rawAllText).toContain("ONLY_RAW_USER_PROMPT");
			expect(rawAllText).not.toContain("UNIQUE_CHARACTER_DESC_DO_NOT_LEAK_INTO_RAW");
			expect(rawAllText).not.toContain("UNIQUE_SYSTEM_PROMPT_DO_NOT_LEAK");

			// 3. getChatView clones variables per message so render hooks don't leak across messages
			const view = await orchestrator.getChatView(session.id);
			const rendered1 = view?.messages.find((m) => m.id === "m1")?.displayContent ?? "";
			const rendered2 = view?.messages.find((m) => m.id === "m2")?.displayContent ?? "";
			expect(rendered1).toContain("[R=1]");
			expect(rendered2).toContain("[R=1]");

			// 4. generateStream syncs session.variables after template mutations
			for await (const _ev of orchestrator.generateStream(session.id, {
				userInput: "Trigger prompt template",
			})) {
				// drain
			}
			const updatedSession = await store.getChat(session.id);
			expect(updatedSession?.variables.synced_flag).toBe("from_template");
		} finally {
			await rm(orchDir, { recursive: true, force: true });
		}
	});

	it("routes server-side GeminiProvider through createSsrfSafeFetch and rejects HTTP 302 redirects to loopback/private IPs", async () => {
		let secretHitCount = 0;
		const redirectTargetServer = createHttpServer((req, res) => {
			if (req.url === "/secret") {
				secretHitCount++;
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("LEAKED_INTERNAL_SECRET");
				return;
			}
			res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/secret` });
			res.end();
		});
		await new Promise<void>((resolve) => redirectTargetServer.listen(0, "127.0.0.1", resolve));
		const addr = redirectTargetServer.address();
		const targetPort = typeof addr === "object" && addr ? addr.port : 0;

		const orchDir = await mkdtemp(join(tmpdir(), "pi-st-gemini-ssrf-"));
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		try {
			// 1. Direct GeminiProvider + createSsrfSafeFetch with pinned DNS lookup rejects 302 redirect
			const safeFetch = createSsrfSafeFetch({
				allowPrivateUrls: true,
				dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
			});
			const directProvider = new GeminiProvider({
				apiKey: "test-key",
				baseURL: `http://pinned-gemini.example:${targetPort}`,
				fetch: safeFetch,
			});
			const compiler = new PromptCompiler();
			const compiled = compiler.compile({
				character: {
					id: "char-ssrf-gem",
					spec: "chara_card_v3",
					specVersion: "3.0",
					name: "Tester",
					description: "Desc",
					personality: "",
					scenario: "",
					firstMes: "Hi",
					mesExample: "",
					creatorNotes: "",
					systemPrompt: "",
					postHistoryInstructions: "",
					alternateGreetings: [],
					tags: [],
					creator: "",
					characterVersion: "1.0",
					extensions: {},
				},
				history: [],
				userInput: "Hello",
			});

			await expect(
				directProvider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash", cache: { enabled: false } }),
			).rejects.toThrow(/redirect/i);
			expect(secretHitCount).toBe(0);

			// 2. End-to-end ChatOrchestrator GeminiProvider instantiation also uses createSsrfSafeFetch and rejects 302
			process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
			const store = new FileDataStore(orchDir);
			await store.init();
			await store.saveSettings({
				provider: "gemini",
				model: "gemini-2.5-flash",
				explicitProviderOverride: true,
				baseURL: `http://127.0.0.1:${targetPort}`,
				apiKeys: {
					gemini: "test-key",
					[`gemini::http://127.0.0.1:${targetPort}`]: "test-key",
				},
				geminiExplicitCache: false,
			});
			const char = await store.saveCharacter({
				id: "char-orch-ssrf",
				spec: "chara_card_v3",
				specVersion: "3.0",
				name: "Tester",
				description: "Desc",
				personality: "",
				scenario: "",
				firstMes: "Hi",
				mesExample: "",
				creatorNotes: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				tags: [],
				creator: "",
				characterVersion: "1.0",
				extensions: {},
			});
			const session = await store.chatStore.createSession({
				id: "chat-ssrf-redirect",
				characterId: char.id,
				title: "SSRF Redirect Test",
			});
			const orchestrator = new ChatOrchestrator({ store });

			let streamErrorMessage = "";
			try {
				for await (const ev of orchestrator.generateStream(session.id, { userInput: "Trigger redirect" })) {
					if (ev.event === "error") {
						streamErrorMessage = ev.data.message;
					}
				}
			} catch (err) {
				streamErrorMessage = err instanceof Error ? err.message : String(err);
			}
			expect(streamErrorMessage).toMatch(/redirect/i);
			expect(secretHitCount).toBe(0);
		} finally {
			if (prevAllowPrivate === undefined) {
				delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			} else {
				process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
			}
			await rm(orchDir, { recursive: true, force: true });
			await new Promise<void>((resolve) => redirectTargetServer.close(() => resolve()));
		}
	});
});
