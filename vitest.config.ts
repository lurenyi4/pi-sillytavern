import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@pi-sillytavern/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
			"@pi-sillytavern/prompt-engine": fileURLToPath(new URL("./packages/prompt-engine/src/index.ts", import.meta.url)),
			"@pi-sillytavern/ai-bridge": fileURLToPath(new URL("./packages/ai-bridge/src/index.ts", import.meta.url)),
			"@pi-sillytavern/risu-compat": fileURLToPath(new URL("./packages/risu-compat/src/index.ts", import.meta.url)),
			"@pi-sillytavern/plugin-compat": fileURLToPath(new URL("./packages/plugin-compat/src/index.ts", import.meta.url)),
			"@pi-sillytavern/server": fileURLToPath(new URL("./apps/server/src/index.ts", import.meta.url)),
			"@pi-sillytavern/cli": fileURLToPath(new URL("./apps/cli/src/index.ts", import.meta.url)),
		},
	},
	test: {
		environment: "node",
		include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
		reporters: process.env.GITHUB_ACTIONS ? ["default", "github-actions"] : ["default"],
	},
});
