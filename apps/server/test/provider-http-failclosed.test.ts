import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type PiSillyTavernServer, validateProviderTestJsonResponse } from "../src/server.ts";

interface MockProviderBehavior {
	status: number;
	contentType?: string;
	body: string;
}

describe("Provider HTTP fail-closed validation (POST /api/settings/test & validateProviderTestJsonResponse)", () => {
	let dataDir: string;
	let appServer: PiSillyTavernServer;
	let appUrl: string;
	let mockProviderServer: HttpServer;
	let mockProviderUrl: string;
	let nextBehavior: MockProviderBehavior = {
		status: 200,
		contentType: "application/json",
		body: JSON.stringify({ data: [{ id: "deepseek-chat" }] }),
	};
	let prevAllowPrivate: string | undefined;

	beforeAll(async () => {
		prevAllowPrivate = process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = "1";

		mockProviderServer = createHttpServer((_req, res) => {
			const headers: Record<string, string> = {};
			if (nextBehavior.contentType !== undefined) {
				headers["Content-Type"] = nextBehavior.contentType;
			}
			res.writeHead(nextBehavior.status, headers);
			res.end(nextBehavior.body);
		});
		await new Promise<void>((resolve) => {
			mockProviderServer.listen(0, "127.0.0.1", () => resolve());
		});
		const addr = mockProviderServer.address();
		if (!addr || typeof addr === "string") {
			throw new Error("Failed to bind mock provider server");
		}
		mockProviderUrl = `http://127.0.0.1:${addr.port}/v1`;

		dataDir = mkdtempSync(join(tmpdir(), "pi-st-http-failclosed-"));
		appServer = createServer({ dataDir, port: 0, host: "127.0.0.1" });
		const started = await appServer.start();
		appUrl = started.url;
	});

	afterAll(async () => {
		if (prevAllowPrivate === undefined) {
			delete process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS;
		} else {
			process.env.PI_ST_ALLOW_PRIVATE_PROVIDER_URLS = prevAllowPrivate;
		}
		await appServer.stop();
		await new Promise<void>((resolve) => mockProviderServer.close(() => resolve()));
		rmSync(dataDir, { recursive: true, force: true });
	});

	async function postSettingsTest() {
		const res = await fetch(`${appUrl}/api/settings/test`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				provider: "deepseek",
				model: "deepseek-chat",
				baseURL: mockProviderUrl,
				apiKey: "dummy-test-key",
			}),
		});
		expect(res.status).toBe(200);
		return (await res.json()) as { ok: boolean; provider: string; model: string; message: string };
	}

	it("fails closed on HTTP 200 text/html response in POST /api/settings/test", async () => {
		nextBehavior = {
			status: 200,
			contentType: "text/html; charset=utf-8",
			body: "<html><body>Captive portal login</body></html>",
		};
		const result = await postSettingsTest();
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/unexpected Content-Type/i);
	});

	it("fails closed on HTTP 200 empty body in POST /api/settings/test", async () => {
		nextBehavior = {
			status: 200,
			contentType: "application/json",
			body: "",
		};
		const result = await postSettingsTest();
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/empty response body/i);
	});

	it("fails closed on HTTP 200 invalid JSON body in POST /api/settings/test", async () => {
		nextBehavior = {
			status: 200,
			contentType: "application/json",
			body: "{not-valid-json",
		};
		const result = await postSettingsTest();
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/invalid JSON/i);
	});

	it("fails closed on HTTP 200 embedded { error } JSON payload in POST /api/settings/test", async () => {
		nextBehavior = {
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ error: { message: "Invalid API key" } }),
		};
		const result = await postSettingsTest();
		expect(result.ok).toBe(false);
		expect(result.message).toContain("Invalid API key");
	});

	it("fails closed on HTTP 200 JSON missing required 'data' array in POST /api/settings/test", async () => {
		nextBehavior = {
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ status: "ok" }),
		};
		const result = await postSettingsTest();
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/missing "data" array/i);
	});

	it("succeeds on HTTP 200 application/json with valid 'data' array in POST /api/settings/test", async () => {
		nextBehavior = {
			status: 200,
			contentType: "application/json; charset=utf-8",
			body: JSON.stringify({ object: "list", data: [{ id: "deepseek-chat" }] }),
		};
		const result = await postSettingsTest();
		expect(result.ok).toBe(true);
		expect(result.message).toContain("Connected");
	});

	it("validates Gemini HTTP 200 responses fail-closed via validateProviderTestJsonResponse", async () => {
		const htmlRes = new Response("<html>ok</html>", {
			status: 200,
			headers: { "content-type": "text/html" },
		});
		expect(await validateProviderTestJsonResponse(htmlRes, "models")).toMatchObject({ ok: false });

		const emptyRes = new Response("", {
			status: 200,
			headers: { "content-type": "application/json" },
		});
		expect(await validateProviderTestJsonResponse(emptyRes, "models")).toMatchObject({ ok: false });

		const badJsonRes = new Response("{broken", {
			status: 200,
			headers: { "content-type": "application/json" },
		});
		expect(await validateProviderTestJsonResponse(badJsonRes, "models")).toMatchObject({ ok: false });

		const errorPayloadRes = new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
		expect(await validateProviderTestJsonResponse(errorPayloadRes, "models")).toEqual({
			ok: false,
			detail: "Invalid API key",
		});

		const wrongShapeRes = new Response(JSON.stringify({ ok: true }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
		expect(await validateProviderTestJsonResponse(wrongShapeRes, "models")).toMatchObject({ ok: false });

		const validGeminiRes = new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }] }), {
			status: 200,
			headers: { "content-type": "application/json; charset=utf-8" },
		});
		expect(await validateProviderTestJsonResponse(validGeminiRes, "models")).toEqual({ ok: true });
	});
});
