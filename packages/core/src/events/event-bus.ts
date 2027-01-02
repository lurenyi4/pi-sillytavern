import type { ChatMessage, ScopedVariables, VariableMap, VariableScope } from "../types.ts";

export interface BeforePromptBuildPayload {
	sessionId: string;
	userInput?: string;
	variables: ScopedVariables;
	/** Plugins may append extra volatile injections into Tier 2. */
	dynamicInjections: Array<{ role?: "system" | "user" | "assistant"; content: string; source?: string }>;
	cancel?: boolean;
}

export interface AfterPromptBuildPayload {
	sessionId: string;
	stablePrefixHash: string;
	totalEstimatedTokens: number;
	cacheablePrefixTokens: number;
	warnings: string[];
}

export interface GenerationStartedPayload {
	sessionId: string;
	provider: string;
	model: string;
	timestamp: number;
}

export interface GenerationChunkPayload {
	sessionId: string;
	kind: "text" | "reasoning";
	delta: string;
	accumulatedLength: number;
}

export interface GenerationEndedPayload {
	sessionId: string;
	provider: string;
	model: string;
	content: string;
	reasoning?: string;
	finishReason?: string;
	usage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens?: number;
		cacheWriteTokens: number;
		cacheHitRate?: number;
	};
}

export interface MessageReceivedPayload {
	sessionId: string;
	message: ChatMessage;
}

export interface MessageRenderedPayload {
	sessionId: string;
	messageId: string;
	renderedContent: string;
}

export interface VariablesUpdatedPayload {
	sessionId?: string;
	scope: VariableScope;
	patch: VariableMap;
	variables: ScopedVariables;
}

export interface PromptTemplatePrepareContextPayload {
	sessionId?: string;
	runType: string;
	isVisual: boolean;
	isDryRun: boolean;
	variables: ScopedVariables;
	globals: Record<string, unknown>;
}

export interface PromptTemplateEvalPayload {
	sessionId?: string;
	label: string;
	stage: "generate" | "render";
	content: string;
}

export interface MessageMutatedPayload {
	sessionId: string;
	messageId?: string;
	messageIndex?: number;
}

export interface CoreEventMap {
	BEFORE_PROMPT_BUILD: BeforePromptBuildPayload;
	AFTER_PROMPT_BUILD: AfterPromptBuildPayload;
	GENERATION_STARTED: GenerationStartedPayload;
	GENERATION_CHUNK: GenerationChunkPayload;
	GENERATION_ENDED: GenerationEndedPayload;
	MESSAGE_RECEIVED: MessageReceivedPayload;
	MESSAGE_RENDERED: MessageRenderedPayload;
	MESSAGE_EDITED: MessageMutatedPayload;
	MESSAGE_DELETED: MessageMutatedPayload;
	MESSAGE_SWIPED: MessageMutatedPayload;
	VARIABLES_UPDATED: VariablesUpdatedPayload;
	PROMPT_TEMPLATE_PREPARE_CONTEXT: PromptTemplatePrepareContextPayload;
	PROMPT_TEMPLATE_BEFORE_EVAL: PromptTemplateEvalPayload;
	PROMPT_TEMPLATE_AFTER_EVAL: PromptTemplateEvalPayload;
}

export type CoreEventName = keyof CoreEventMap;

export type EventHandler<T> = (payload: T) => void | Promise<void>;

interface RegisteredListener<T> {
	handler: EventHandler<T>;
	priority: number;
	once: boolean;
}

export interface OnOptions {
	/** Higher priority listeners execute first. Default: 0. */
	priority?: number;
}

/**
 * Typed async lifecycle EventBus so plugins (`ST-Prompt-Template`, `JS-Slash-Runner`, etc.)
 * can hook cleanly into prompt compilation, generation streaming, rendering, and variable updates.
 */
export class EventBus<TEvents extends { [K in keyof TEvents]: unknown } = CoreEventMap> {
	private readonly listeners = new Map<keyof TEvents, RegisteredListener<any>[]>();

	on<K extends keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>, options?: OnOptions): () => void {
		return this.addListener(event, handler, options?.priority ?? 0, false);
	}

	once<K extends keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>, options?: OnOptions): () => void {
		return this.addListener(event, handler, options?.priority ?? 0, true);
	}

	off<K extends keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>): void {
		const list = this.listeners.get(event);
		if (!list) return;
		const filtered = list.filter((entry) => entry.handler !== handler);
		if (filtered.length === 0) {
			this.listeners.delete(event);
		} else {
			this.listeners.set(event, filtered);
		}
	}

	/**
	 * Sequentially invokes all listeners in descending priority order,
	 * returning the (potentially mutated) payload.
	 */
	async emit<K extends keyof TEvents>(event: K, payload: TEvents[K]): Promise<TEvents[K]> {
		const list = this.listeners.get(event);
		if (!list || list.length === 0) {
			return payload;
		}

		// Snapshot so listeners removing themselves during emit don't skip siblings.
		const snapshot = [...list];
		for (const entry of snapshot) {
			if (entry.once) {
				this.off(event, entry.handler);
			}
			await entry.handler(payload);
		}
		return payload;
	}

	listenerCount<K extends keyof TEvents>(event?: K): number {
		if (event !== undefined) {
			return this.listeners.get(event)?.length ?? 0;
		}
		let total = 0;
		for (const list of this.listeners.values()) {
			total += list.length;
		}
		return total;
	}

	clear<K extends keyof TEvents>(event?: K): void {
		if (event !== undefined) {
			this.listeners.delete(event);
		} else {
			this.listeners.clear();
		}
	}

	private addListener<K extends keyof TEvents>(
		event: K,
		handler: EventHandler<TEvents[K]>,
		priority: number,
		once: boolean,
	): () => void {
		const list = this.listeners.get(event) ?? [];
		list.push({ handler, priority, once });
		list.sort((a, b) => b.priority - a.priority);
		this.listeners.set(event, list);
		return () => this.off(event, handler);
	}
}
