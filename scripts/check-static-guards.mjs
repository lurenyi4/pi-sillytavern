import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs"]);
const SCAN_ROOTS = ["apps", "packages"];

// Allow explicit `as unknown` (which forces callers to validate before property access),
// while rejecting unvalidated casts like `(await res.json()) as Foo` or `res.json() as { ... }`.
const UNVALIDATED_JSON_CAST_RE = /\.json\s*\(\s*\)\s*\)?\s*as\s+(?!unknown\b)/g;
const REDIRECT_ERROR_RE = /\bredirect\s*:\s*["']error["']/g;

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
	const relPath = relative(repoRoot, filePath);
	const content = readFileSync(filePath, "utf8");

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
