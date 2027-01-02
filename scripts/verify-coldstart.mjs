import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

const PUBLISHABLE_PACKAGES = [
	"packages/core",
	"packages/prompt-engine",
	"packages/ai-bridge",
	"packages/risu-compat",
	"packages/plugin-compat",
	"apps/server",
	"apps/cli",
];

let cachedWinNpmCmd = null;

function resolveWindowsNpmCmd() {
	if (cachedWinNpmCmd) return cachedWinNpmCmd;
	const res = spawnSync("where", ["npm.cmd"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (!res.error && res.status === 0 && res.stdout) {
		const match = res.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line.length > 0 && /\.(cmd|bat)$/i.test(line));
		if (match) {
			cachedWinNpmCmd = match;
			return cachedWinNpmCmd;
		}
	}
	cachedWinNpmCmd = "npm.cmd";
	return cachedWinNpmCmd;
}

function quoteWindowsArg(arg) {
	if (arg.length === 0) return '""';
	if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function quoteWindowsCmd(cmd) {
	if (!/[\\/\s"&|<>^()%!]/.test(cmd)) return cmd;
	return `"${cmd.replace(/"/g, '""')}"`;
}

function runNpm(args, cwd) {
	let result;
	let displayCmd;
	if (process.platform === "win32") {
		const winNpm = resolveWindowsNpmCmd();
		const comSpec = process.env.ComSpec || "cmd.exe";
		const commandLine = [quoteWindowsCmd(winNpm), ...args.map(quoteWindowsArg)].join(" ");
		displayCmd = `${winNpm} ${args.join(" ")}`;
		result = spawnSync(comSpec, ["/d", "/s", "/c", `"${commandLine}"`], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			windowsVerbatimArguments: true,
		});
	} else {
		displayCmd = `npm ${args.join(" ")}`;
		result = spawnSync("npm", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	}
	if (result.error) {
		throw result.error;
	}
	if (result.status !== 0) {
		throw new Error(
			`Command failed: ${displayCmd} (cwd=${cwd}, exit=${result.status})\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
		);
	}
	return result.stdout.trim();
}

function getFreePort() {
	return new Promise((resolvePort, rejectPort) => {
		const srv = createServer();
		srv.unref();
		srv.on("error", rejectPort);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			if (!addr || typeof addr === "string") {
				srv.close(() => rejectPort(new Error("Failed to acquire ephemeral TCP port")));
				return;
			}
			const { port } = addr;
			srv.close((err) => {
				if (err) rejectPort(err);
				else resolvePort(port);
			});
		});
	});
}

async function waitForHealth(baseUrl, child, getLogs, timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(`pi-st serve exited prematurely with code ${child.exitCode}.\n${getLogs()}`);
		}
		try {
			const res = await fetch(`${baseUrl}/api/health`);
			if (res.ok) {
				return;
			}
			lastError = new Error(`GET /api/health returned HTTP ${res.status}`);
		} catch (err) {
			lastError = err;
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(
		`Timed out waiting for pi-st serve at ${baseUrl}/api/health (${lastError instanceof Error ? lastError.message : String(lastError)}).\n${getLogs()}`,
	);
}

function terminateChild(child, force = false) {
	if (!child || child.exitCode !== null) return;
	if (process.platform === "win32") {
		child.kill();
	} else {
		child.kill(force ? "SIGKILL" : "SIGTERM");
	}
}

async function stopChild(child) {
	if (!child || child.exitCode !== null) return;
	await new Promise((resolveStop) => {
		const timer = setTimeout(() => {
			terminateChild(child, true);
			resolveStop();
		}, 4000);
		child.once("exit", () => {
			clearTimeout(timer);
			resolveStop();
		});
		terminateChild(child, false);
	});
}

async function main() {
	const customRoot = process.env.STITCH_ISOLATED_DIR?.trim();
	let workDir;
	let cleanupWorkDir = true;

	if (customRoot) {
		const resolvedCustom = resolve(customRoot);
		mkdirSync(resolvedCustom, { recursive: true });
		workDir = mkdtempSync(join(resolvedCustom, "pi-st-coldstart-"));
	} else {
		workDir = mkdtempSync(join(tmpdir(), "pi-st-coldstart-"));
	}

	const tarballsDir = join(workDir, "tarballs");
	const projectDir = join(workDir, "isolated-project");
	const dataDir = join(workDir, "data");

	let serverChild = null;
	const onSignal = () => {
		terminateChild(serverChild, false);
		if (cleanupWorkDir) {
			rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
		process.exit(1);
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);

	try {
		mkdirSync(tarballsDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });

		// Validate static guardrails before packing/installing isolated artifacts
		console.log("[verify:coldstart] Running static guardrails check...");
		const guardResult = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-static-guards.mjs")], {
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (guardResult.error) {
			throw guardResult.error;
		}
		if (guardResult.status !== 0) {
			throw new Error(
				`Static guardrails check failed (exit=${guardResult.status})\nSTDOUT:\n${guardResult.stdout}\nSTDERR:\n${guardResult.stderr}`,
			);
		}

		// Always build workspace packages so cold-start packaging verifies the current working tree
		// (an explicit --skip-build flag is supported for manual debugging only).
		const skipBuild = process.argv.includes("--skip-build");
		if (!skipBuild) {
			console.log("[verify:coldstart] Building workspace packages...");
			runNpm(["run", "build"], repoRoot);
		}

		// 1. Pack all 7 publishable packages outside the repo
		const packedTarballs = [];
		for (const pkgRelPath of PUBLISHABLE_PACKAGES) {
			const pkgDir = join(repoRoot, pkgRelPath);
			console.log(`[verify:coldstart] Packing ${pkgRelPath}...`);
			const out = runNpm(["pack", "--silent", "--pack-destination", tarballsDir], pkgDir);
			const lines = out
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean);
			const tgzName = lines[lines.length - 1];
			if (!tgzName || !tgzName.endsWith(".tgz")) {
				throw new Error(`Unexpected npm pack output for ${pkgRelPath}: ${out}`);
			}
			const tgzPath = join(tarballsDir, tgzName);
			if (!existsSync(tgzPath)) {
				throw new Error(`Expected packed tarball not found at ${tgzPath}`);
			}
			packedTarballs.push(tgzPath);
		}

		// 2. Install all packed tarballs into an isolated clean temp project outside the monorepo
		console.log(`[verify:coldstart] Installing ${packedTarballs.length} tarballs into ${projectDir}...`);
		runNpm(["init", "-y"], projectDir);
		runNpm(["install", "--no-audit", "--no-fund", ...packedTarballs], projectDir);

		const cliBinPath = join(projectDir, "node_modules", "@pi-sillytavern", "cli", "dist", "cli.js");
		if (!existsSync(cliBinPath)) {
			throw new Error(`Installed pi-st CLI entrypoint not found at ${cliBinPath}`);
		}

		// 3. Launch `pi-st serve` on a free localhost port with an isolated temp --data directory
		const port = await getFreePort();
		const baseUrl = `http://127.0.0.1:${port}`;
		let stdoutBuf = "";
		let stderrBuf = "";
		const getLogs = () => `STDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`;

		console.log(`[verify:coldstart] Launching pi-st serve at ${baseUrl} (dataDir=${dataDir})...`);
		serverChild = spawn(process.execPath, [cliBinPath, "serve", "--host", "127.0.0.1", "--port", String(port), "--data", dataDir], {
			cwd: projectDir,
			env: { ...process.env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		serverChild.stdout.setEncoding("utf8");
		serverChild.stderr.setEncoding("utf8");
		serverChild.stdout.on("data", (chunk) => {
			stdoutBuf += chunk;
		});
		serverChild.stderr.on("data", (chunk) => {
			stderrBuf += chunk;
		});

		await waitForHealth(baseUrl, serverChild, getLogs);

		// 4. Verify HTTP endpoints and zero MODULE_NOT_FOUND errors
		const indexRes = await fetch(`${baseUrl}/`);
		if (indexRes.status !== 200) {
			throw new Error(`Expected GET / to return 200, got ${indexRes.status}.\n${getLogs()}`);
		}
		const indexHtml = await indexRes.text();
		if (!indexHtml.includes("<title>pi-sillytavern")) {
			throw new Error(`GET / HTML missing "<title>pi-sillytavern".\n${getLogs()}`);
		}

		const cssRes = await fetch(`${baseUrl}/styles.css`);
		if (cssRes.status !== 200) {
			throw new Error(`Expected GET /styles.css to return 200, got ${cssRes.status}.\n${getLogs()}`);
		}
		await cssRes.text();

		const appJsRes = await fetch(`${baseUrl}/app.js`);
		if (appJsRes.status !== 200) {
			throw new Error(`Expected GET /app.js to return 200, got ${appJsRes.status}.\n${getLogs()}`);
		}
		await appJsRes.text();

		for (const vendorPath of ["/vendor/vue.global.prod.js", "/vendor/lodash.min.js"]) {
			const vendorRes = await fetch(`${baseUrl}${vendorPath}`);
			if (vendorRes.status !== 200) {
				throw new Error(`Expected GET ${vendorPath} to return 200, got ${vendorRes.status}.\n${getLogs()}`);
			}
			const vendorBody = await vendorRes.text();
			if (vendorBody.length === 0) {
				throw new Error(`Expected GET ${vendorPath} to return non-empty JS body.\n${getLogs()}`);
			}
		}

		const healthRes = await fetch(`${baseUrl}/api/health`);
		if (healthRes.status !== 200) {
			throw new Error(`Expected GET /api/health to return 200, got ${healthRes.status}.\n${getLogs()}`);
		}
		const healthRaw = await healthRes.text();
		if (!healthRaw.includes('"status":"ok"')) {
			throw new Error(`GET /api/health body missing '"status":"ok"': ${healthRaw}.\n${getLogs()}`);
		}

		const combinedLogs = `${stdoutBuf}\n${stderrBuf}`;
		if (combinedLogs.includes("MODULE_NOT_FOUND")) {
			throw new Error(`Detected MODULE_NOT_FOUND error during cold-start verification.\n${getLogs()}`);
		}

		console.log(
			`[verify:coldstart] PASS: packed ${packedTarballs.length} packages, installed in isolation, and verified /, /styles.css, /app.js, /api/health (200 OK).`,
		);
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await stopChild(serverChild);
		if (cleanupWorkDir) {
			rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}
}

main().catch((err) => {
	console.error("[verify:coldstart] FAIL:", err instanceof Error ? err.message : err);
	process.exit(1);
});
