import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTERNAL_URL_RE, extractRuntimeSpecifiers, lexJsTs } from "./static-guards-lexer.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(scriptDir, "..");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs"]);
const RUNTIME_SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".html", ".vue"]);
const SCAN_ROOTS = ["apps", "packages"];
const MAX_SOURCE_LINES = 500;
const IGNORED_DIRS = new Set(["node_modules", "dist", "test", "tests", "__tests__"]);
const EXCLUDED_RUNTIME_ENTRYPOINTS = new Set(["index", "main", "server", "cli"]);

// Ratcheted allowlist ONLY for untouched legacy files that pre-date the <= 500 lines guard.
// All new source files and all `packages/ai-bridge/src/**` files MUST be strictly <= 500 lines.
const LEGACY_LINE_LIMITS = {
	"apps/server/src/orchestrator.ts": 3660,
	"apps/server/src/server.ts": 2250,
	"apps/server/src/store.ts": 1485,
	"apps/server/src/url-validator.ts": 585,
	"apps/web/src/app.ts": 6570,
	"apps/web/src/i18n-en.ts": 525,
	"apps/web/src/i18n-zh.ts": 525,
	"packages/core/src/lorebook-matcher.ts": 545,
	"packages/core/src/safe-regex-analysis.ts": 545,
	"packages/core/src/safe-regex-exec.ts": 715,
	"packages/core/src/safe-regex.ts": 695,
	"packages/core/src/storage/jsonl-store.ts": 875,
	"packages/plugin-compat/src/prompt-template/ejs-engine.ts": 1890,
	"packages/plugin-compat/src/prompt-template/pipeline.ts": 1340,
	"packages/plugin-compat/src/prompt-template/safe-interpreter.ts": 3745,
	"packages/plugin-compat/src/prompt-template/sandbox-iterator-guards.ts": 575,
	"packages/plugin-compat/src/slash-runner/iframe-bridge.ts": 2595,
	"packages/plugin-compat/src/slash-runner/iframe-compat-helpers.ts": 1525,
	"packages/plugin-compat/src/slash-runner/tavern-helper.ts": 1910,
	"packages/risu-compat/src/card-parser.ts": 820,
	"packages/risu-compat/src/cbs.ts": 1360,
	"packages/risu-compat/src/lua-engine.ts": 3510,
	"packages/risu-compat/src/preset-parser.ts": 625,
	"packages/risu-compat/src/regex-engine.ts": 775,
	"packages/risu-compat/src/trigger-engine.ts": 1035,
};

// Allow explicit `as unknown` (which forces callers to validate before property access),
// while rejecting unvalidated casts like `(await res.json()) as Foo`, multiline casts,
// or double-cast bypasses like `(await res.json()) as unknown as Foo`.
const UNVALIDATED_JSON_CAST_RE =
	/\.\s*json\s*\(\s*\)(?:\s*\))*\s*as\s+(?:unknown(?:\s*\))*\s+as\s+\S+|(?!unknown\b)\S+)/g;
const REDIRECT_ERROR_RE = /\bredirect\s*:\s*["']error["']/g;
const RAW_CTX_PAYLOAD_RE = /\bctx\s*\.\s*payload\b/g;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs)$/;
const SRC_MODULE_RE = /^(?:apps|packages)\/[^/]+\/src\/.+\.(?:ts|tsx|mts|js|mjs)$/;
const DECLARATION_FILE_RE = /\.d\.m?ts$/;

function parseCliArgs(argv) {
	let rootDir = defaultRepoRoot;
	let baseRef = "origin/main";
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--root" && argv[i + 1]) {
			rootDir = resolve(argv[++i]);
		} else if (arg.startsWith("--root=")) {
			rootDir = resolve(arg.slice("--root=".length));
		} else if (arg === "--base" && argv[i + 1]) {
			baseRef = argv[++i];
		} else if (arg.startsWith("--base=")) {
			baseRef = arg.slice("--base=".length);
		}
	}
	return { rootDir, baseRef };
}

function isCiEnv() {
	const ci = process.env.CI;
	return Boolean(ci) && ci !== "false" && ci !== "0";
}

function formatViolation(relPath, line, banned, replacement, example) {
	return `${relPath}:${line}: [banned] ${banned} | [replacement] ${replacement} | [example] ${example}`;
}

function countLines(text) {
	if (!text) return 0;
	let lines = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) lines++;
	}
	return text.endsWith("\n") ? lines - 1 : lines;
}

function offsetToLine(text, offset) {
	let line = 1;
	for (let i = 0; i < offset; i++) {
		if (text.charCodeAt(i) === 10) line++;
	}
	return line;
}

function toPosix(p) {
	return p.replaceAll("\\", "/");
}

function stripModuleExt(specifier) {
	return specifier.replace(/\.(?:[cm]?[jt]sx?)$/, "");
}

function collectFiles(dir, extensions, out = []) {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir)) {
		if (IGNORED_DIRS.has(entry)) {
			continue;
		}
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			collectFiles(full, extensions, out);
		} else if (extensions.has(extname(entry)) && !TEST_FILE_RE.test(entry)) {
			out.push(full);
		}
	}
	return out;
}

function getNewlyAddedModules(rootDir, baseRef) {
	if (!existsSync(join(rootDir, ".git"))) {
		return { modules: null, error: null };
	}
	const runGitDiff = (range) =>
		spawnSync("git", ["diff", "--name-only", "--diff-filter=A", range], {
			cwd: rootDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});

	let res = runGitDiff(`${baseRef}...HEAD`);
	if (res.error || res.status !== 0) {
		res = runGitDiff("HEAD~1..HEAD");
	}
	if (res.error || res.status !== 0) {
		if (isCiEnv()) {
			return {
				modules: [],
				error: formatViolation(
					".git",
					1,
					`unable to resolve git diff against "${baseRef}" or "HEAD~1" in CI (shallow checkout)`,
					"configure actions/checkout with fetch-depth: 0 so runtime-wiring diff can resolve",
					".github/workflows/ci.yml (fetch-depth: 0)",
				),
			};
		}
		return { modules: null, error: null };
	}

	const modules = res.stdout
		.split(/\r?\n/)
		.map((line) => toPosix(line.trim()))
		.filter((relPath) => {
			if (!relPath || !SRC_MODULE_RE.test(relPath)) return false;
			if (DECLARATION_FILE_RE.test(relPath) || TEST_FILE_RE.test(relPath)) return false;
			if (/(?:^|\/)(?:test|tests|__tests__)(?:\/|$)/.test(relPath)) return false;
			const stem = basename(relPath, extname(relPath));
			if (EXCLUDED_RUNTIME_ENTRYPOINTS.has(stem)) return false;
			return existsSync(join(rootDir, relPath));
		});
	return { modules, error: null };
}

function buildWorkspacePackageMap(rootDir) {
	const map = new Map();
	for (const rootName of SCAN_ROOTS) {
		const scanRootDir = join(rootDir, rootName);
		if (!existsSync(scanRootDir)) continue;
		for (const pkgDirName of readdirSync(scanRootDir)) {
			const pkgRoot = `${rootName}/${pkgDirName}`;
			const pkgJsonPath = join(scanRootDir, pkgDirName, "package.json");
			let pkgName = `@pi-sillytavern/${pkgDirName}`;
			if (existsSync(pkgJsonPath)) {
				try {
					const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
					if (typeof parsed.name === "string" && parsed.name.trim()) {
						pkgName = parsed.name.trim();
					}
				} catch {
					// Keep default workspace package alias
				}
			}
			map.set(pkgRoot, pkgName);
		}
	}
	return map;
}

function getPackageRoot(relPath) {
	const match = relPath.match(/^((?:apps|packages)\/[^/]+)\//);
	return match ? match[1] : null;
}

function isModuleReferencedByCaller(callerRelPath, specifiers, targetRelPath, workspacePackages) {
	const targetNoExt = stripModuleExt(targetRelPath);
	const callerDir = posix.dirname(callerRelPath);
	const callerExt = extname(callerRelPath);
	const callerPkgRoot = getPackageRoot(callerRelPath);
	const targetPkgRoot = getPackageRoot(targetRelPath);
	const targetPkgName = targetPkgRoot ? workspacePackages.get(targetPkgRoot) : null;
	const targetSrcSuffix = targetNoExt.replace(/^(?:apps|packages)\/[^/]+\/src\//, "");

	for (const rawSpec of specifiers) {
		const cleanSpec = toPosix(rawSpec.split(/[?#]/)[0] ?? "");
		if (!cleanSpec || EXTERNAL_URL_RE.test(cleanSpec)) continue;
		const specNoExt = stripModuleExt(cleanSpec);

		if (cleanSpec.startsWith("./") || cleanSpec.startsWith("../")) {
			const resolved = posix.normalize(posix.join(callerDir, specNoExt));
			if (resolved === targetNoExt || `${resolved}/index` === targetNoExt) {
				return true;
			}
		} else if (cleanSpec.startsWith("/") && (callerExt === ".html" || callerExt === ".vue")) {
			if (callerPkgRoot) {
				const resolved = posix.normalize(posix.join(callerPkgRoot, specNoExt.slice(1)));
				if (resolved === targetNoExt || `${resolved}/index` === targetNoExt) {
					return true;
				}
			}
		} else if (targetPkgName && specNoExt.startsWith(`${targetPkgName}/`)) {
			const subpath = specNoExt.slice(targetPkgName.length + 1);
			if (
				subpath === targetSrcSuffix ||
				subpath === `src/${targetSrcSuffix}` ||
				subpath === `dist/${targetSrcSuffix}` ||
				`${subpath}/index` === targetSrcSuffix
			) {
				return true;
			}
		}
	}
	return false;
}

function collectSrcFiles(rootDir) {
	const files = [];
	for (const rootName of SCAN_ROOTS) {
		const scanRootDir = join(rootDir, rootName);
		if (!existsSync(scanRootDir)) continue;
		for (const pkgName of readdirSync(scanRootDir)) {
			const srcDir = join(scanRootDir, pkgName, "src");
			try {
				if (statSync(srcDir).isDirectory()) {
					collectFiles(srcDir, SOURCE_EXTENSIONS, files);
				}
			} catch {
				// Package has no src/ directory
			}
		}
	}
	return files;
}

function collectRuntimeCallerFiles(rootDir) {
	const files = [];
	for (const rootName of SCAN_ROOTS) {
		const scanRootDir = join(rootDir, rootName);
		if (!existsSync(scanRootDir)) continue;
		for (const pkgName of readdirSync(scanRootDir)) {
			const pkgDir = join(scanRootDir, pkgName);
			try {
				if (statSync(pkgDir).isDirectory()) {
					collectFiles(pkgDir, RUNTIME_SCAN_EXTENSIONS, files);
				}
			} catch {
				// Skip unreadable entry
			}
		}
	}
	return files;
}

function main() {
	const { rootDir, baseRef } = parseCliArgs(process.argv.slice(2));
	const files = collectSrcFiles(rootDir);
	const violations = [];

	for (const filePath of files) {
		const relPath = toPosix(relative(rootDir, filePath));
		const content = readFileSync(filePath, "utf8");
		const lineCount = countLines(content);
		const isAiBridge = relPath.startsWith("packages/ai-bridge/src/");
		const allowedLines = isAiBridge
			? MAX_SOURCE_LINES
			: Object.hasOwn(LEGACY_LINE_LIMITS, relPath)
				? LEGACY_LINE_LIMITS[relPath]
				: MAX_SOURCE_LINES;

		if (lineCount > allowedLines) {
			violations.push(
				formatViolation(
					relPath,
					lineCount,
					`file has ${lineCount} lines (exceeds limit of ${allowedLines})`,
					`split into focused modules <= ${MAX_SOURCE_LINES} lines`,
					"packages/prompt-engine/src/compiler-helpers.ts",
				),
			);
		}

		const { commentStripped, codeMask } = lexJsTs(content);

		for (const match of codeMask.matchAll(UNVALIDATED_JSON_CAST_RE)) {
			const matchIndex = match.index ?? 0;
			const snippet = commentStripped
				.slice(matchIndex, matchIndex + match[0].length)
				.replace(/\s+/g, " ")
				.trim();
			violations.push(
				formatViolation(
					relPath,
					offsetToLine(content, matchIndex),
					`unvalidated .json() type cast ("${snippet}")`,
					"parse as unknown and validate at runtime before narrowing",
					"const raw: unknown = await res.json(); if (isRecord(raw)) { ... }",
				),
			);
		}

		for (const match of commentStripped.matchAll(REDIRECT_ERROR_RE)) {
			const matchIndex = match.index ?? 0;
			if (codeMask[matchIndex] !== "r") continue;
			violations.push(
				formatViolation(
					relPath,
					offsetToLine(content, matchIndex),
					'redirect: "error" in fetch options',
					'use redirect: "manual" with explicit 3xx fail-closed handling and createSsrfSafeFetch()',
					'apps/server/src/url-validator.ts (redirect: "manual")',
				),
			);
		}

		for (const match of codeMask.matchAll(RAW_CTX_PAYLOAD_RE)) {
			const matchIndex = match.index ?? 0;
			violations.push(
				formatViolation(
					relPath,
					offsetToLine(content, matchIndex),
					"raw ctx.payload pass-through",
					"validate and normalize payload via a typed parser before use",
					"const payload = parseRequestPayload(ctx);",
				),
			);
		}
	}

	const { modules: newlyAddedModules, error: gitDiffError } = getNewlyAddedModules(rootDir, baseRef);
	if (gitDiffError) {
		violations.push(gitDiffError);
	}
	if (newlyAddedModules && newlyAddedModules.length > 0) {
		const workspacePackages = buildWorkspacePackageMap(rootDir);
		const runtimeCallers = collectRuntimeCallerFiles(rootDir).map((filePath) => {
			const relPath = toPosix(relative(rootDir, filePath));
			const content = readFileSync(filePath, "utf8");
			return {
				relPath,
				specifiers: extractRuntimeSpecifiers(relPath, content),
			};
		});

		for (const targetRelPath of newlyAddedModules) {
			const referenced = runtimeCallers.some(
				(caller) =>
					caller.relPath !== targetRelPath &&
					isModuleReferencedByCaller(caller.relPath, caller.specifiers, targetRelPath, workspacePackages),
			);
			if (!referenced) {
				violations.push(
					formatViolation(
						targetRelPath,
						1,
						"unreferenced new runtime module (dead or unit-test-only island)",
						"import and wire this module into a non-test runtime entrypoint or remove it",
						'apps/server/src/orchestrator.ts (import { ... } from "./checkpoint-utils.js")',
					),
				);
			}
		}
	}

	if (violations.length > 0) {
		console.error("[check:guards] Static guardrail violations found:");
		for (const v of violations) {
			console.error(`  - ${v}`);
		}
		process.exit(1);
	}

	console.log(`[check:guards] PASS: scanned ${files.length} source files with 0 violations.`);
}

main();
