import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../..");
const guardScriptPath = join(repoRoot, "scripts", "check-static-guards.mjs");

const tempDirs: string[] = [];

function createFixtureDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-st-guards-"));
	tempDirs.push(dir);
	return dir;
}

function writeFixtureFile(rootDir: string, relPath: string, content: string): void {
	const fullPath = join(rootDir, relPath);
	mkdirSync(dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, content, "utf8");
}

function runGit(cwd: string, args: string[]): void {
	const res = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (res.error) throw res.error;
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
	}
}

function initGitRepo(rootDir: string): void {
	runGit(rootDir, ["init", "-b", "main"]);
	runGit(rootDir, ["config", "user.email", "test@example.com"]);
	runGit(rootDir, ["config", "user.name", "Test User"]);
	runGit(rootDir, ["add", "."]);
	runGit(rootDir, ["commit", "-m", "initial"]);
}

function runGuards(
	rootDir: string,
	extraArgs: string[] = [],
): { status: number | null; stdout: string; stderr: string } {
	const res = spawnSync(process.execPath, [guardScriptPath, "--root", rootDir, ...extraArgs], {
		cwd: repoRoot,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (res.error) throw res.error;
	return {
		status: res.status,
		stdout: res.stdout,
		stderr: res.stderr,
	};
}

function expectUnifiedViolation(stderr: string, expectedFilePrefix: string): void {
	expect(stderr).toContain(expectedFilePrefix);
	expect(stderr).toContain("[banned]");
	expect(stderr).toContain("[replacement]");
	expect(stderr).toContain("[example]");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("scripts/check-static-guards.mjs", () => {
	it("enforces <= 500 line limit on new source files (pass at 500, fail at 501)", () => {
		const root = createFixtureDir();
		const lines500 = Array.from({ length: 500 }, (_, i) => `export const v${i} = ${i};`).join("\n");
		writeFixtureFile(root, "packages/demo/src/ok.ts", `${lines500}\n`);

		const passRes = runGuards(root);
		expect(passRes.status).toBe(0);
		expect(passRes.stdout).toContain("[check:guards] PASS");

		const lines501 = Array.from({ length: 501 }, (_, i) => `export const v${i} = ${i};`).join("\n");
		writeFixtureFile(root, "packages/demo/src/too-long.ts", `${lines501}\n`);

		const failRes = runGuards(root);
		expect(failRes.status).not.toBe(0);
		expectUnifiedViolation(failRes.stderr, "packages/demo/src/too-long.ts:501:");
	});

	it('rejects redirect: "error" while allowing redirect: "manual" and comment-only lines', () => {
		const root = createFixtureDir();
		writeFixtureFile(
			root,
			"apps/demo/src/safe-fetch.ts",
			[
				'// Do not use redirect: "error" here',
				'/* redirect: "error" inside block comment',
				' * redirect: "error" on continuation line',
				" */",
				'export const opts = { redirect: "manual" as const };',
				"",
			].join("\n"),
		);

		const passRes = runGuards(root);
		expect(passRes.status).toBe(0);

		writeFixtureFile(
			root,
			"apps/demo/src/bad-fetch.ts",
			["export async function load(url: string) {", '  return fetch(url, { redirect: "error" });', "}", ""].join("\n"),
		);

		const failRes = runGuards(root);
		expect(failRes.status).not.toBe(0);
		expectUnifiedViolation(failRes.stderr, "apps/demo/src/bad-fetch.ts:2:");
		expect(failRes.stderr).toContain('redirect: "error"');
	});

	it("rejects unvalidated .json() casts while allowing `as unknown` and skipping comments", () => {
		const root = createFixtureDir();
		writeFixtureFile(
			root,
			"packages/demo/src/safe-json.ts",
			[
				"// Avoid (await res.json()) as MyType",
				"export async function parseSafe(res: Response): Promise<unknown> {",
				"  const raw = (await res.json()) as unknown;",
				"  return raw;",
				"}",
				"",
			].join("\n"),
		);

		const passRes = runGuards(root);
		expect(passRes.status).toBe(0);

		writeFixtureFile(
			root,
			"packages/demo/src/bad-json.ts",
			[
				"interface Payload { ok: boolean }",
				"export async function parseUnsafe(res: Response): Promise<Payload> {",
				"  return (await res.json()) as Payload;",
				"}",
				"",
			].join("\n"),
		);

		const failRes = runGuards(root);
		expect(failRes.status).not.toBe(0);
		expectUnifiedViolation(failRes.stderr, "packages/demo/src/bad-json.ts:3:");
		expect(failRes.stderr).toContain("unvalidated .json() type cast");
	});

	it("rejects raw ctx.payload pass-through while skipping comment-only lines", () => {
		const root = createFixtureDir();
		writeFixtureFile(
			root,
			"apps/demo/src/safe-ctx.ts",
			[
				"// Never forward ctx.payload directly",
				"export function readValidated(ctx: { body: unknown }) {",
				"  return ctx.body;",
				"}",
				"",
			].join("\n"),
		);

		const passRes = runGuards(root);
		expect(passRes.status).toBe(0);

		writeFixtureFile(
			root,
			"apps/demo/src/bad-ctx.ts",
			["export function forward(ctx: { payload: unknown }) {", "  return ctx.payload;", "}", ""].join("\n"),
		);

		const failRes = runGuards(root);
		expect(failRes.status).not.toBe(0);
		expectUnifiedViolation(failRes.stderr, "apps/demo/src/bad-ctx.ts:2:");
		expect(failRes.stderr).toContain("ctx.payload");
	});

	it("rejects newly added unreferenced runtime modules (even if referenced by tests) and passes when wired", () => {
		const root = createFixtureDir();
		writeFixtureFile(root, "packages/demo/src/index.ts", "export const version = 1;\n");
		initGitRepo(root);

		runGit(root, ["checkout", "-b", "feature"]);
		writeFixtureFile(root, "packages/demo/src/orphan-helper.ts", "export function helper(): number { return 42; }\n");
		writeFixtureFile(
			root,
			"packages/demo/test/orphan-helper.test.ts",
			'import { helper } from "../src/orphan-helper.js";\nexport const x = helper();\n',
		);
		runGit(root, ["add", "."]);
		runGit(root, ["commit", "-m", "add orphan helper"]);

		const failRes = runGuards(root, ["--base", "main"]);
		expect(failRes.status).not.toBe(0);
		expectUnifiedViolation(failRes.stderr, "packages/demo/src/orphan-helper.ts:1:");
		expect(failRes.stderr).toContain("unreferenced new runtime module");

		writeFixtureFile(
			root,
			"packages/demo/src/index.ts",
			'import { helper } from "./orphan-helper.js";\nexport const version = helper();\n',
		);
		runGit(root, ["add", "."]);
		runGit(root, ["commit", "-m", "wire helper into runtime entrypoint"]);

		const passRes = runGuards(root, ["--base", "main"]);
		expect(passRes.status).toBe(0);
		expect(passRes.stdout).toContain("[check:guards] PASS");
	});

	it("skips runtime-wiring check cleanly when .git is unavailable", () => {
		const root = createFixtureDir();
		writeFixtureFile(root, "packages/demo/src/standalone.ts", "export const ok = true;\n");

		const res = runGuards(root);
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("[check:guards] PASS");
	});
});
