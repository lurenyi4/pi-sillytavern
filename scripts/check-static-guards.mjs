import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs"]);
const SCAN_ROOTS = ["apps", "packages"];
const MAX_SOURCE_LINES = 500;

// Ratcheted allowlist ONLY for untouched legacy files that pre-date the <= 500 lines guard.
// All new source files and all `packages/ai-bridge/src/**` files MUST be strictly <= 500 lines.
const LEGACY_LINE_LIMITS = {
	"apps/server/src/compat-prompt-pipeline.ts": 555,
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
	"packages/prompt-engine/src/compiler.ts": 645,
	"packages/risu-compat/src/card-parser.ts": 820,
	"packages/risu-compat/src/cbs.ts": 1360,
	"packages/risu-compat/src/lua-engine.ts": 3510,
	"packages/risu-compat/src/preset-parser.ts": 625,
	"packages/risu-compat/src/regex-engine.ts": 775,
	"packages/risu-compat/src/trigger-engine.ts": 1035,
};

// Allow explicit `as unknown` (which forces callers to validate before property access),
// while rejecting unvalidated casts like `(await res.json()) as Foo` or `res.json() as { ... }`.
const UNVALIDATED_JSON_CAST_RE = /\.json\s*\(\s*\)\s*\)?\s*as\s+(?!unknown\b)/g;
const REDIRECT_ERROR_RE = /\bredirect\s*:\s*["']error["']/g;

function countLines(text) {
	if (!text) return 0;
	let lines = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) lines++;
	}
	return text.endsWith("\n") ? lines - 1 : lines;
}

function collectSourceFiles(dir, out = []) {
	for (const entry of readdirSync(dir)) {
		if (entry === "node_modules" || entry === "dist" || entry === "test" || entry === "tests") {
			continue;
		}
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			collectSourceFiles(full, out);
		} else if (SOURCE_EXTENSIONS.has(extname(entry))) {
			out.push(full);
		}
	}
	return out;
}

function lineNumberAt(text, index) {
	let line = 1;
	for (let i = 0; i < index; i++) {
		if (text.charCodeAt(i) === 10) line++;
	}
	return line;
}

const files = [];
for (const rootName of SCAN_ROOTS) {
	const rootDir = join(repoRoot, rootName);
	for (const pkgName of readdirSync(rootDir)) {
		const srcDir = join(rootDir, pkgName, "src");
		try {
			if (statSync(srcDir).isDirectory()) {
				collectSourceFiles(srcDir, files);
			}
		} catch {
			// Package has no src/ directory
		}
	}
}

const violations = [];

for (const filePath of files) {
	const relPath = relative(repoRoot, filePath).replaceAll("\\", "/");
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
			`${relPath}: ${lineCount} lines exceeds limit of ${allowedLines} lines (check:lines <= ${MAX_SOURCE_LINES}; split into focused modules).`,
		);
	}

	for (const match of content.matchAll(UNVALIDATED_JSON_CAST_RE)) {
		const line = lineNumberAt(content, match.index ?? 0);
		violations.push(
			`${relPath}:${line}: Unvalidated .json() type cast ("${match[0].trim()}"); parse as unknown and validate at runtime.`,
		);
	}

	for (const match of content.matchAll(REDIRECT_ERROR_RE)) {
		const line = lineNumberAt(content, match.index ?? 0);
		violations.push(
			`${relPath}:${line}: Forbidden \`redirect: "error"\` detected; use \`redirect: "manual"\` with explicit 3xx fail-closed handling (and createSsrfSafeFetch() for outbound requests).`,
		);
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
