import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectFile } from "../src/inspect.ts";

describe("P1 #1 CLI inspectFile preset detection parity", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-st-cli-inspect-p1-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("detects a minimal RisuAI JSON preset (mainPrompt + maxResponse without promptTemplate) with UTF-8 BOM as a preset", async () => {
		const filePath = join(tempDir, "minimal-risu-bom.json");
		const payload = `\uFEFF${JSON.stringify({
			mainPrompt: "Minimal Risu CLI prompt",
			maxResponse: 640,
			temperature: 85,
			top_p: 0.9,
		})}`;
		await writeFile(filePath, payload, "utf8");

		const summary = await inspectFile(filePath);
		expect(summary.kind).toBe("preset");
		expect(summary.format).toBe("risu-json");
		expect(summary.name).toBe("minimal-risu-bom");
		expect(summary.tier0Blocks).toBe(1);
	});

	it("still detects V3 character cards as character instead of preset", async () => {
		const filePath = join(tempDir, "char-v3.json");
		await writeFile(
			filePath,
			JSON.stringify({
				spec: "chara_card_v3",
				spec_version: "3.0",
				data: {
					name: "Aria",
					description: "Mage",
					first_mes: "Hello!",
				},
			}),
			"utf8",
		);

		const summary = await inspectFile(filePath);
		expect(summary.kind).toBe("character");
		expect(summary.name).toBe("Aria");
	});
});
