import { createServer } from "./server.ts";

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "127.0.0.1";
const dataDir = process.env.PI_ST_DATA_DIR ?? "./data";

process.on("unhandledRejection", (reason) => {
	console.error("[pi-sillytavern] Unhandled promise rejection:", reason);
});

const server = createServer({ port, host, dataDir });
const info = await server.start();
console.log(`pi-sillytavern server listening at ${info.url} (dataDir: ${server.store.dataDir})`);

const shutdown = async () => {
	await server.stop();
	process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
