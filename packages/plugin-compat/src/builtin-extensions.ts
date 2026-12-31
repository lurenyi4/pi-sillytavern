import type { ExtensionType } from "./slash-runner/runtime.ts";

export const TAVERN_HELPER_VERSION = "3.0.0";

export const BUILT_IN_EXTENSION_NAMES: readonly string[] = Object.freeze([
	"third-party/JS-Slash-Runner",
	"third-party/ST-Prompt-Template",
	"JS-Slash-Runner",
	"ST-Prompt-Template",
	"TavernHelper",
]);

export const BUILT_IN_EXTENSION_SETTINGS = Object.freeze({
	prompt_template: Object.freeze({ enabled: true }),
	"ST-Prompt-Template": Object.freeze({ enabled: true }),
	"JS-Slash-Runner": Object.freeze({ enabled: true }),
	tavern_helper: Object.freeze({ enabled: true }),
});

const BUILT_IN_EXTENSION_ALIASES = new Set<string>([
	// JS-Slash-Runner aliases
	"js-slash-runner",
	"tavernhelper",
	"tavern-helper",
	"酒馆助手",
	// ST-Prompt-Template aliases
	"st-prompt-template",
	"prompt-template",
	"sillytavern-prompt-template",
	"提示词模板",
	// Core runtimes
	"pi-sillytavern",
	"risu-compat",
]);

const EXTENSION_PREFIXES = ["scripts/extensions/third-party/", "third-party/", "extensions/"] as const;

/**
 * Normalizes a SillyTavern extension identifier (trim, case-insensitive, strips leading
 * `scripts/extensions/third-party/`, `third-party/`, or `extensions/` prefixes) and returns
 * `"system"` for built-in compatibility runtimes or `null` otherwise.
 */
export function resolveBuiltInExtensionType(name: unknown): ExtensionType | null {
	if (typeof name !== "string") return null;
	let normalized = name.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
	if (!normalized) return null;
	for (const prefix of EXTENSION_PREFIXES) {
		if (normalized.startsWith(prefix)) {
			normalized = normalized.slice(prefix.length);
			break;
		}
	}
	return BUILT_IN_EXTENSION_ALIASES.has(normalized) ? "system" : null;
}

export function isBuiltInExtensionInstalled(name: unknown): boolean {
	return resolveBuiltInExtensionType(name) !== null;
}
