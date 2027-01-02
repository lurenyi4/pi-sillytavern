import { spawnSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const hookPath = join(repoRoot, ".githooks", "pre-push");

if (!existsSync(hookPath)) {
	console.error(`[hooks:install] Missing hook script at ${hookPath}`);
	process.exit(1);
}

if (process.platform !== "win32") {
	chmodSync(hookPath, 0o755);
}

const result = spawnSync("git", ["config", "core.hooksPath", ".githooks"], {
	cwd: repoRoot,
	encoding: "utf8",
	stdio: ["ignore", "pipe", "pipe"],
});

if (result.error) {
	console.error(`[hooks:install] Failed to run git config: ${result.error.message}`);
	process.exit(1);
}

if (result.status !== 0) {
	console.error(
		`[hooks:install] git config core.hooksPath .githooks failed (exit ${result.status}): ${result.stderr.trim()}`,
	);
	process.exit(1);
}

console.log("[hooks:install] Configured git core.hooksPath=.githooks and verified .githooks/pre-push.");
