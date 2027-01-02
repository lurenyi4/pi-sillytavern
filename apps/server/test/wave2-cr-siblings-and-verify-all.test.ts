import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FauxProvider } from "@pi-sillytavern/ai-bridge";
import { afterEach, describe, expect, it } from "vitest";
import { importArtifact } from "../src/importer.ts";
import { ChatOrchestrator } from "../src/orchestrator.ts";
import { FileDataStore } from "../src/store.ts";

const createdDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-st-wave2-cr-"));
	createdDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (createdDirs.length > 0) {
		const dir = createdDirs.pop();
		if (dir) {
			await rm(dir, { recursive: true, force: true });
		}
	}
});

describe("Wave 2 Part A: CR-W1-1 & CR-W1-2 sibling regressions", () => {
	it("[CR-W1-1] saveParsedRisumModule normalizes reserved preset__* modId before writing child scripts/assets", async () => {
		const dir = await makeTempDir();
		const store = new FileDataStore(dir);
		await store.init();

		const moduleJson = {
			type: "risuModule",
			id: "preset__foo",
			name: "preset__foo",
			description: "Reserved prefix module",
			regex: [
				{
					comment: "mod-rx",
					in: "hello",
					out: "world",
					type: "editdisplay",
				},
			],
			trigger: [
				{
					comment: "mod-trig",
					type: "start",
					conditions: [],
					effect: [{ type: "v2SetVar", dest: "x", value: "1" }],
				},
			],
			lorebook: [
				{
					key: "magic",
					comment: "mod-lore",
					content: "Magic lore",
					insertorder: 100,
					alwaysActive: false,
					secondkey: "",
					selective: false,
				},
			],
		};

		const imported = await importArtifact(
			store,
			new TextEncoder().encode(JSON.stringify(moduleJson)),
			"preset__foo.json",
		);

		expect(imported.kind).toBe("module");
		expect(imported.id).toBe("mod-preset__foo");

		// Child regex/triggers must live under mod-preset__foo, NOT preset__foo
		expect(existsSync(join(dir, "regex", "preset__foo.json"))).toBe(false);
		expect(existsSync(join(dir, "triggers", "preset__foo.json"))).toBe(false);
		expect(existsSync(join(dir, "regex", "mod-preset__foo.json"))).toBe(true);
		expect(existsSync(join(dir, "triggers", "mod-preset__foo.json"))).toBe(true);

		const savedRegex = await store.listRegexScripts("mod-preset__foo");
		expect(savedRegex).toHaveLength(1);
		expect(savedRegex[0].scope).toBe("module:mod-preset__foo");
		const stalePresetRegex = await store.listRegexScripts("preset__foo");
		expect(stalePresetRegex).toHaveLength(0);
	});

	it("[CR-W1-2] getChatView and settleTurn clear/ignore stale suggestedOptions & latestSettlement after message edit/delete", async () => {
		const dir = await makeTempDir();
		const store = new FileDataStore(dir);
		await store.init();

		const faux = new FauxProvider({
			responses: [
				{ content: "Assistant turn 1" },
				{ content: JSON.stringify({ mvuUpdates: { gold: 10 }, suggestedOptions: ["Go North", "Check Map"] }) },
				{ content: JSON.stringify({ mvuUpdates: { gold: 25 } }) },
			],
		});
		const orchestrator = new ChatOrchestrator({ store, fauxProvider: faux });
		const chat = await orchestrator.createChat({ title: "Settlement Validity" });

		for await (const _evt of orchestrator.generateStream(chat.id, {
			userInput: "Begin adventure",
			provider: "faux",
		})) {
			// consume stream
		}

		// Settle turn 1 with suggestedOptions
		const firstSettlement = await orchestrator.settleTurn(chat.id, { provider: "faux" });
		expect(firstSettlement.suggestedOptions).toEqual(["Go North", "Check Map"]);

		const viewBeforeEdit = await orchestrator.getChatView(chat.id);
		expect(viewBeforeEdit?.suggestedOptions).toEqual(["Go North", "Check Map"]);
		expect(viewBeforeEdit?.latestSettlement?.turnMessageId).toBe(firstSettlement.turnMessageId);

		// Edit the settled message — invalidates the previous settlement revision
		const editRes = await orchestrator.mutateMessage(chat.id, {
			action: "edit",
			messageId: firstSettlement.turnMessageId,
			content: "Assistant turn 1 (edited)",
		});
		expect(editRes.chat.suggestedOptions).toEqual([]);
		expect(editRes.chat.latestSettlement).toBeUndefined();

		const viewAfterEdit = await orchestrator.getChatView(chat.id);
		expect(viewAfterEdit?.suggestedOptions).toEqual([]);
		expect(viewAfterEdit?.latestSettlement).toBeUndefined();

		// Re-settle with mvuUpdates-only response: must NOT inherit stale suggestedOptions
		const secondSettlement = await orchestrator.settleTurn(chat.id, { provider: "faux" });
		expect(secondSettlement.mvuUpdates).toEqual({ gold: 25 });
		expect(secondSettlement.suggestedOptions).toEqual([]);

		// Deleting the settled message also clears getChatView
		const deleteRes = await orchestrator.mutateMessage(chat.id, {
			action: "delete",
			messageId: secondSettlement.turnMessageId,
		});
		expect(deleteRes.chat.suggestedOptions).toEqual([]);
		expect(deleteRes.chat.latestSettlement).toBeUndefined();
		const viewAfterDelete = await orchestrator.getChatView(chat.id);
		expect(viewAfterDelete?.suggestedOptions).toEqual([]);
		expect(viewAfterDelete?.latestSettlement).toBeUndefined();
	});
});

describe("Wave 2 Part C: unified verify:all contract", () => {
	it("defines all 4 phases in strict order with no subset filters and fails closed on phase error", async () => {
		const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
		const pkgJson = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as {
			scripts?: Record<string, string>;
		};
		expect(pkgJson.scripts?.["verify:all"]).toBe("node ./scripts/verify-all.mjs");

		const verifyAllUrl = pathToFileURL(join(repoRoot, "scripts", "verify-all.mjs")).href;
		const verifyAllMod = (await import(verifyAllUrl)) as {
			VERIFY_ALL_PHASES: ReadonlyArray<{ id: string; commands: ReadonlyArray<ReadonlyArray<string>> }>;
			runVerifyAll: (options?: {
				runCommand?: (args: string[]) => { status: number | null; error?: Error };
				log?: (msg: string) => void;
				errorLog?: (msg: string) => void;
			}) => {
				ok: boolean;
				exitCode: number;
				failedPhase?: string;
				completedPhases: string[];
				executedCommands: Array<{ phaseId: string; args: string[] }>;
			};
		};

		expect(verifyAllMod.VERIFY_ALL_PHASES.map((p) => p.id)).toEqual([
			"build-and-check",
			"unit-tests",
			"e2e-tests",
			"coldstart",
		]);
		for (const phase of verifyAllMod.VERIFY_ALL_PHASES) {
			for (const cmd of phase.commands) {
				expect(cmd).not.toContain("--grep");
				expect(cmd).not.toContain("-g");
			}
		}

		// Fail-closed check: failure in phase 2 aborts immediately; phase 3 & 4 must NOT run
		const failRes = verifyAllMod.runVerifyAll({
			log: () => {},
			errorLog: () => {},
			runCommand: (args) => (args[0] === "test" ? { status: 1 } : { status: 0 }),
		});
		expect(failRes.ok).toBe(false);
		expect(failRes.exitCode).toBe(1);
		expect(failRes.failedPhase).toBe("unit-tests");
		expect(failRes.completedPhases).toEqual(["build-and-check"]);
		expect(failRes.executedCommands.some((c) => c.phaseId === "e2e-tests" || c.phaseId === "coldstart")).toBe(false);

		// Success path runs all 4 phases
		const passRes = verifyAllMod.runVerifyAll({
			log: () => {},
			errorLog: () => {},
			runCommand: () => ({ status: 0 }),
		});
		expect(passRes.ok).toBe(true);
		expect(passRes.exitCode).toBe(0);
		expect(passRes.completedPhases).toEqual(["build-and-check", "unit-tests", "e2e-tests", "coldstart"]);
	});
});
