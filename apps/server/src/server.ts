import { readFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AIBridgeClient, FauxProvider } from "@pi-sillytavern/ai-bridge";
import type { CharacterCard, Lorebook, Preset } from "@pi-sillytavern/core";
import { importArtifact } from "./importer.ts";
import { ChatOrchestrator, type GenerateOptions } from "./orchestrator.ts";
import { FileDataStore, type ServerSettings } from "./store.ts";

export interface CreateServerOptions {
	port?: number;
	host?: string;
	dataDir?: string;
	webDir?: string;
	aiClient?: AIBridgeClient;
	fauxProvider?: FauxProvider;
	userName?: string;
}

export interface PiSillyTavernServer {
	readonly httpServer: Server;
	readonly store: FileDataStore;
	readonly orchestrator: ChatOrchestrator;
	readonly startedAt: number;
	start(): Promise<{ port: number; host: string; url: string }>;
	stop(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
};

const MAX_BODY_BYTES = 64 * 1024 * 1024; // 64MB for .charx / PNG cards

async function readRawBody(req: IncomingMessage): Promise<Uint8Array> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
		total += buf.length;
		if (total > MAX_BODY_BYTES) {
			throw new Error("Request body exceeds maximum allowed size");
		}
		chunks.push(buf);
	}
	const combined = Buffer.concat(chunks);
	return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
	const raw = await readRawBody(req);
	if (raw.length === 0) return {} as T;
	return JSON.parse(new TextDecoder("utf-8").decode(raw)) as T;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
	});
	res.end(body);
}

function sendError(res: ServerResponse, status: number, message: string): void {
	sendJson(res, status, { error: message });
}

function resolveDefaultWebDir(): string {
	// Works from both apps/server/src/server.ts and apps/server/dist/server.js
	return resolve(fileURLToPath(new URL("../../web", import.meta.url)));
}

async function tryServeFile(res: ServerResponse, filePath: string, headOnly = false): Promise<boolean> {
	try {
		const content = await readFile(filePath);
		const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
		res.writeHead(200, {
			"Content-Type": mime,
			"Content-Length": content.length,
			"Cache-Control": "no-cache",
		});
		res.end(headOnly ? undefined : content);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

/**
 * Creates a lightweight, zero-Express Node 22 HTTP + SSE server for `pi-sillytavern`.
 */
export function createServer(options: CreateServerOptions = {}): PiSillyTavernServer {
	const bootStart = performance.now();
	const startedAt = Date.now();
	const port = options.port ?? 8080;
	const host = options.host ?? "127.0.0.1";
	const webDir = options.webDir ? resolve(options.webDir) : resolveDefaultWebDir();

	const store = new FileDataStore(options.dataDir ?? "./data");
	const orchestrator = new ChatOrchestrator({
		store,
		aiClient: options.aiClient,
		fauxProvider: options.fauxProvider,
		userName: options.userName,
	});

	let initialized = false;
	const ensureInit = async () => {
		if (!initialized) {
			await store.init();
			initialized = true;
		}
	};

	const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		await ensureInit();
		const method = (req.method ?? "GET").toUpperCase();
		const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
		const pathname = parsedUrl.pathname;

		// ---- Health ----
		if (method === "GET" && pathname === "/api/health") {
			sendJson(res, 200, {
				status: "ok",
				name: "@pi-sillytavern/server",
				version: "0.1.0",
				startedAt,
				startupMs: Math.round((performance.now() - bootStart) * 100) / 100,
				uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
				packages: [
					"@pi-sillytavern/core",
					"@pi-sillytavern/prompt-engine",
					"@pi-sillytavern/ai-bridge",
					"@pi-sillytavern/risu-compat",
					"@pi-sillytavern/plugin-compat",
				],
			});
			return;
		}

		// ---- Settings ----
		if (pathname === "/api/settings") {
			if (method === "GET") {
				const settings = await store.getSettings();
				sendJson(res, 200, {
					provider: settings.provider,
					model: settings.model,
					baseURL: settings.baseURL,
					geminiExplicitCache: settings.geminiExplicitCache,
					hasApiKey: Boolean(settings.apiKey),
				});
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<Partial<ServerSettings>>(req);
				const updated = await store.saveSettings(body);
				sendJson(res, 200, {
					provider: updated.provider,
					model: updated.model,
					baseURL: updated.baseURL,
					geminiExplicitCache: updated.geminiExplicitCache,
					hasApiKey: Boolean(updated.apiKey),
				});
				return;
			}
		}

		// ---- Characters ----
		if (pathname === "/api/characters") {
			if (method === "GET") {
				const characters = await store.listCharacters();
				sendJson(res, 200, { characters });
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<CharacterCard>(req);
				const saved = await store.saveCharacter(body);
				sendJson(res, 201, { character: saved });
				return;
			}
			if (method === "DELETE") {
				const id = parsedUrl.searchParams.get("id");
				if (!id) {
					sendError(res, 400, "Missing id query parameter");
					return;
				}
				const deleted = await store.deleteCharacter(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}
		if (pathname.startsWith("/api/characters/")) {
			const id = decodeURIComponent(pathname.slice("/api/characters/".length));
			if (method === "GET") {
				const character = await store.getCharacter(id);
				if (!character) {
					sendError(res, 404, `Character "${id}" not found`);
					return;
				}
				sendJson(res, 200, { character });
				return;
			}
			if (method === "DELETE") {
				const deleted = await store.deleteCharacter(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}

		// ---- Presets ----
		if (pathname === "/api/presets") {
			if (method === "GET") {
				const presets = await store.listPresets();
				sendJson(res, 200, { presets });
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<Preset>(req);
				const saved = await store.savePreset(body);
				sendJson(res, 201, { preset: saved });
				return;
			}
			if (method === "DELETE") {
				const id = parsedUrl.searchParams.get("id");
				if (!id) {
					sendError(res, 400, "Missing id query parameter");
					return;
				}
				const deleted = await store.deletePreset(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}
		if (pathname.startsWith("/api/presets/")) {
			const id = decodeURIComponent(pathname.slice("/api/presets/".length));
			if (method === "GET") {
				const preset = await store.getPreset(id);
				if (!preset) {
					sendError(res, 404, `Preset "${id}" not found`);
					return;
				}
				sendJson(res, 200, { preset });
				return;
			}
			if (method === "DELETE") {
				const deleted = await store.deletePreset(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}

		// ---- Lorebooks ----
		if (pathname === "/api/lorebooks") {
			if (method === "GET") {
				const lorebooks = await store.listLorebooks();
				sendJson(res, 200, {
					lorebooks: lorebooks.map((b) => ({ ...b, entryCount: b.entries.length })),
				});
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<Lorebook>(req);
				const saved = await store.saveLorebook(body);
				sendJson(res, 201, { lorebook: saved });
				return;
			}
			if (method === "DELETE") {
				const id = parsedUrl.searchParams.get("id");
				if (!id) {
					sendError(res, 400, "Missing id query parameter");
					return;
				}
				const deleted = await store.deleteLorebook(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}
		if (pathname.startsWith("/api/lorebooks/")) {
			const id = decodeURIComponent(pathname.slice("/api/lorebooks/".length));
			if (method === "GET") {
				const lorebook = await store.getLorebook(id);
				if (!lorebook) {
					sendError(res, 404, `Lorebook "${id}" not found`);
					return;
				}
				sendJson(res, 200, { lorebook });
				return;
			}
			if (method === "DELETE") {
				const deleted = await store.deleteLorebook(id);
				sendJson(res, deleted ? 200 : 404, { deleted, id });
				return;
			}
		}

		// ---- Unified Import ----
		if (method === "POST" && pathname === "/api/import") {
			const filenameHeader = req.headers["x-filename"];
			const filename = Array.isArray(filenameHeader) ? filenameHeader[0] : (filenameHeader ?? "");
			const rawBytes = await readRawBody(req);
			if (rawBytes.length === 0) {
				sendError(res, 400, "Empty import payload");
				return;
			}
			const result = await importArtifact(store, rawBytes, filename);
			sendJson(res, 201, result);
			return;
		}

		// ---- Chats Collection ----
		if (pathname === "/api/chats") {
			if (method === "GET") {
				const sessions = await store.listChats();
				sendJson(res, 200, {
					chats: sessions.map((s) => ({
						id: s.id,
						characterId: s.characterId,
						presetId: s.presetId,
						title: s.title,
						createdAt: s.createdAt,
						updatedAt: s.updatedAt,
						messageCount: s.messages.length,
					})),
				});
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody<{ characterId?: string; presetId?: string; title?: string }>(req);
				const created = await orchestrator.createChat(body);
				sendJson(res, 201, created);
				return;
			}
		}

		// ---- Chat Sub-routes (/api/chats/:id/...) ----
		if (pathname.startsWith("/api/chats/")) {
			const rest = pathname.slice("/api/chats/".length);
			const parts = rest.split("/").filter(Boolean);
			const chatId = decodeURIComponent(parts[0] ?? "");
			const sub = parts[1];

			if (!chatId) {
				sendError(res, 400, "Missing chat id");
				return;
			}

			if (!sub) {
				if (method === "GET") {
					const view = await orchestrator.getChatView(chatId);
					if (!view) {
						sendError(res, 404, `Chat "${chatId}" not found`);
						return;
					}
					sendJson(res, 200, view);
					return;
				}
				if (method === "DELETE") {
					orchestrator.disposeChat(chatId);
					await store.deleteChat(chatId);
					sendJson(res, 200, { deleted: true, id: chatId });
					return;
				}
			}

			if (sub === "messages" && method === "POST") {
				const body = await readJsonBody<{
					action: "edit" | "delete" | "swipe" | "slash";
					messageId?: string;
					content?: string;
					direction?: number;
					swipeId?: number;
					command?: string;
				}>(req);
				const result = await orchestrator.mutateMessage(chatId, body);
				sendJson(res, 200, {
					...result.chat,
					...(result.slashResult !== undefined ? { slashResult: result.slashResult } : {}),
				});
				return;
			}

			if (sub === "rpc" && method === "POST") {
				const body = await readJsonBody<unknown>(req);
				const rpcResponse = await orchestrator.executeRpc(chatId, body);
				sendJson(res, 200, rpcResponse);
				return;
			}

			if (sub === "trigger" && method === "POST") {
				const body = await readJsonBody<{ triggerName?: string; data?: string; triggerData?: string; mode?: string }>(
					req,
				);
				const triggerRes = await orchestrator.runManualTrigger(chatId, {
					triggerName: body.triggerName,
					data: body.data ?? body.triggerData,
				});
				sendJson(res, 200, triggerRes);
				return;
			}

			if (sub === "cache-diagnostics" && method === "GET") {
				sendJson(res, 200, orchestrator.getCacheDiagnostics(chatId));
				return;
			}

			if (sub === "generate" && method === "POST") {
				const body = await readJsonBody<GenerateOptions>(req);
				const abortController = new AbortController();

				res.on("close", () => {
					if (!res.writableEnded) {
						abortController.abort();
					}
				});

				res.writeHead(200, {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
					"X-Accel-Buffering": "no",
				});

				const writeSse = (event: string, data: unknown) => {
					if (res.writableEnded || res.destroyed) return;
					res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
				};

				try {
					for await (const sse of orchestrator.generateStream(chatId, {
						...body,
						signal: abortController.signal,
					})) {
						writeSse(sse.event, sse.data);
					}
				} catch (error) {
					writeSse("error", { message: (error as Error).message });
				} finally {
					if (!res.writableEnded) {
						res.end();
					}
				}
				return;
			}
		}

		// ---- Character / Module Binary Assets ----
		if (method === "GET" && pathname.startsWith("/api/assets/")) {
			const rest = pathname.slice("/api/assets/".length);
			const slashIdx = rest.indexOf("/");
			if (slashIdx <= 0) {
				sendError(res, 400, "Expected /api/assets/:characterId/:assetPath");
				return;
			}
			const ownerId = decodeURIComponent(rest.slice(0, slashIdx));
			const assetPath = decodeURIComponent(rest.slice(slashIdx + 1));
			const bytes = await store.readAsset(ownerId, assetPath);
			if (!bytes) {
				sendError(res, 404, "Asset not found");
				return;
			}
			const mime = MIME_TYPES[extname(assetPath).toLowerCase()] ?? "application/octet-stream";
			res.writeHead(200, {
				"Content-Type": mime,
				"Content-Length": bytes.length,
				"Cache-Control": "public, max-age=3600",
			});
			res.end(Buffer.from(bytes));
			return;
		}

		// ---- Static Web UI Assets ----
		if (method === "GET" || method === "HEAD") {
			const headOnly = method === "HEAD";
			if (pathname === "/" || pathname === "/index.html") {
				if (await tryServeFile(res, join(webDir, "public", "index.html"), headOnly)) return;
			} else if (pathname === "/styles.css") {
				if (await tryServeFile(res, join(webDir, "public", "styles.css"), headOnly)) return;
			} else if (pathname === "/app.js" || pathname === "/app.js.map") {
				if (await tryServeFile(res, join(webDir, "dist", pathname.slice(1)), headOnly)) return;
			}
		}

		sendError(res, 404, `Not found: ${method} ${pathname}`);
	};

	const httpServer = createHttpServer((req, res) => {
		handleRequest(req, res).catch((error) => {
			if (!res.headersSent) {
				const message = error instanceof Error ? error.message : String(error);
				const status = message.includes("not found") ? 404 : message.includes("Invalid") ? 400 : 500;
				sendError(res, status, message);
			} else if (!res.writableEnded) {
				res.end();
			}
		});
	});

	return {
		httpServer,
		store,
		orchestrator,
		startedAt,
		async start() {
			await ensureInit();
			await new Promise<void>((resolveListen, rejectListen) => {
				httpServer.once("error", rejectListen);
				httpServer.listen(port, host, () => {
					httpServer.off("error", rejectListen);
					resolveListen();
				});
			});
			const addr = httpServer.address() as AddressInfo;
			const actualPort = addr.port;
			const actualHost = addr.address === "::" ? "127.0.0.1" : addr.address;
			return {
				port: actualPort,
				host: actualHost,
				url: `http://${actualHost}:${actualPort}`,
			};
		},
		async stop() {
			orchestrator.dispose();
			await new Promise<void>((resolveClose) => {
				httpServer.close(() => resolveClose());
			});
		},
	};
}
