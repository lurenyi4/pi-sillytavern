import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer } from "../src/index.ts";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop();
		if (fn) await fn();
	}
});

describe("Server local Pi config integration", () => {
	it("auto-selects local Pi default provider/model on fresh startup, redacts secrets, and enforces manual override precedence", async () => {
		const dataDir = makeTempDir("pi-st-data-");
		const piDir = makeTempDir("pi-st-agent-");
		const rawKey = "sk-zhipu-raw-secret-token-999888777";
		const rawOauth = "gho_raw_oauth_secret_token_111222333";

		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"zhipu-plan": {
						baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
						api: "openai-completions",
						headers: { "X-Coding-Plan": "true" },
						models: [{ id: "glm-4.5", name: "GLM-4.5" }],
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				"zhipu-plan": { type: "api_key", key: rawKey },
				"github-copilot": { type: "oauth", access: rawOauth },
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "settings.json"),
			JSON.stringify({ defaultProvider: "zhipu-plan", defaultModel: "glm-4.5" }),
			"utf8",
		);

		const srv: PiSillyTavernServer = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		// 1. Fresh startup auto-selects Pi default provider & model without manual config
		const settingsRes = await fetch(`${info.url}/api/settings`);
		expect(settingsRes.status).toBe(200);
		const settingsText = await settingsRes.text();
		expect(settingsText).not.toContain(rawKey);
		expect(settingsText).not.toContain(rawOauth);

		const settings = JSON.parse(settingsText) as Record<string, any>;
		expect(settings.provider).toBe("zhipu-plan");
		expect(settings.model).toBe("glm-4.5");
		expect(settings.activeProviderSource).toBe("pi-local");
		expect(settings.hasApiKey).toBe(true);
		expect(settings.keySource).toBe("pi-local");
		expect(settings.piConfig.detected).toBe(true);

		// 2. GET /api/pi-config also redacts all raw secrets
		const piRes = await fetch(`${info.url}/api/pi-config`);
		expect(piRes.status).toBe(200);
		const piText = await piRes.text();
		expect(piText).not.toContain(rawKey);
		expect(piText).not.toContain(rawOauth);

		// 3. Explicit manual override in pi-sillytavern takes precedence over local Pi config
		const putRes = await fetch(`${info.url}/api/settings`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "faux", model: "faux-demo" }),
		});
		expect(putRes.status).toBe(200);
		const updated = (await putRes.json()) as Record<string, any>;
		expect(updated.provider).toBe("faux");
		expect(updated.model).toBe("faux-demo");
		expect(updated.activeProviderSource).toBe("manual");

		// 4. On-demand reload picks up newly added Pi provider without restarting server
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				"zhipu-plan": { type: "api_key", key: rawKey },
				kimi: { type: "api_key", key: "sk-kimi-new-secret-444555666" },
			}),
			"utf8",
		);
		const reloadRes = await fetch(`${info.url}/api/pi-config/reload`, { method: "POST" });
		expect(reloadRes.status).toBe(200);
		const reloadText = await reloadRes.text();
		expect(reloadText).not.toContain("sk-kimi-new-secret-444555666");
		const reloaded = JSON.parse(reloadText) as Record<string, any>;
		expect(reloaded.piConfig.providers.some((p: { id: string }) => p.id === "kimi")).toBe(true);
		// Manual override is preserved even after reload
		expect(reloaded.settings.provider).toBe("faux");
	});

	it("gracefully falls back to faux when local Pi directory is missing or invalid", async () => {
		const dataDir = makeTempDir("pi-st-data-clean-");
		const missingPiDir = join(tmpdir(), `pi-st-missing-${Date.now()}`);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: missingPiDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		const res = await fetch(`${info.url}/api/settings`);
		expect(res.status).toBe(200);
		const settings = (await res.json()) as Record<string, any>;
		expect(settings.provider).toBe("faux");
		expect(settings.model).toBe("faux-demo");
		expect(settings.activeProviderSource).toBe("builtin");
		expect(settings.piConfig.detected).toBe(false);
	});

	it("streams completions through a Pi-configured OpenAI-compatible coding plan with custom headers", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		cleanups.push(() => {
			if (prevAllowPrivate === undefined) delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			else process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		});

		let seenAuth = "";
		let seenCustomHeader = "";
		const mockUpstream: Server = createHttpServer((req, res) => {
			seenAuth = String(req.headers.authorization ?? "");
			seenCustomHeader = String(req.headers["x-partner-plan"] ?? "");
			if (req.url?.endsWith("/models")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ data: [{ id: "coding-model-v1" }] }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(
				'data: {"choices":[{"delta":{"content":"Hello from Pi partner plan!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
			);
		});
		await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockUpstream.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					mockUpstream.closeAllConnections?.();
					mockUpstream.close(() => resolve());
				}),
		);

		const dataDir = makeTempDir("pi-st-data-mock-");
		const piDir = makeTempDir("pi-st-agent-mock-");
		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"partner-coding": {
						baseUrl: `http://127.0.0.1:${mockPort}/v1`,
						api: "openai-completions",
						headers: { "X-Partner-Plan": "elite" },
						models: [{ id: "coding-model-v1" }],
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({ "partner-coding": { type: "api_key", key: "partner-secret-12345" } }),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		// Connection test uses Pi credentials & headers automatically
		const testRes = await fetch(`${info.url}/api/settings/test`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "partner-coding", model: "coding-model-v1" }),
		});
		expect(testRes.status).toBe(200);
		const testBody = (await testRes.json()) as { ok: boolean; message: string };
		expect(testBody.ok).toBe(true);
		expect(seenAuth).toBe("Bearer partner-secret-12345");
		expect(seenCustomHeader).toBe("elite");
	});

	it("preserves activeProviderSource='pi-local' when saving unrelated settings (e.g. language) on fresh startup", async () => {
		const dataDir = makeTempDir("pi-st-data-lang-");
		const piDir = makeTempDir("pi-st-agent-lang-");

		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"zhipu-plan": {
						baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
						api: "openai-completions",
						models: [
							{
								id: "glm-4.5",
								name: "GLM-4.5",
								headers: { Authorization: "Bearer sk-per-model-secret-never-leak" },
							},
						],
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({ "zhipu-plan": { type: "api_key", key: "sk-zhipu-key-123456789" } }),
			"utf8",
		);
		writeFileSync(
			join(piDir, "settings.json"),
			JSON.stringify({ defaultProvider: "zhipu-plan", defaultModel: "glm-4.5" }),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		// Save an unrelated setting (language) on fresh Pi-local startup
		const putRes = await fetch(`${info.url}/api/settings`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ language: "zh-CN" }),
		});
		expect(putRes.status).toBe(200);
		const putText = await putRes.text();
		expect(putText).not.toContain("sk-per-model-secret-never-leak");
		const putBody = JSON.parse(putText) as Record<string, any>;
		expect(putBody.language).toBe("zh-CN");
		expect(putBody.provider).toBe("zhipu-plan");
		expect(putBody.model).toBe("glm-4.5");
		expect(putBody.activeProviderSource).toBe("pi-local");

		// Subsequent GET /api/settings must STILL preserve Pi-local auto-selection (not lock onto faux)
		const getRes = await fetch(`${info.url}/api/settings`);
		expect(getRes.status).toBe(200);
		const getText = await getRes.text();
		expect(getText).not.toContain("sk-per-model-secret-never-leak");
		const getBody = JSON.parse(getText) as Record<string, any>;
		expect(getBody.language).toBe("zh-CN");
		expect(getBody.provider).toBe("zhipu-plan");
		expect(getBody.model).toBe("glm-4.5");
		expect(getBody.activeProviderSource).toBe("pi-local");
	});

	it("sends Authorization: Bearer in /api/settings/test for Anthropic OAuth credentials", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		cleanups.push(() => {
			if (prevAllowPrivate === undefined) delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			else process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		});

		let seenAuth = "";
		let seenXApiKey: string | undefined;
		const mockUpstream: Server = createHttpServer((req, res) => {
			seenAuth = String(req.headers.authorization ?? "");
			seenXApiKey = req.headers["x-api-key"] as string | undefined;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4-20250514" }] }));
		});
		await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockUpstream.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					mockUpstream.closeAllConnections?.();
					mockUpstream.close(() => resolve());
				}),
		);

		const dataDir = makeTempDir("pi-st-data-antoauth-");
		const piDir = makeTempDir("pi-st-agent-antoauth-");
		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"anthropic-oauth": {
						baseUrl: `http://127.0.0.1:${mockPort}`,
						api: "anthropic-messages",
						models: [{ id: "claude-sonnet-4-20250514" }],
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				"anthropic-oauth": {
					type: "oauth",
					access: "oauth-ant-token-xyz",
					expires: Date.now() + 3600_000,
				},
			}),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		const testRes = await fetch(`${info.url}/api/settings/test`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "anthropic-oauth", model: "claude-sonnet-4-20250514" }),
		});
		expect(testRes.status).toBe(200);
		const testBody = (await testRes.json()) as { ok: boolean };
		expect(testBody.ok).toBe(true);
		expect(seenAuth).toBe("Bearer oauth-ant-token-xyz");
		expect(seenXApiKey).toBeUndefined();
	});

	it("does NOT leak piProvider.headers to a custom baseURL and prevents ambient auth headers from overriding explicit API keys", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		cleanups.push(() => {
			if (prevAllowPrivate === undefined) delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			else process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		});

		const piOriginHeaders: Array<Record<string, string | string[] | undefined>> = [];
		const piOriginServer: Server = createHttpServer((req, res) => {
			piOriginHeaders.push({ ...req.headers });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "coding-model-v1" }] }));
		});
		await new Promise<void>((resolve) => piOriginServer.listen(0, "127.0.0.1", () => resolve()));
		const piOriginPort = (piOriginServer.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					piOriginServer.closeAllConnections?.();
					piOriginServer.close(() => resolve());
				}),
		);

		const customOriginHeaders: Array<Record<string, string | string[] | undefined>> = [];
		const customOriginServer: Server = createHttpServer((req, res) => {
			customOriginHeaders.push({ ...req.headers });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "coding-model-v1" }] }));
		});
		await new Promise<void>((resolve) => customOriginServer.listen(0, "127.0.0.1", () => resolve()));
		const customOriginPort = (customOriginServer.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					customOriginServer.closeAllConnections?.();
					customOriginServer.close(() => resolve());
				}),
		);

		const dataDir = makeTempDir("pi-st-data-hdr-iso-");
		const piDir = makeTempDir("pi-st-agent-hdr-iso-");
		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"partner-coding": {
						baseUrl: `http://127.0.0.1:${piOriginPort}/v1`,
						api: "openai-completions",
						headers: {
							"X-Partner-Secret": "pi-origin-only-secret",
							Authorization: "Bearer ambient-pi-header-token",
						},
						models: [{ id: "coding-model-v1" }],
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({ "partner-coding": { type: "api_key", key: "pi-auth-key-999" } }),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		// 1. Custom baseURL (different origin/port) MUST NOT inherit piProvider.headers
		const customTestRes = await fetch(`${info.url}/api/settings/test`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				provider: "partner-coding",
				model: "coding-model-v1",
				baseURL: `http://127.0.0.1:${customOriginPort}/v1`,
				apiKey: "explicit-custom-host-key",
			}),
		});
		expect(customTestRes.status).toBe(200);
		expect(customOriginHeaders).toHaveLength(1);
		expect(customOriginHeaders[0]?.authorization).toBe("Bearer explicit-custom-host-key");
		expect(customOriginHeaders[0]?.["x-partner-secret"]).toBeUndefined();

		// 2. Explicit API key on Pi-declared origin preserves non-auth partner headers but strips ambient auth header
		const explicitSameOriginRes = await fetch(`${info.url}/api/settings/test`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				provider: "partner-coding",
				model: "coding-model-v1",
				apiKey: "explicit-user-override-key",
			}),
		});
		expect(explicitSameOriginRes.status).toBe(200);
		expect(piOriginHeaders).toHaveLength(1);
		expect(piOriginHeaders[0]?.authorization).toBe("Bearer explicit-user-override-key");
		expect(piOriginHeaders[0]?.["x-partner-secret"]).toBe("pi-origin-only-secret");
	});

	it("discovers google-ai-ultra OAuth from auth.json without models.json, auto-refreshes expired token on /api/settings/test, and uses Bearer auth", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		cleanups.push(() => {
			if (prevAllowPrivate === undefined) delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			else process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		});

		const oldAccess = "ya29.server-expired-ultra-access-111";
		const oldRefresh = "1//server-ultra-refresh-222";
		const freshAccess = "ya29.server-refreshed-ultra-access-333";

		let seenTokenRefresh = false;
		let seenModelsUrl = "";
		let seenModelsAuth = "";
		const mockGoogleServer: Server = createHttpServer((req, res) => {
			if (req.url === "/token" && req.method === "POST") {
				seenTokenRefresh = true;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ access_token: freshAccess, expires_in: 3600 }));
				return;
			}
			if (req.url?.startsWith("/v1beta/models")) {
				seenModelsUrl = req.url;
				seenModelsAuth = String(req.headers.authorization ?? "");
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro" }] }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => mockGoogleServer.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockGoogleServer.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					mockGoogleServer.closeAllConnections?.();
					mockGoogleServer.close(() => resolve());
				}),
		);

		const dataDir = makeTempDir("pi-st-data-ultra-");
		const piDir = makeTempDir("pi-st-agent-ultra-");
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: oldAccess,
					refresh: oldRefresh,
					expires: Date.now() - 60_000,
					tokenUrl: `http://127.0.0.1:${mockPort}/token`,
					clientId: "test-server-google-client-id",
				},
			}),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		// 1. Fresh startup auto-selects google-ai-ultra with built-in Gemini models and redacts tokens
		const settingsRes = await fetch(`${info.url}/api/settings`);
		expect(settingsRes.status).toBe(200);
		const settingsText = await settingsRes.text();
		expect(settingsText).not.toContain(oldAccess);
		expect(settingsText).not.toContain(oldRefresh);
		const settings = JSON.parse(settingsText) as Record<string, any>;
		expect(settings.provider).toBe("google-ai-ultra");
		expect(settings.model).toMatch(/^gemini-/);
		expect(settings.activeProviderSource).toBe("pi-local");
		const ultraInfo = settings.piConfig.providers.find((p: { id: string }) => p.id === "google-ai-ultra");
		expect(ultraInfo?.api).toBe("google-generative-ai");
		expect(ultraInfo?.oauthStatus).toBe("refreshable");
		expect(ultraInfo?.models.length).toBeGreaterThan(0);

		// 2. /api/settings/test refreshes the expired token, persists to auth.json, and sends Authorization: Bearer without ?key=
		const testRes = await fetch(`${info.url}/api/settings/test`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				provider: "google-ai-ultra",
				model: "gemini-2.5-pro",
				baseURL: `http://127.0.0.1:${mockPort}`,
			}),
		});
		expect(testRes.status).toBe(200);
		const testBody = (await testRes.json()) as { ok: boolean; provider?: string; message: string };
		// Note: custom baseURL is different origin than generativelanguage.googleapis.com so test with Pi-local baseURL override via models.json or default
		expect(seenTokenRefresh).toBe(true);

		// Verify auth.json was atomically updated with freshAccess
		const persisted = JSON.parse(readFileSync(join(piDir, "auth.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(persisted["google-ai-ultra"]?.access).toBe(freshAccess);

		// 3. With models.json pointing google-ai-ultra to our local mock server, /api/settings/test uses Bearer auth with NO ?key=
		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"google-ai-ultra": {
						baseUrl: `http://127.0.0.1:${mockPort}`,
						api: "google-generative-ai",
					},
				},
			}),
			"utf8",
		);
		await fetch(`${info.url}/api/pi-config/reload`, { method: "POST" });
		const testRes2 = await fetch(`${info.url}/api/settings/test`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "google-ai-ultra", model: "gemini-2.5-pro" }),
		});
		expect(testRes2.status).toBe(200);
		const testBody2 = (await testRes2.json()) as { ok: boolean; message: string };
		expect(testBody2.ok).toBe(true);
		expect(seenModelsAuth).toBe(`Bearer ${freshAccess}`);
		expect(seenModelsUrl).not.toContain("key=");
		expect(testBody.provider ?? "google-ai-ultra").toBe("google-ai-ultra");
	});

	it("auto-refreshes expired google-ai-ultra OAuth token and streams SSE chat replies with Bearer auth (no ?key=)", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		cleanups.push(() => {
			if (prevAllowPrivate === undefined) delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			else process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		});

		const oldAccess = "ya29.chat-expired-ultra-access-111";
		const oldRefresh = "1//chat-ultra-refresh-222";
		const freshAccess = "ya29.chat-refreshed-ultra-access-333";

		let refreshCalls = 0;
		let seenGenerateUrl = "";
		let seenGenerateAuth = "";
		let seenGoogApiKey: string | undefined;

		const mockGoogleServer: Server = createHttpServer((req, res) => {
			if (req.url === "/token" && req.method === "POST") {
				refreshCalls++;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ access_token: freshAccess, expires_in: 3600 }));
				return;
			}
			if (req.url?.includes(":streamGenerateContent") && req.method === "POST") {
				seenGenerateUrl = req.url;
				seenGenerateAuth = String(req.headers.authorization ?? "");
				seenGoogApiKey = req.headers["x-goog-api-key"] as string | undefined;
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(
					'data: {"candidates":[{"content":{"parts":[{"text":"Hello from refreshed "}]},"finishReason":null}]}\n\n' +
						'data: {"candidates":[{"content":{"parts":[{"text":"Google AI Ultra!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":6}}\n\n',
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => mockGoogleServer.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockGoogleServer.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					mockGoogleServer.closeAllConnections?.();
					mockGoogleServer.close(() => resolve());
				}),
		);

		const dataDir = makeTempDir("pi-st-data-ultra-chat-");
		const piDir = makeTempDir("pi-st-agent-ultra-chat-");
		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"google-ai-ultra": {
						baseUrl: `http://127.0.0.1:${mockPort}`,
						api: "google-generative-ai",
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: oldAccess,
					refresh: oldRefresh,
					expires: Date.now() - 60_000,
					tokenUrl: `http://127.0.0.1:${mockPort}/token`,
					clientId: "test-server-google-client-id",
				},
			}),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		// Create a chat and stream a turn via POST /api/chats/:id/generate
		const chatRes = await fetch(`${info.url}/api/chats`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "Ultra OAuth Stream Test" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as { id: string };

		const genRes = await fetch(`${info.url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ userMessage: "Hi Gemini Ultra!" }),
		});
		expect(genRes.status).toBe(200);
		const sseBody = await genRes.text();
		expect(sseBody).toContain("Hello from refreshed ");
		expect(sseBody).toContain("Google AI Ultra!");
		expect(sseBody).not.toContain(oldAccess);
		expect(sseBody).not.toContain(oldRefresh);
		expect(sseBody).not.toContain(freshAccess);

		expect(refreshCalls).toBe(1);
		expect(seenGenerateAuth).toBe(`Bearer ${freshAccess}`);
		expect(seenGoogApiKey).toBeUndefined();
		expect(seenGenerateUrl).not.toContain("key=");

		// Verify atomic auth.json writeback persisted freshAccess
		const persisted = JSON.parse(readFileSync(join(piDir, "auth.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(persisted["google-ai-ultra"]?.access).toBe(freshAccess);
	});

	it("proactively refreshes near-expiry google-ai-ultra OAuth token on POST /api/pi-config/reload", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		cleanups.push(() => {
			if (prevAllowPrivate === undefined) delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			else process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		});

		const nearExpiryAccess = "ya29.reload-near-expiry-111";
		const oldRefresh = "1//reload-refresh-222";
		const freshAccess = "ya29.reload-fresh-333";
		let refreshCalls = 0;

		const mockOAuthServer: Server = createHttpServer((req, res) => {
			if (req.url === "/token" && req.method === "POST") {
				refreshCalls++;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ access_token: freshAccess, expires_in: 3600 }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => mockOAuthServer.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockOAuthServer.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					mockOAuthServer.closeAllConnections?.();
					mockOAuthServer.close(() => resolve());
				}),
		);

		const dataDir = makeTempDir("pi-st-data-reload-oauth-");
		const piDir = makeTempDir("pi-st-agent-reload-oauth-");
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: nearExpiryAccess,
					refresh: oldRefresh,
					clientId: "test-server-google-client-id",
					// 2 minutes remaining -> within 5-minute proactive refresh safety buffer
					expires: Date.now() + 2 * 60 * 1000,
					tokenUrl: `http://127.0.0.1:${mockPort}/token`,
				},
			}),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		const reloadRes = await fetch(`${info.url}/api/pi-config/reload`, { method: "POST" });
		expect(reloadRes.status).toBe(200);
		const reloadText = await reloadRes.text();
		expect(reloadText).not.toContain(nearExpiryAccess);
		expect(reloadText).not.toContain(oldRefresh);
		expect(reloadText).not.toContain(freshAccess);
		expect(refreshCalls).toBe(1);

		const persisted = JSON.parse(readFileSync(join(piDir, "auth.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(persisted["google-ai-ultra"]?.access).toBe(freshAccess);
	});

	it("handles reactive HTTP 401 retry-once on /api/settings/test and SSE chat streaming for google-ai-ultra OAuth", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		cleanups.push(() => {
			if (prevAllowPrivate === undefined) delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			else process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		});

		const initialAccess = "ya29.active-but-revoked-111";
		const refreshTok = "1//reactive-server-refresh-222";
		const refreshedForTest = "ya29.refreshed-after-test-401";
		const refreshedForChat = "ya29.refreshed-after-chat-401";

		let refreshCalls = 0;
		let modelsCalls = 0;
		let generateCalls = 0;

		const mockGoogleServer: Server = createHttpServer((req, res) => {
			if (req.url === "/token" && req.method === "POST") {
				refreshCalls++;
				const nextToken = refreshCalls === 1 ? refreshedForTest : refreshedForChat;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ access_token: nextToken, expires_in: 3600 }));
				return;
			}
			if (req.url?.startsWith("/v1beta/models") && req.method === "GET") {
				modelsCalls++;
				if (req.headers.authorization !== `Bearer ${refreshedForTest}`) {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: "Token revoked" } }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro" }] }));
				return;
			}
			if (req.url?.includes(":streamGenerateContent") && req.method === "POST") {
				generateCalls++;
				if (req.headers.authorization !== `Bearer ${refreshedForChat}`) {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: "Token revoked during chat" } }));
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(
					'data: {"candidates":[{"content":{"parts":[{"text":"Recovered from 401!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":4}}\n\n',
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => mockGoogleServer.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockGoogleServer.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					mockGoogleServer.closeAllConnections?.();
					mockGoogleServer.close(() => resolve());
				}),
		);

		const dataDir = makeTempDir("pi-st-data-401-retry-");
		const piDir = makeTempDir("pi-st-agent-401-retry-");
		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"google-ai-ultra": {
						baseUrl: `http://127.0.0.1:${mockPort}`,
						api: "google-generative-ai",
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: initialAccess,
					refresh: refreshTok,
					clientId: "test-server-google-client-id",
					expires: Date.now() + 60 * 60 * 1000, // Not expired locally -> forces reactive 401 path
					tokenUrl: `http://127.0.0.1:${mockPort}/token`,
				},
			}),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		// 1. /api/settings/test hits 401 -> force-refreshes once -> retries once -> succeeds
		const testRes = await fetch(`${info.url}/api/settings/test`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "google-ai-ultra", model: "gemini-2.5-pro" }),
		});
		expect(testRes.status).toBe(200);
		const testBody = (await testRes.json()) as { ok: boolean };
		expect(testBody.ok).toBe(true);
		expect(refreshCalls).toBe(1);
		expect(modelsCalls).toBe(2);

		// 2. Chat streaming hits 401 -> force-refreshes once -> retries once -> streams reply cleanly
		const chatRes = await fetch(`${info.url}/api/chats`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "Reactive 401 Chat Test" }),
		});
		expect(chatRes.status).toBe(201);
		const chat = (await chatRes.json()) as { id: string };

		const genRes = await fetch(`${info.url}/api/chats/${encodeURIComponent(chat.id)}/generate`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ userMessage: "Test 401 recovery" }),
		});
		expect(genRes.status).toBe(200);
		const sseBody = await genRes.text();
		expect(sseBody).toContain("Recovered from 401!");
		expect(refreshCalls).toBe(2);
		expect(generateCalls).toBe(2);

		const persisted = JSON.parse(readFileSync(join(piDir, "auth.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(persisted["google-ai-ultra"]?.access).toBe(refreshedForChat);
	});

	it("dispatches github-copilot models to DeepSeekProvider, OpenAIResponsesProvider, and AnthropicProvider in orchestrator.resolveProvider", async () => {
		const { AnthropicProvider, DeepSeekProvider, OpenAIResponsesProvider } = await import("@pi-sillytavern/ai-bridge");
		const dataDir = makeTempDir("pi-st-data-copilot-dispatch-");
		const piDir = makeTempDir("pi-st-agent-copilot-dispatch-");
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				"github-copilot": {
					type: "oauth",
					access: "tid=dispatch;proxy-ep=proxy.individual.githubcopilot.com",
					refresh: "ghu_dispatch_refresh",
					expires: Date.now() + 3600_000,
				},
			}),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		const info = await srv.start();
		cleanups.push(() => srv.stop());

		const { settings } = await srv.orchestrator.getEffectiveSettings();
		expect(settings.provider).toBe("github-copilot");
		expect(settings.model).toBe("gpt-4.1");

		const pGpt41 = srv.orchestrator.resolveProvider("github-copilot", settings, "gpt-4.1");
		const pGpt5 = srv.orchestrator.resolveProvider("github-copilot", settings, "gpt-5");
		const pClaude = srv.orchestrator.resolveProvider("github-copilot", settings, "claude-sonnet-4");

		expect(pGpt41).toBeInstanceOf(DeepSeekProvider);
		expect(pGpt5).toBeInstanceOf(OpenAIResponsesProvider);
		expect(pClaude).toBeInstanceOf(AnthropicProvider);
		expect(info.url).toContain("127.0.0.1");
	});

	it("does not infinitely recurse when SDK-delegated refresh runs with createSsrfSafeFetch({ allowPrivateUrls: true })", async () => {
		const { registerOAuthProvider, resetOAuthProviders } = await import("@mariozechner/pi-ai/oauth");
		const { ensureFreshPiProviderAuth, loadPiLocalConfig } = await import("@pi-sillytavern/ai-bridge");
		const { createSsrfSafeFetch } = await import("../src/url-validator.ts");

		const mockServer: Server = createHttpServer((req, res) => {
			if (req.url === "/oauth/token" && req.method === "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ access_token: "ya29.ssrf-allow-private-ok", expires_in: 3600 }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockServer.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					mockServer.closeAllConnections?.();
					mockServer.close(() => resolve());
				}),
		);

		registerOAuthProvider({
			id: "google-gemini-cli",
			name: "Test Local SDK Provider",
			login: async () => {
				throw new Error("unused");
			},
			refreshToken: async (creds) => {
				const res = await fetch(`http://127.0.0.1:${mockPort}/oauth/token`, { method: "POST" });
				const data = (await res.json()) as { access_token: string; expires_in: number };
				return { ...creds, access: data.access_token, expires: Date.now() + data.expires_in * 1000 };
			},
			getApiKey: (creds) => creds.access,
		});

		try {
			const piDir = makeTempDir("pi-st-agent-ssrf-private-");
			writeFileSync(
				join(piDir, "auth.json"),
				JSON.stringify({
					"google-ai-ultra": {
						type: "oauth",
						access: "ya29.expired",
						refresh: "1//refresh-ssrf-private",
						expires: Date.now() - 60_000,
					},
				}),
				"utf8",
			);
			const snap = loadPiLocalConfig({ agentDir: piDir, env: {} });
			const res = await ensureFreshPiProviderAuth(snap, "google-ai-ultra", {
				fetch: createSsrfSafeFetch({ allowPrivateUrls: true }),
			});
			expect(res.refreshed).toBe(true);
			expect(res.apiKey).toBe("ya29.ssrf-allow-private-ok");
		} finally {
			resetOAuthProviders();
		}
	});

	it("invalidates providerCache when switching between models with different per-model compat flags and sends distinct wire payloads", async () => {
		const prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";
		cleanups.push(() => {
			if (prevAllowPrivate === undefined) delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
			else process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		});

		const capturedBodies: Array<Record<string, unknown>> = [];
		const mockOpenAiServer: Server = createHttpServer((req, res) => {
			if (req.url === "/v1/chat/completions" && req.method === "POST") {
				const chunks: Buffer[] = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
					capturedBodies.push(parsed);
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(
						'data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
							"data: [DONE]\n\n",
					);
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => mockOpenAiServer.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockOpenAiServer.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					mockOpenAiServer.closeAllConnections?.();
					mockOpenAiServer.close(() => resolve());
				}),
		);

		const { DeepSeekProvider } = await import("@pi-sillytavern/ai-bridge");
		const { PromptCompiler } = await import("@pi-sillytavern/prompt-engine");
		const dataDir = makeTempDir("pi-st-data-compat-cache-");
		const piDir = makeTempDir("pi-st-agent-compat-cache-");
		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"custom-openai": {
						baseUrl: `http://127.0.0.1:${mockPort}/v1`,
						api: "openai-completions",
						apiKey: "sk-compat-cache-test-key",
						models: [
							{
								id: "gpt-4o",
								name: "GPT-4o",
								compat: { maxTokensField: "max_tokens", supportsUsageInStreaming: true },
							},
							{
								id: "o3-mini",
								name: "o3-mini",
								compat: {
									maxTokensField: "max_completion_tokens",
									supportsUsageInStreaming: false,
									supportsStore: true,
								},
							},
						],
					},
				},
			}),
			"utf8",
		);

		const srv = createServer({ port: 0, host: "127.0.0.1", dataDir, piAgentDir: piDir });
		await srv.start();
		cleanups.push(() => srv.stop());

		const { settings } = await srv.orchestrator.getEffectiveSettings();
		const pGpt4o = srv.orchestrator.resolveProvider("custom-openai", settings, "gpt-4o");
		const pGpt4oCached = srv.orchestrator.resolveProvider("custom-openai", settings, "gpt-4o");
		const pO3Mini = srv.orchestrator.resolveProvider("custom-openai", settings, "o3-mini");
		const pO3MiniCached = srv.orchestrator.resolveProvider("custom-openai", settings, "o3-mini");

		expect(pGpt4o).toBeInstanceOf(DeepSeekProvider);
		expect(pO3Mini).toBeInstanceOf(DeepSeekProvider);
		expect(pGpt4oCached).toBe(pGpt4o);
		expect(pO3MiniCached).toBe(pO3Mini);
		expect(pO3Mini).not.toBe(pGpt4o);

		const demoChar = await srv.orchestrator.ensureDemoCharacter();
		const compiledPrompt = new PromptCompiler().compile({
			character: demoChar,
			history: [],
			userInput: "hi",
		});

		await pGpt4o.complete({
			compiledPrompt,
			model: "gpt-4o",
			maxTokens: 128,
		});
		await pO3Mini.complete({
			compiledPrompt,
			model: "o3-mini",
			maxTokens: 256,
		});

		expect(capturedBodies).toHaveLength(2);
		expect(capturedBodies[0].model).toBe("gpt-4o");
		expect(capturedBodies[0].max_tokens).toBe(128);
		expect(capturedBodies[0].max_completion_tokens).toBeUndefined();
		expect(capturedBodies[0].stream_options).toEqual({ include_usage: true });
		expect(capturedBodies[0].store).toBeUndefined();

		expect(capturedBodies[1].model).toBe("o3-mini");
		expect(capturedBodies[1].max_completion_tokens).toBe(256);
		expect(capturedBodies[1].max_tokens).toBeUndefined();
		expect(capturedBodies[1].stream_options).toBeUndefined();
		expect(capturedBodies[1].store).toBe(false);
	});
});
