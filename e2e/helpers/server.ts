import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FauxProvider, type FauxResponseStep } from "@pi-sillytavern/ai-bridge";
import { createServer, type PiSillyTavernServer } from "@pi-sillytavern/server";

const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));
export const FIXTURE_ASSETS_DIR = resolve(HELPERS_DIR, "../fixtures/assets");

export function fixtureAssetPath(filename: string): string {
	return join(FIXTURE_ASSETS_DIR, filename);
}

export interface IsolatedServerHandle {
	readonly server: PiSillyTavernServer;
	readonly fauxProvider: FauxProvider;
	readonly baseUrl: string;
	readonly dataDir: string;
	cleanup(): Promise<void>;
}

export interface StartIsolatedServerOptions {
	responses?: FauxResponseStep[];
	defaultChunkSize?: number;
	piAgentDir?: string;
}

const DEFAULT_FAUX_RESPONSES: FauxResponseStep[] = [
	(req, idx) => {
		const isSettlement = req.compiledPrompt.allMessages.some((m) => m.source === "settlement.system");
		if (isSettlement) {
			return {
				content: JSON.stringify({
					mvuUpdates: { last_settled_turn: idx + 1 },
					suggestedOptions: ["Continue the scene", "Inspect the archival console", "Ask a follow-up question"],
				}),
			};
		}
		return {
			reasoning: `Analyzing turn #${idx + 1} with stable Tier 0 prefix.`,
			content: `Archival response #${idx + 1}: telemetry nominal and prefix preserved.`,
		};
	},
];

/**
 * Boots a real isolated `pi-sillytavern` HTTP + SSE server bound to an ephemeral
 * loopback port with a fresh temporary data directory so E2E tests are 100%
 * deterministic and parallel-safe.
 */
export async function startIsolatedServer(options: StartIsolatedServerOptions = {}): Promise<IsolatedServerHandle> {
	const dataDir = await mkdtemp(join(tmpdir(), "pi-st-e2e-"));
	const fauxProvider = new FauxProvider({
		defaultChunkSize: options.defaultChunkSize ?? 16,
		responses: options.responses ?? DEFAULT_FAUX_RESPONSES,
	});

	const server = createServer({
		port: 0,
		host: "127.0.0.1",
		dataDir,
		fauxProvider,
		...(options.piAgentDir ? { piAgentDir: options.piAgentDir } : {}),
	});

	const { url: baseUrl } = await server.start();

	return {
		server,
		fauxProvider,
		baseUrl,
		dataDir,
		async cleanup(): Promise<void> {
			server.httpServer.closeAllConnections();
			await server.stop();
			await rm(dataDir, { recursive: true, force: true });
		},
	};
}
