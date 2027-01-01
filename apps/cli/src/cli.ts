#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPiLocalConfig } from "@pi-sillytavern/ai-bridge";
import { createServer } from "@pi-sillytavern/server";
import { runBenchCache } from "./bench-cache.ts";
import { runReplChat } from "./chat.ts";
import { inspectFile } from "./inspect.ts";

const HELP_TEXT = `pi-st — pi-sillytavern CLI

Usage:
  pi-st serve [--port 8080] [--host 127.0.0.1] [--data ./data]
  pi-st inspect <file>
  pi-st bench-cache --card <file> [--preset <file>] [--turns 5] [--provider faux|gemini|deepseek|<pi-provider>]
  pi-st chat [--card <file>] [--provider faux|gemini|deepseek|<pi-provider>] [--model <name>]
  pi-st --help
`;

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string> } {
	const positional: string[] = [];
	const flags: Record<string, string> = {};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			if (eq !== -1) {
				flags[arg.slice(2, eq)] = arg.slice(eq + 1);
			} else {
				const key = arg.slice(2);
				const next = args[i + 1];
				if (next !== undefined && !next.startsWith("--")) {
					flags[key] = next;
					i++;
				} else {
					flags[key] = "true";
				}
			}
		} else {
			positional.push(arg);
		}
	}

	return { positional, flags };
}

const BUILTIN_PROVIDERS = new Set(["faux", "gemini", "deepseek"]);

function validateProviderFlag(
	raw: string | undefined,
): { valid: true; provider?: string } | { valid: false; message: string } {
	if (raw === undefined) return { valid: true, provider: undefined };
	const trimmed = raw.trim();
	if (!trimmed) {
		return {
			valid: false,
			message: 'Unknown provider "". Expected one of: faux, gemini, deepseek (or a local Pi provider)',
		};
	}
	if (BUILTIN_PROVIDERS.has(trimmed)) {
		return { valid: true, provider: trimmed };
	}
	const piConfig = loadPiLocalConfig();
	const lower = trimmed.toLowerCase();
	const match = Object.values(piConfig.providers).find(
		(p) => (p.id === trimmed || p.id.toLowerCase() === lower) && (p.fromPiLocal || p.configured),
	);
	if (match) {
		return { valid: true, provider: match.id };
	}
	return {
		valid: false,
		message: `Unknown provider "${trimmed}". Expected one of: faux, gemini, deepseek (or a configured local Pi provider)`,
	};
}

export async function runCli(
	argv: string[],
	io: { write: (text: string) => void; error: (text: string) => void } = {
		write: (t) => process.stdout.write(`${t}\n`),
		error: (t) => process.stderr.write(`${t}\n`),
	},
): Promise<number> {
	const [command, ...rest] = argv;

	if (!command || command === "--help" || command === "-h" || command === "help") {
		io.write(HELP_TEXT);
		return 0;
	}

	const { positional, flags } = parseFlags(rest);

	if (command === "serve") {
		const port = flags.port ? Number(flags.port) : 8080;
		const host = flags.host ?? "127.0.0.1";
		const dataDir = flags.data ?? "./data";
		const server = createServer({ port, host, dataDir });
		const info = await server.start();
		io.write(`pi-sillytavern running at ${info.url} (data: ${server.store.dataDir})`);

		await new Promise<void>((resolve) => {
			const shutdown = async () => {
				await server.stop();
				resolve();
			};
			process.once("SIGINT", () => void shutdown());
			process.once("SIGTERM", () => void shutdown());
		});
		return 0;
	}

	if (command === "inspect") {
		const targetFile = positional[0] ?? flags.file;
		if (!targetFile) {
			io.error("Usage: pi-st inspect <file>");
			return 1;
		}
		const summary = await inspectFile(targetFile);
		io.write(summary.report);
		return 0;
	}

	if (command === "bench-cache") {
		const cardPath = flags.card ?? positional[0];
		if (!cardPath) {
			io.error(
				"Usage: pi-st bench-cache --card <file> [--preset <file>] [--turns 5] [--provider faux|gemini|deepseek]",
			);
			return 1;
		}
		const validated = validateProviderFlag(flags.provider);
		if (!validated.valid) {
			io.error(validated.message);
			return 1;
		}
		const turns = flags.turns ? Number.parseInt(flags.turns, 10) : 5;
		const result = await runBenchCache({
			cardPath,
			presetPath: flags.preset,
			turns,
			provider: validated.provider,
			model: flags.model,
		});
		io.write(result.report);
		return 0;
	}

	if (command === "chat") {
		const validated = validateProviderFlag(flags.provider);
		if (!validated.valid) {
			io.error(validated.message);
			return 1;
		}
		await runReplChat({
			cardPath: flags.card ?? positional[0],
			provider: validated.provider,
			model: flags.model,
		});
		return 0;
	}

	io.error(`Unknown command: "${command}"\n\n${HELP_TEXT}`);
	return 1;
}

function isMainEntry(): boolean {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMainEntry()) {
	runCli(process.argv.slice(2))
		.then((code) => {
			if (code !== 0) process.exit(code);
		})
		.catch((err) => {
			process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
			process.exit(1);
		});
}
