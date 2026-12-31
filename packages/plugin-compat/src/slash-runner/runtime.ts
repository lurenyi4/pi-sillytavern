import {
	type CharacterCard,
	type ChatMessage,
	type ChatSession,
	createScopedVariables,
	EventBus,
	type Lorebook,
	type MessageRole,
	type Preset,
	type RegexScript,
	type ScopedVariables,
} from "@pi-sillytavern/core";
import type { PromptTier } from "@pi-sillytavern/prompt-engine";

export interface ScriptButton {
	name: string;
	visible: boolean;
	[key: string]: unknown;
}

export type AudioChannel = "bgm" | "ambient";

export interface AudioTrack {
	url: string;
	name?: string;
}

export interface AudioSettings {
	enabled: boolean;
	mode: "repeat" | "random" | "single" | "stop";
	volume: number;
}

export type ExtensionType = "system" | "local" | "global";

export interface WorkerHandle {
	id: string;
	terminated: boolean;
}

export class NotSupportedError extends Error {
	readonly code = "NOT_SUPPORTED" as const;

	constructor(message: string) {
		super(message);
		this.name = "NotSupportedError";
	}
}

export interface TavernAudioHost {
	playAudio(
		type: AudioChannel,
		audio?: AudioTrack,
	): Promise<{ playing: boolean; current?: AudioTrack }> | { playing: boolean; current?: AudioTrack };
	pauseAudio(type: AudioChannel): { playing: boolean; current?: AudioTrack };
	stopAudio(type: AudioChannel): { playing: boolean; current?: AudioTrack };
	getAudioList(type: AudioChannel): AudioTrack[];
	insertAudioList(type: AudioChannel, list: AudioTrack[]): AudioTrack[];
	replaceAudioList(type: AudioChannel, list: AudioTrack[]): AudioTrack[];
	getAudioSettings(type: AudioChannel): AudioSettings;
	setAudioSettings(type: AudioChannel, settings: Partial<AudioSettings>): AudioSettings;
}

export interface TavernWorkerHost {
	createWorker(scriptOrUrl: string): WorkerHandle;
	postWorkerMessage(workerId: string, payload: unknown): Promise<{ delivered: boolean; workerId: string }>;
	terminateWorker(workerId: string): boolean;
}

export interface SlashRunnerPromptInjection {
	id: string;
	position: "in_chat" | "none" | "before_prompt" | "after_prompt" | string;
	depth: number;
	role: MessageRole;
	content: string;
	should_scan?: boolean;
	/** Defaults to Tier 2 volatile suffix to protect prefix caches. */
	tier: PromptTier;
}

export interface GenerateConfig {
	user_input?: string;
	should_stream?: boolean;
	should_silence?: boolean;
	image?: string | string[];
	injects?: Array<Partial<SlashRunnerPromptInjection> & { content: string }>;
	overrides?: Record<string, unknown>;
	max_chat_history?: number | "all";
	custom_api?: Record<string, unknown>;
}

export interface GenerateRawConfig {
	user_input?: string;
	ordered_prompts?: Array<string | { role: MessageRole; content: string }>;
	should_stream?: boolean;
	injects?: Array<Partial<SlashRunnerPromptInjection> & { content: string }>;
	overrides?: Record<string, unknown>;
	custom_api?: Record<string, unknown>;
}

export type HostGenerateCallback = (
	config: GenerateConfig | GenerateRawConfig,
	mode: "normal" | "raw",
) => Promise<string> | string;

/**
 * Runtime state adapter backing `TavernHelper` with `@pi-sillytavern/core` domain models.
 */
export interface TavernRuntimeHost {
	readonly eventBus: EventBus;
	userName: string;
	getSession(): ChatSession;
	getCharacter(name?: string): CharacterCard | undefined;
	getActiveCharacter(): CharacterCard | undefined;
	getPreset(name?: string): Preset | undefined;
	getPresetNames(): string[];
	getLorebooks(): Lorebook[];
	getLorebook(name: string): Lorebook | undefined;
	setLorebook(lorebook: Lorebook): void;
	deleteLorebook(name: string): boolean;
	getVariables(): ScopedVariables;
	getRegexScripts(): RegexScript[];
	setRegexScripts?(scripts: RegexScript[]): void;
	isCharacterRegexEnabled?(): boolean;
	getScriptButtons?(): ScriptButton[];
	setScriptButtons?(buttons: ScriptButton[]): void;
	getPromptInjections(): SlashRunnerPromptInjection[];
	upsertPromptInjections(injections: SlashRunnerPromptInjection[]): void;
	removePromptInjections(ids: string[]): void;
	generate?: HostGenerateCallback;
	scriptName?: string;
	scriptId?: string;
	iframeName?: string;
	getExtensionType?(name: string): ExtensionType | null;
	importRawCharacter?(name: string, content: string | Record<string, unknown>): Promise<CharacterCard | null>;
	audio?: TavernAudioHost;
	worker?: TavernWorkerHost;
	reloadIframe?(iframeName?: string): Promise<void> | void;
}

export interface InMemoryTavernHostOptions {
	session?: ChatSession;
	character?: CharacterCard;
	characters?: CharacterCard[];
	preset?: Preset;
	presets?: Preset[];
	lorebooks?: Lorebook[];
	variables?: Partial<ScopedVariables>;
	regexScripts?: RegexScript[];
	characterRegexEnabled?: boolean;
	scriptButtons?: ScriptButton[];
	eventBus?: EventBus;
	userName?: string;
	generate?: HostGenerateCallback;
}

/**
 * Headless in-memory implementation of `TavernRuntimeHost` for server/CLI/test usage.
 */
export class InMemoryTavernHost implements TavernRuntimeHost {
	readonly eventBus: EventBus;
	userName: string;
	iframeName?: string;
	generate?: HostGenerateCallback;
	audio?: TavernAudioHost;
	worker?: TavernWorkerHost;
	reloadIframe?: (iframeName?: string) => Promise<void> | void;

	private session: ChatSession;
	private readonly characters = new Map<string, CharacterCard>();
	private activeCharacterName?: string;
	private readonly presets = new Map<string, Preset>();
	private activePresetName?: string;
	private readonly lorebooks = new Map<string, Lorebook>();
	private variables: ScopedVariables;
	private regexScripts: RegexScript[];
	private readonly characterRegexEnabled: boolean;
	private scriptButtons: ScriptButton[];
	private readonly promptInjections = new Map<string, SlashRunnerPromptInjection>();

	constructor(options: InMemoryTavernHostOptions = {}) {
		this.eventBus = options.eventBus ?? new EventBus();
		this.userName = options.userName ?? "User";
		this.generate = options.generate;

		const now = Date.now();
		this.session = options.session ?? {
			id: "session-default",
			characterId: options.character?.id ?? "char-default",
			presetId: options.preset?.id,
			createdAt: now,
			updatedAt: now,
			messages: [],
			variables: {},
		};

		if (options.character) {
			this.characters.set(options.character.name, options.character);
			this.activeCharacterName = options.character.name;
			if (!options.lorebooks && options.character.characterBook) {
				this.lorebooks.set(options.character.characterBook.name, options.character.characterBook);
			}
		}
		if (options.characters) {
			for (const char of options.characters) {
				this.characters.set(char.name, char);
				if (!this.activeCharacterName) this.activeCharacterName = char.name;
			}
		}

		if (options.preset) {
			this.presets.set(options.preset.name, options.preset);
			this.activePresetName = options.preset.name;
		}
		if (options.presets) {
			for (const preset of options.presets) {
				this.presets.set(preset.name, preset);
				if (!this.activePresetName) this.activePresetName = preset.name;
			}
		}

		if (options.lorebooks) {
			for (const book of options.lorebooks) {
				this.lorebooks.set(book.name, book);
			}
		}

		this.variables = createScopedVariables({
			...options.variables,
			chat: { ...this.session.variables, ...(options.variables?.chat ?? {}) },
		});
		// Keep session.variables synchronized with variables.chat reference
		this.session.variables = this.variables.chat;

		this.regexScripts = [...(options.regexScripts ?? [])];
		this.characterRegexEnabled = options.characterRegexEnabled ?? true;
		this.scriptButtons = [...(options.scriptButtons ?? [])];
	}

	getSession(): ChatSession {
		return this.session;
	}

	/**
	 * Refreshes session, character, preset, lorebooks, variables, regex scripts, and callbacks
	 * from fresh storage snapshots while preserving stateful `scriptButtons` and `promptInjections`.
	 */
	syncContext(options: Omit<InMemoryTavernHostOptions, "eventBus" | "scriptButtons">): void {
		if (options.userName !== undefined) {
			this.userName = options.userName;
		}
		if (options.generate !== undefined) {
			this.generate = options.generate;
		}
		if (options.session) {
			this.session = options.session;
		}

		this.characters.clear();
		this.activeCharacterName = undefined;
		this.lorebooks.clear();

		if (options.character) {
			this.characters.set(options.character.name, options.character);
			this.activeCharacterName = options.character.name;
			if (!options.lorebooks && options.character.characterBook) {
				this.lorebooks.set(options.character.characterBook.name, options.character.characterBook);
			}
		}
		if (options.characters) {
			for (const char of options.characters) {
				this.characters.set(char.name, char);
				if (!this.activeCharacterName) this.activeCharacterName = char.name;
			}
		}

		this.presets.clear();
		this.activePresetName = undefined;
		if (options.preset) {
			this.presets.set(options.preset.name, options.preset);
			this.activePresetName = options.preset.name;
		}
		if (options.presets) {
			for (const preset of options.presets) {
				this.presets.set(preset.name, preset);
				if (!this.activePresetName) this.activePresetName = preset.name;
			}
		}

		if (options.lorebooks) {
			for (const book of options.lorebooks) {
				this.lorebooks.set(book.name, book);
			}
		}

		if (options.variables) {
			this.variables = createScopedVariables({
				...options.variables,
				chat: { ...this.session.variables, ...(options.variables.chat ?? {}) },
			});
			this.session.variables = this.variables.chat;
		}

		if (options.regexScripts) {
			this.regexScripts = [...options.regexScripts];
		}
	}

	getCharacter(name?: string): CharacterCard | undefined {
		if (!name || name === "current") {
			return this.getActiveCharacter();
		}
		return this.characters.get(name);
	}

	getActiveCharacter(): CharacterCard | undefined {
		if (!this.activeCharacterName) return undefined;
		return this.characters.get(this.activeCharacterName);
	}

	getPreset(name?: string): Preset | undefined {
		if (!name || name === "in_use") {
			return this.activePresetName ? this.presets.get(this.activePresetName) : undefined;
		}
		return this.presets.get(name);
	}

	getPresetNames(): string[] {
		return Array.from(this.presets.keys());
	}

	getLorebooks(): Lorebook[] {
		return Array.from(this.lorebooks.values());
	}

	getLorebook(name: string): Lorebook | undefined {
		const exact = this.lorebooks.get(name);
		if (exact) return exact;
		const trimmed = name.trim();
		const lower = trimmed.toLowerCase();
		for (const book of this.lorebooks.values()) {
			if (book.id === trimmed || book.name.trim().toLowerCase() === lower) {
				return book;
			}
		}
		return undefined;
	}

	setLorebook(lorebook: Lorebook): void {
		// Remove any existing entry with the same ID if renamed
		for (const [key, existing] of this.lorebooks.entries()) {
			if (existing.id === lorebook.id && key !== lorebook.name) {
				this.lorebooks.delete(key);
			}
		}
		this.lorebooks.set(lorebook.name, lorebook);
	}

	deleteLorebook(name: string): boolean {
		if (this.lorebooks.delete(name)) return true;
		const found = this.getLorebook(name);
		if (found) {
			return this.lorebooks.delete(found.name);
		}
		return false;
	}

	getVariables(): ScopedVariables {
		return this.variables;
	}

	getRegexScripts(): RegexScript[] {
		return this.regexScripts;
	}

	setRegexScripts(scripts: RegexScript[]): void {
		this.regexScripts = [...scripts];
	}

	isCharacterRegexEnabled(): boolean {
		return this.characterRegexEnabled;
	}

	getScriptButtons(): ScriptButton[] {
		return this.scriptButtons;
	}

	setScriptButtons(buttons: ScriptButton[]): void {
		this.scriptButtons = [...buttons];
	}

	getPromptInjections(): SlashRunnerPromptInjection[] {
		return Array.from(this.promptInjections.values());
	}

	upsertPromptInjections(injections: SlashRunnerPromptInjection[]): void {
		for (const inj of injections) {
			this.promptInjections.set(inj.id, inj);
		}
	}

	removePromptInjections(ids: string[]): void {
		for (const id of ids) {
			this.promptInjections.delete(id);
		}
	}

	/** Convenience helper to add a message directly in tests. */
	addMessage(message: ChatMessage): void {
		this.session.messages.push(message);
		this.session.updatedAt = Date.now();
	}
}
