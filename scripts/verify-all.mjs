import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const defaultRepoRoot = resolve(dirname(scriptPath), "..");

export const VERIFY_ALL_PHASES = Object.freeze([
	Object.freeze({
		id: "build-and-check",
		label: "Phase 1/4: Build + Static Checks (typecheck, lint, guardrails)",
		commands: Object.freeze([Object.freeze(["run", "build"]), Object.freeze(["run", "check"])]),
	}),
	Object.freeze({
		id: "unit-tests",
		label: "Phase 2/4: Full Unit & Integration Test Suite (Vitest)",
		commands: Object.freeze([Object.freeze(["test"])]),
	}),
	Object.freeze({
		id: "e2e-tests",
		label: "Phase 3/4: Full Playwright E2E Suite",
		commands: Object.freeze([Object.freeze(["run", "test:e2e"])]),
	}),
	Object.freeze({
		id: "coldstart",
		label: "Phase 4/4: Clean-Artifact Outside-Repo Coldstart Smoke",
		commands: Object.freeze([Object.freeze(["run", "verify:coldstart"])]),
	}),
]);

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

export function buildVerifyEnv(baseEnv = process.env) {
	const env = { ...baseEnv };
	if (!env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && existsSync("/usr/bin/google-chrome")) {
		env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = "/usr/bin/google-chrome";
	}
	return env;
}

export function runNpmPhaseCommand(args, { cwd = defaultRepoRoot, env = buildVerifyEnv() } = {}) {
	if (process.platform === "win32") {
		const winNpm = resolveWindowsNpmCmd();
		const comSpec = process.env.ComSpec || "cmd.exe";
		const commandLine = [quoteWindowsCmd(winNpm), ...args.map(quoteWindowsArg)].join(" ");
		return spawnSync(comSpec, ["/d", "/s", "/c", `"${commandLine}"`], {
			cwd,
			env,
			stdio: "inherit",
			windowsVerbatimArguments: true,
		});
	}
	return spawnSync("npm", args, {
		cwd,
		env,
		stdio: "inherit",
	});
}

export function runVerifyAll(options = {}) {
	const cwd = options.cwd ?? defaultRepoRoot;
	const env = options.env ?? buildVerifyEnv();
	const runCommand = options.runCommand ?? runNpmPhaseCommand;
	const phases = options.phases ?? VERIFY_ALL_PHASES;
	const log = options.log ?? ((msg) => console.log(msg));
	const errorLog = options.errorLog ?? ((msg) => console.error(msg));

	const completedPhases = [];
	const executedCommands = [];

	for (const phase of phases) {
		log(`\n=== [verify:all] ${phase.label} ===`);
		for (const args of phase.commands) {
			const cmdList = [...args];
			executedCommands.push({ phaseId: phase.id, args: cmdList });
			const res = runCommand(cmdList, { cwd, env });
			if (res?.error || res?.status !== 0) {
				const exitCode = typeof res?.status === "number" && res.status !== 0 ? res.status : 1;
				const detail = res?.error ? res.error.message : `exit code ${exitCode}`;
				errorLog(`[verify:all] FAILED at ${phase.id} (npm ${cmdList.join(" ")}): ${detail}`);
				return {
					ok: false,
					exitCode,
					failedPhase: phase.id,
					failedCommand: cmdList,
					completedPhases,
					executedCommands,
				};
			}
		}
		completedPhases.push(phase.id);
	}

	log(`\n[verify:all] PASS: all ${completedPhases.length} phases succeeded.`);
	return {
		ok: true,
		exitCode: 0,
		completedPhases,
		executedCommands,
	};
}

const isDirectExecution = process.argv[1] && resolve(process.argv[1]) === scriptPath;
if (isDirectExecution) {
	const result = runVerifyAll();
	process.exit(result.exitCode);
}
