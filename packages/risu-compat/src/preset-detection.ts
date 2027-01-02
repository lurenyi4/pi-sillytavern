export function stripUtf8Bom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Checks strong SillyTavern preset markers that uniquely identify a SillyTavern
 * OpenAI/Chat Completion or Text Completion preset object.
 */
export function isStrongSillyTavernPresetObject(raw: Record<string, unknown>): boolean {
	return (
		Array.isArray(raw.prompts) ||
		Array.isArray(raw.prompt_order) ||
		raw.openai_max_context !== undefined ||
		raw.openai_max_tokens !== undefined ||
		typeof raw.max_context === "number" ||
		typeof raw.chat_completion_source === "string" ||
		typeof raw.sysprompt === "string" ||
		typeof raw.temp === "number" ||
		typeof raw.system_prompt === "string" ||
		(typeof raw.instruct === "object" && raw.instruct !== null && !Array.isArray(raw.instruct))
	);
}

/**
 * Checks RisuAI-specific preset fields or legacy scaled RisuAI temperature (`> 5`, e.g. `85` = `0.85`).
 */
export function isRisuPresetObject(raw: Record<string, unknown>): boolean {
	return (
		Array.isArray(raw.promptTemplate) ||
		typeof raw.mainPrompt === "string" ||
		typeof raw.jailbreak === "string" ||
		typeof raw.globalNote === "string" ||
		typeof raw.maxResponse === "number" ||
		typeof raw.maxContext === "number" ||
		typeof raw.frequencyPenalty === "number" ||
		typeof raw.presencePenalty === "number" ||
		typeof raw.aiModel === "string" ||
		typeof raw.subModel === "string" ||
		Array.isArray(raw.formatingOrder) ||
		(typeof raw.temperature === "number" && raw.temperature > 5)
	);
}

/**
 * Checks weak sampling-only SillyTavern preset objects (`temperature <= 5` paired with `top_p` or `top_k`).
 */
export function isWeakSamplingSillyTavernPresetObject(raw: Record<string, unknown>): boolean {
	return (
		typeof raw.temperature === "number" &&
		raw.temperature <= 5 &&
		(typeof raw.top_p === "number" || typeof raw.top_k === "number")
	);
}

/**
 * Shared preset JSON object detector for importers and CLI inspection.
 * Matches native `promptBlocks`, strong SillyTavern presets, RisuAI JSON presets,
 * and weak sampling-only SillyTavern presets.
 */
export function isPresetJsonObject(raw: Record<string, unknown>): boolean {
	return (
		Array.isArray(raw.promptBlocks) ||
		isStrongSillyTavernPresetObject(raw) ||
		isRisuPresetObject(raw) ||
		isWeakSamplingSillyTavernPresetObject(raw)
	);
}
