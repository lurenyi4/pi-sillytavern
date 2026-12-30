import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(scriptDir, "..");
const webDir = resolve(serverDir, "../web");
const webPublicDir = join(webDir, "public");
const webDistDir = join(webDir, "dist");

if (!existsSync(join(webPublicDir, "index.html"))) {
	throw new Error(`Missing web static assets at ${webPublicDir}.`);
}
if (!existsSync(join(webDistDir, "app.js"))) {
	throw new Error(
		`Missing compiled web assets at ${webDistDir}. Run "npm run build --workspace=@pi-sillytavern/web" first.`,
	);
}

const targetWebDir = join(serverDir, "dist", "web");
rmSync(targetWebDir, { recursive: true, force: true });
mkdirSync(targetWebDir, { recursive: true });
cpSync(webPublicDir, join(targetWebDir, "public"), { recursive: true });
cpSync(webDistDir, join(targetWebDir, "dist"), { recursive: true });
