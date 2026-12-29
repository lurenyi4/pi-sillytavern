import type { GenerateRequest, GenerateResult, LLMProvider, StreamEvent } from "./types.ts";

/**
 * Unified Pi-AI style client facade managing registered LLM providers
 * (`gemini`, `deepseek`, `openai`, `faux`, etc.).
 */
export class AIBridgeClient {
	private readonly providers = new Map<string, LLMProvider>();

	constructor(initialProviders: readonly LLMProvider[] = []) {
		for (const provider of initialProviders) {
			this.register(provider);
		}
	}

	register(provider: LLMProvider): this {
		this.providers.set(provider.name, provider);
		return this;
	}

	unregister(name: string): boolean {
		return this.providers.delete(name);
	}

	getProvider(name: string): LLMProvider {
		const provider = this.providers.get(name);
		if (!provider) {
			throw new Error(`Provider "${name}" is not registered in AIBridgeClient`);
		}
		return provider;
	}

	listProviders(): string[] {
		return [...this.providers.keys()].sort();
	}

	stream(providerName: string, request: GenerateRequest): AsyncGenerator<StreamEvent, void, unknown> {
		return this.getProvider(providerName).stream(request);
	}

	complete(providerName: string, request: GenerateRequest): Promise<GenerateResult> {
		return this.getProvider(providerName).complete(request);
	}
}
