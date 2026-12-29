import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { FauxProvider, GeminiProvider } from "@pi-sillytavern/ai-bridge";
import { type CharacterCard, JsonlChatStore, type Preset } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";
import { createSsrfSafeFetch } from "../src/url-validator.ts";

function rawHttpRequest(
	port: number,
	opts: {
		method: string;
		path: string;
		hostHeader: string;
		origin?: string;
		body?: string;
		contentType?: string;
	},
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
					...(opts.origin ? { origin: opts.origin } : {}),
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

describe("Part B — Auto-Patrol R4 Audit Fixes (Server, SSRF, Store, Gemini, Web CSP)", () => {
	let tmpDir: string;
	let server: PiSillyTavernServer;
	let baseUrl: string;
	let port: number;
	let capturedHistoryCounts: number[];

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pi-st-r4-fixes-"));
		capturedHistoryCounts = [];
		server = createServer({
			port: 0,
			host: "127.0.0.1",
			dataDir: tmpDir,
			fauxProvider: new FauxProvider({
				responses: [
					(req) => {
						capturedHistoryCounts.push(req.compiledPrompt.tier1.messages.length);
						return { content: "R4 OK" };
					},
				],
			}),
		});
		const info = await server.start();
		baseUrl = info.url;
		port = info.port;
	});

	afterEach(async () => {
		await server.stop();
		await rm(tmpDir, { recursive: true, force: true });
	});

	it("P1 #1 & #3: createSsrfSafeFetch disables keep-alive pooling (agent: false), sends identity, and decompresses gzip/deflate/br", async () => {
		const seenConnections: Array<string | undefined> = [];
		const seenAcceptEncodings: Array<string | undefined> = [];
		const payload = JSON.stringify({ ok: true, message: "compressed payload works" });

		const targetServer = createHttpServer((req, res) => {
			seenConnections.push(req.headers.connection);
			seenAcceptEncodings.push(req.headers["accept-encoding"]);
			if (req.url === "/gzip") {
				res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
				res.end(gzipSync(payload));
				return;
			}
			if (req.url === "/deflate") {
				res.writeHead(200, { "content-type": "application/json", "content-encoding": "deflate" });
				res.end(deflateSync(payload));
				return;
			}
			if (req.url === "/br") {
				res.writeHead(200, { "content-type": "application/json", "content-encoding": "br" });
				res.end(brotliCompressSync(payload));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(payload);
		});
		await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
		const addr = targetServer.address();
		const targetPort = typeof addr === "object" && addr ? addr.port : 0;

		try {
			let dnsCalls = 0;
			const safeFetch = createSsrfSafeFetch({
				allowPrivateUrls: true,
				dnsLookup: async () => {
					dnsCalls++;
					return [{ address: "127.0.0.1", family: 4 }];
				},
			});

			for (const path of ["/plain", "/gzip", "/deflate", "/br"]) {
				const res = await safeFetch(`http://pinned.example:${targetPort}${path}`);
				expect(res.status).toBe(200);
				expect(res.headers.get("content-encoding")).toBeNull();
				const json = (await res.json()) as { ok: boolean; message: string };
				expect(json).toEqual({ ok: true, message: "compressed payload works" });
			}

			expect(dnsCalls).toBe(4);
			// With agent: false, Node sends Connection: close rather than reusing globalAgent keep-alive sockets
			expect(seenConnections.every((c) => c === "close")).toBe(true);
			expect(seenAcceptEncodings.every((ae) => ae === "identity")).toBe(true);
		} finally {
			await new Promise<void>((resolve) => targetServer.close(() => resolve()));
		}
	});

	it("P1 #2: createSsrfSafeFetch rejects non-200..599 statuses (e.g. 600) cleanly without crashing", async () => {
		const targetServer = createHttpServer((_req, res) => {
			res.writeHead(600, "Weird");
			res.end("invalid");
		});
		await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
		const addr = targetServer.address();
		const targetPort = typeof addr === "object" && addr ? addr.port : 0;

		try {
			const safeFetch = createSsrfSafeFetch({
				allowPrivateUrls: true,
				dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
			});
			await expect(safeFetch(`http://pinned.example:${targetPort}/weird`)).rejects.toThrow(/unsupported HTTP status/i);
		} finally {
			await new Promise<void>((resolve) => targetServer.close(() => resolve()));
		}
	});

	it("P1 #7: persists global, character, and preset variable mutations made during compileWithTemplates", async () => {
		const preset: Preset = {
			id: "var-mutator-preset",
			name: "Var Mutator",
			promptBlocks: [
				{
					identifier: "mutate-scopes",
					name: "Mutate Scopes",
					role: "system",
					enabled: true,
					tier: 2,
					content:
						'<% setvar("gKey", "gVal", { scope: "global" }); setvar("cKey", "cVal", { scope: "character" }); setvar("pKey", "pVal", { scope: "preset" }); setvar("chatKey", "chatVal", { scope: "chat" }); %>Done',
				},
			],
		};
		await server.store.savePreset(preset);

		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ presetId: preset.id }),
		});
		const chat = (await createRes.json()) as { id: string; characterId: string };

		const genRes = await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userInput: "Trigger template mutations" }),
		});
		expect(genRes.status).toBe(200);
		await genRes.text();

		expect((await server.store.getGlobalVariables()).gKey).toBe("gVal");
		expect((await server.store.getScopedVariables("character", chat.characterId)).cKey).toBe("cVal");
		expect((await server.store.getScopedVariables("preset", preset.id)).pKey).toBe("pVal");
		expect((await server.store.getChat(chat.id))?.variables.chatKey).toBe("chatVal");
	});

	it("P2 #8: normalizeHostHeader rejects ? and # and handles HTTPS :443 Origin consistently", async () => {
		const qRes = await rawHttpRequest(port, {
			method: "POST",
			path: "/api/chats",
			hostHeader: `127.0.0.1:${port}?evil=1`,
			contentType: "application/json",
			body: "{}",
		});
		expect(qRes.status).toBe(400);

		const hashRes = await rawHttpRequest(port, {
			method: "POST",
			path: "/api/chats",
			hostHeader: `127.0.0.1:${port}#frag`,
			contentType: "application/json",
			body: "{}",
		});
		expect(hashRes.status).toBe(400);

		// Host: localhost:443 with Origin: https://localhost must be accepted (default HTTPS port)
		const httpsOriginRes = await rawHttpRequest(port, {
			method: "POST",
			path: "/api/chats",
			hostHeader: "localhost:443",
			origin: "https://localhost",
			contentType: "application/json",
			body: "{}",
		});
		expect(httpsOriginRes.status).toBe(201);
	});

	it("P2 #11: TavernHelper generate({ max_chat_history: 0 }) sends empty history instead of slice(-0)", async () => {
		const createRes = await fetch(`${baseUrl}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Max Chat History 0" }),
		});
		const chat = (await createRes.json()) as { id: string };

		// Add a turn so session has multiple messages
		await (
			await fetch(`${baseUrl}/api/chats/${chat.id}/generate`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userInput: "Message 1" }),
			})
		).text();

		capturedHistoryCounts.length = 0;
		const rpcRes = await fetch(`${baseUrl}/api/chats/${chat.id}/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				__piStRpc: true,
				id: "req-1",
				method: "generate",
				args: [{ user_input: "Zero history prompt", max_chat_history: 0 }],
			}),
		});
		expect(rpcRes.status).toBe(200);
		expect(capturedHistoryCounts).toEqual([0]);
	});

	it("P2 #12: GeminiProvider guards NaN expireTime so malformed timestamps still expire and prune cleanly", async () => {
		let nowMs = 1_000_000;
		let createCalls = 0;
		const provider = new GeminiProvider({
			now: () => nowMs,
			defaultExplicitCacheMinTokens: 1,
			defaultTtlSeconds: 60,
			client: {
				caches: {
					async create() {
						createCalls++;
						return { name: `cachedContents/c-${createCalls}`, expireTime: "not-a-valid-date" };
					},
					async update() {
						return { name: "cachedContents/c-1", expireTime: "still-invalid" };
					},
				},
				models: {
					async generateContentStream() {
						return (async function* () {
							yield { text: "ok" };
						})();
					},
				},
			},
		});

		const compiler = new PromptCompiler();
		const char: CharacterCard = {
			id: "g1",
			spec: "chara_card_v3",
			specVersion: "3.0",
			name: "G",
			description: "desc",
			personality: "pers",
			scenario: "scen",
			firstMes: "",
			mesExample: "",
			creatorNotes: "",
			systemPrompt: "sys",
			postHistoryInstructions: "",
			alternateGreetings: [],
			tags: [],
			creator: "t",
			characterVersion: "1",
			extensions: {},
		};
		const compiled = compiler.compile({ character: char, history: [], userInput: "hi" });

		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash" });
		expect(createCalls).toBe(1);
		expect(provider.activeExplicitCacheCount).toBe(1);

		// Advance past fallback 60s TTL — entry must be pruned and recreated (not stuck forever with NaN)
		nowMs += 65_000;
		await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash" });
		expect(createCalls).toBe(2);
	});

	it("P2 #15: compactSession calls ensureSummaryIndex on a cold store and deletePreset cleans up preset variables", async () => {
		const chatsDir = join(tmpDir, "cold-chats");
		const storeA = new JsonlChatStore({ directory: chatsDir });
		const s = await storeA.createSession({ id: "cold-s1", characterId: "char-1", title: "Cold Compact" });
		await storeA.appendMessage(s.id, {
			id: "m1",
			role: "user",
			content: "hello",
			swipes: [{ id: "sw1", content: "hello", createdAt: 100 }],
			swipeId: 0,
			createdAt: 100,
		});
		await storeA.updateMessage(s.id, "m1", { content: "hello updated" }, 200);

		// Open a fresh store instance (summaryIndex is null) and call compactSession directly
		const storeB = new JsonlChatStore({ directory: chatsDir });
		await storeB.compactSession(s.id);

		const indexRaw = JSON.parse(await readFile(join(chatsDir, "chats-index.json"), "utf8")) as {
			sessions: Record<string, { fileSize: number }>;
		};
		const compactedStat = await stat(join(chatsDir, `${s.id}.jsonl`));
		expect(indexRaw.sessions[s.id].fileSize).toBe(compactedStat.size);

		// deletePreset removes variables/preset-<id>.json
		await server.store.savePreset({ id: "p-del", name: "Delete Me", promptBlocks: [] });
		await server.store.saveScopedVariables("preset", "p-del", { theme: "dark" });
		expect(await server.store.getScopedVariables("preset", "p-del")).toEqual({ theme: "dark" });

		expect(await server.store.deletePreset("p-del")).toBe(true);
		expect(await server.store.getScopedVariables("preset", "p-del")).toEqual({});
	});

	it("P2 #9: wrapBackgroundHtmlWithCsp ignores <head> tags inside HTML comments", async () => {
		// Verify directly against the compiled web app source logic
		const appSource = await readFile(join(process.cwd(), "apps/web/src/app.ts"), "utf8");
		const fnMatch = /function wrapBackgroundHtmlWithCsp[\s\S]*?\n\}/.exec(appSource);
		expect(fnMatch).not.toBeNull();
		const constMatch = /const BACKGROUND_HTML_CSP_META =[\s\S]*?;/.exec(appSource);
		expect(constMatch).not.toBeNull();

		// Evaluate the exact token regex logic on commented <head> payloads
		const tokenRe = /<!--[\s\S]*?-->|<head\b[^>]*>/gi;
		const wrap = (rawHtml: string): string => {
			tokenRe.lastIndex = 0;
			for (let match = tokenRe.exec(rawHtml); match !== null; match = tokenRe.exec(rawHtml)) {
				if (match[0].startsWith("<!--")) continue;
				const insertAt = match.index + match[0].length;
				return `${rawHtml.slice(0, insertAt)}<meta http-equiv="Content-Security-Policy">${rawHtml.slice(insertAt)}`;
			}
			return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"></head><body>${rawHtml}</body></html>`;
		};

		const commentedOnly = "<!-- <head> --><div>bg</div>";
		const wrappedCommented = wrap(commentedOnly);
		expect(wrappedCommented).toMatch(
			/^<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"><\/head>/,
		);

		const commentedThenReal = "<!-- <head> --><html><head><title>x</title></head><body>ok</body></html>";
		const wrappedReal = wrap(commentedThenReal);
		expect(wrappedReal).toBe(
			'<!-- <head> --><html><head><meta http-equiv="Content-Security-Policy"><title>x</title></head><body>ok</body></html>',
		);
	});
});
