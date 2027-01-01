import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runReplChat } from "../src/chat.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("CLI local Pi config inheritance", () => {
	it("automatically inherits defaultProvider and defaultModel from local Pi config in chat REPL", async () => {
		const piDir = mkdtempSync(join(tmpdir(), "pi-st-cli-pi-"));
		tempDirs.push(piDir);

		writeFileSync(
			join(piDir, "models.json"),
			JSON.stringify({
				providers: {
					"zhipu-coding": {
						baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
						api: "openai-completions",
						models: [{ id: "glm-4.5" }],
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({ "zhipu-coding": { type: "api_key", key: "sk-zhipu-cli-test-key" } }),
			"utf8",
		);
		writeFileSync(
			join(piDir, "settings.json"),
			JSON.stringify({ defaultProvider: "zhipu-coding", defaultModel: "glm-4.5" }),
			"utf8",
		);

		const input = new PassThrough();
		const outputChunks: string[] = [];
		const output = new PassThrough();
		output.on("data", (c) => outputChunks.push(String(c)));

		input.end("/exit\n");
		await runReplChat({ piAgentDir: piDir, input, output });

		const transcript = outputChunks.join("");
		expect(transcript).toContain("zhipu-coding/glm-4.5");
		expect(transcript).not.toContain("sk-zhipu-cli-test-key");
	});
});
