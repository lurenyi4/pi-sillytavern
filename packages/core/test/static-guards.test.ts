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
	envOverrides?: Record<string, string | undefined>,
): { status: number | null; stdout: string; stderr: string } {
	const env = envOverrides ? { ...process.env, ...envOverrides } : process.env;
	const res = spawnSync(process.execPath, [guardScriptPath, "--root", rootDir, ...extraArgs], {
		cwd: repoRoot,
		env,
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

	it("skips runtime-wiring check cleanly when .git is unavailable (even in CI)", () => {
		const root = createFixtureDir();
		writeFixtureFile(root, "packages/demo/src/standalone.ts", "export const ok = true;\n");

		const res = runGuards(root, [], { CI: "true" });
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("[check:guards] PASS");
	});

	it("fails closed in CI when .git exists but neither baseRef nor HEAD~1 is resolvable", () => {
		const root = createFixtureDir();
		writeFixtureFile(root, "packages/demo/src/index.ts", "export const ok = true;\n");
		initGitRepo(root);

		const ciRes = runGuards(root, ["--base", "origin/main"], { CI: "true" });
		expect(ciRes.status).not.toBe(0);
		expectUnifiedViolation(ciRes.stderr, ".git:1:");
		expect(ciRes.stderr).toContain("fetch-depth: 0");

		const localRes = runGuards(root, ["--base", "origin/main"], { CI: "" });
		expect(localRes.status).toBe(0);
	});

	it("catches multiline redirect: error, multiline .json() cast, double-cast as unknown as Foo, and multiline ctx.payload", () => {
		const root = createFixtureDir();
		writeFixtureFile(
			root,
			"apps/demo/src/multiline-bad.ts",
			[
				"interface Payload { ok: boolean }",
				"export async function run(url: string, ctx: { payload: unknown }) {",
				"  const res = await fetch(url, {",
				"    redirect:",
				'      "error",',
				"  });",
				"  const a = (",
				"    await res.json()",
				"  ) as Payload;",
				"  const b = (await res.json()) as unknown as Payload;",
				"  const c = ctx",
				"    .payload;",
				"  return { a, b, c };",
				"}",
				"",
			].join("\n"),
		);

		const res = runGuards(root);
		expect(res.status).not.toBe(0);
		expectUnifiedViolation(res.stderr, "apps/demo/src/multiline-bad.ts:4:");
		expect(res.stderr).toContain('redirect: "error"');
		expectUnifiedViolation(res.stderr, "apps/demo/src/multiline-bad.ts:8:");
		expectUnifiedViolation(res.stderr, "apps/demo/src/multiline-bad.ts:10:");
		expect(res.stderr).toContain("as unknown as Payload");
		expectUnifiedViolation(res.stderr, "apps/demo/src/multiline-bad.ts:11:");
		expect(res.stderr).toContain("ctx.payload");
	});

	it("does not false-positive on inline trailing comments, mid-line block comments, or URLs inside strings", () => {
		const root = createFixtureDir();
		writeFixtureFile(
			root,
			"apps/demo/src/inline-comments.ts",
			[
				'export const url = "https://example.com/api"; // avoid redirect: "error"',
				"export const x = 1; /* multi-line",
				'  redirect: "error"',
				"  (await res.json()) as Payload",
				"  ctx.payload",
				"*/",
				"export function safe(ctx: { body: unknown }) {",
				"  return ctx.body; // never use ctx.payload or (await res.json()) as unknown as Foo",
				"}",
				"export const doc = 'never pass redirect: \"error\" or ctx.payload';",
				"",
			].join("\n"),
		);

		const res = runGuards(root);
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("[check:guards] PASS");
	});

	it("rejects unwired modules even when spoofed by strings, <img>, external <script>, or bare npm imports", () => {
		const root = createFixtureDir();
		writeFixtureFile(root, "packages/demo/package.json", JSON.stringify({ name: "@pi-sillytavern/demo" }));
		writeFixtureFile(root, "packages/demo/src/index.ts", "export const init = true;\n");
		initGitRepo(root);

		runGit(root, ["checkout", "-b", "feature-spoof"]);
		writeFixtureFile(root, "packages/demo/src/orphan-helper.ts", "export const a = 1;\n");
		writeFixtureFile(root, "packages/demo/src/dead-util.ts", "export const b = 2;\n");
		writeFixtureFile(root, "packages/demo/src/lodash.ts", "export const c = 3;\n");
		writeFixtureFile(
			root,
			"packages/demo/src/index.ts",
			[
				'import "lodash";',
				"export const note1 = \"loaded from 'orphan-helper'\";",
				'export const note2 = `loaded from "orphan-helper"`;',
				'// import { a } from "./orphan-helper.js";',
				"",
			].join("\n"),
		);
		writeFixtureFile(
			root,
			"apps/web/index.html",
			[
				"<!doctype html>",
				"<html><body>",
				'  <img src="/api/orphan-helper">',
				'  <script src="https://cdn.example.com/vendor/dead-util.js"></script>',
				'  <!-- <script src="./orphan-helper.js"></script> -->',
				"</body></html>",
				"",
			].join("\n"),
		);
		runGit(root, ["add", "."]);
		runGit(root, ["commit", "-m", "add unwired modules with spoofs"]);

		const failRes = runGuards(root, ["--base", "main"]);
		expect(failRes.status).not.toBe(0);
		expectUnifiedViolation(failRes.stderr, "packages/demo/src/orphan-helper.ts:1:");
		expectUnifiedViolation(failRes.stderr, "packages/demo/src/dead-util.ts:1:");
		expectUnifiedViolation(failRes.stderr, "packages/demo/src/lodash.ts:1:");

		// Wiring via workspace package alias & relative imports satisfies the guard
		writeFixtureFile(
			root,
			"apps/server/src/index.ts",
			[
				'import { a } from "@pi-sillytavern/demo/orphan-helper";',
				'import { b } from "@pi-sillytavern/demo/dead-util.js";',
				'import { c } from "@pi-sillytavern/demo/lodash";',
				"export const total = a + b + c;",
				"",
			].join("\n"),
		);
		runGit(root, ["add", "."]);
		runGit(root, ["commit", "-m", "wire modules via workspace package imports"]);

		const passRes = runGuards(root, ["--base", "main"]);
		expect(passRes.status).toBe(0);
		expect(passRes.stdout).toContain("[check:guards] PASS");
	});
});
