/**
 * Shared GitHub Copilot dynamic header helpers matching `@mariozechner/pi-ai`'s
 * `github-copilot-headers.js`.
 */

export function isGithubCopilotProvider(providerName: string | undefined): boolean {
	return (providerName ?? "").trim().toLowerCase() === "github-copilot";
}

/**
 * Infers Copilot `X-Initiator` header (`"user"` vs `"agent"`) from the last message role.
 */
export function inferGithubCopilotInitiator(messages: ReadonlyArray<{ role: string }>): "user" | "agent" {
	const last = messages[messages.length - 1];
	return last && last.role !== "user" ? "agent" : "user";
}

/**
 * Applies default GitHub Copilot dynamic headers (`X-Initiator` and `Openai-Intent`)
 * without clobbering any explicit caller-supplied header overrides (case-insensitive).
 */
export function applyGithubCopilotHeaders(
	headers: Record<string, string>,
	messages: ReadonlyArray<{ role: string }>,
): void {
	const lowerKeys = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
	if (!lowerKeys.has("x-initiator")) {
		headers["X-Initiator"] = inferGithubCopilotInitiator(messages);
	}
	if (!lowerKeys.has("openai-intent")) {
		headers["Openai-Intent"] = "conversation-edits";
	}
}
