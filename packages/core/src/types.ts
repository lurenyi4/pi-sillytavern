/**
 * Minimalist domain models for pi-sillytavern.
 * Normalized internal representations supporting SillyTavern V2/V3 & RisuAI fields.
 */

export type MessageRole = "system" | "user" | "assistant";

export type VariableScope = "global" | "character" | "preset" | "chat" | "message";

export type VariableMap = Record<string, unknown>;

export interface ScopedVariables {
	global: VariableMap;
	character: VariableMap;
	preset: VariableMap;
	chat: VariableMap;
	message: VariableMap;
}

export interface CharacterAsset {
	type: string;
	uri: string;
	name: string;
	ext: string;
}

export interface CharacterCard {
	id: string;
	spec: "chara_card_v2" | "chara_card_v3";
	specVersion: string;
	name: string;
	nickname?: string;
	description: string;
	personality: string;
	scenario: string;
	firstMes: string;
	mesExample: string;
	creatorNotes: string;
	systemPrompt: string;
	postHistoryInstructions: string;
	alternateGreetings: string[];
	groupOnlyGreetings?: string[];
	tags: string[];
	creator: string;
	characterVersion: string;
	characterBook?: Lorebook;
	assets?: CharacterAsset[];
	creationDate?: number;
	modificationDate?: number;
	source?: string[];
	/** Vendor/RisuAI/SillyTavern extension bag preserved verbatim. */
	extensions: Record<string, unknown>;
}

export type PromptBlockTierHint = 0 | 2;

export interface PromptBlock {
	identifier: string;
	name: string;
	role: MessageRole;
	content: string;
	enabled: boolean;
	/**
	 * Cache-tier placement hint:
	 * - 0: Immutable static prefix (default for static preset blocks)
	 * - 2: Volatile tail suffix (for dynamic/post-history instructions)
	 */
	tier?: PromptBlockTierHint;
	injectionPosition?: number;
	injectionDepth?: number;
}

export interface Preset {
	id: string;
	name: string;
	temperature?: number;
	topP?: number;
	topK?: number;
	maxTokens?: number;
	presencePenalty?: number;
	frequencyPenalty?: number;
	stopSequences?: string[];
	systemPrompt?: string;
	postHistoryInstructions?: string;
	promptBlocks: PromptBlock[];
	providerSettings?: Record<string, unknown>;
}

export type LorebookSelectiveLogic = "AND_ANY" | "NOT_ALL" | "NOT_ANY" | "AND_ALL";

export type LorebookPosition = "before_char" | "after_char" | "before_an" | "after_an" | "at_depth";

export interface LorebookEntry {
	uid: string;
	keys: string[];
	secondaryKeys: string[];
	comment: string;
	content: string;
	/** When true, entry is always-on and placed in Tier 0 (immutable static prefix). */
	constant: boolean;
	selective: boolean;
	selectiveLogic?: LorebookSelectiveLogic;
	insertionOrder: number;
	enabled: boolean;
	position?: LorebookPosition;
	depth?: number;
	role?: MessageRole;
	caseSensitive?: boolean;
	matchWholeWords?: boolean;
	useRegex?: boolean;
	probability?: number;
	extensions?: Record<string, unknown>;
}

export type LorebookScope = "global" | "character";

export interface Lorebook {
	id: string;
	name: string;
	description?: string;
	enabled?: boolean;
	/** Scoping mode: "global" (default for standalone/legacy lorebooks) or "character" (strictly isolated). */
	scope?: LorebookScope;
	/** Optional owner/origin character ID when adopted from a character card. */
	boundCharacterId?: string;
	scanDepth?: number;
	tokenBudget?: number;
	recursiveScanning?: boolean;
	entries: LorebookEntry[];
	extensions?: Record<string, unknown>;
}

export interface ChatSwipe {
	id: string;
	content: string;
	reasoning?: string;
	createdAt: number;
	variables?: VariableMap;
	metadata?: Record<string, unknown>;
}

export interface ChatMessage {
	id: string;
	role: MessageRole;
	name?: string;
	content: string;
	/** Separate reasoning/thinking text (e.g. DeepSeek-R1 / Gemini Thinking), never injected into history prompt prefix. */
	reasoning?: string;
	swipes: ChatSwipe[];
	swipeId: number;
	createdAt: number;
	updatedAt?: number;
	variables?: VariableMap;
	metadata?: Record<string, unknown>;
	isHidden?: boolean;
}

export interface TurnSettlement {
	turnMessageId: string;
	settledAt: number;
	mvuUpdates: VariableMap;
	suggestedOptions: string[];
	rawOutput?: string;
	provider?: string;
	model?: string;
	/** Active swipe index bound at settlement time. */
	swipeId?: number;
	/** Active swipe UUID bound at settlement time. */
	swipeUid?: string;
	/** SHA-256 hex digest of the settled active message/swipe content. */
	contentHash?: string;
}

export interface OriginalTurnRecord {
	/** 0-based index in the raw chat session history. */
	index: number;
	/** 1-based turn number (`index + 1`). */
	turnNumber: number;
	messageId: string;
	role: MessageRole;
	name?: string;
	content: string;
	timestamp: number;
	swipeId: number;
	swipeCount: number;
	activeSwipe?: ChatSwipe;
	isHidden?: boolean;
}

export interface ChatSession {
	id: string;
	characterId: string;
	presetId?: string;
	title?: string;
	createdAt: number;
	updatedAt: number;
	messages: ChatMessage[];
	variables: VariableMap;
	/** Persistent per-session steering guide injected into Tier 2 volatile tail. */
	guide?: string;
	/** Latest suggested follow-up options produced by background turn settlement. */
	suggestedOptions?: string[];
	/** Metadata for the most recent background turn settlement. */
	latestSettlement?: TurnSettlement;
	metadata?: Record<string, unknown>;
}

export type RegexPlacement =
	"md_display" | "user_input" | "ai_output" | "slash_command" | "world_info" | "reasoning" | "prompt" | "translation";

export type RegexScriptScope = "global" | `preset:${string}` | `module:${string}` | `character:${string}`;

export interface RegexScript {
	id: string;
	scriptName: string;
	findRegex: string;
	replaceString: string;
	trimStrings: string[];
	placement: RegexPlacement[];
	disabled: boolean;
	markdownOnly: boolean;
	promptOnly: boolean;
	runOnEdit: boolean;
	substituteRegex: number;
	minDepth?: number;
	maxDepth?: number;
	/** Owning scope tag (`global`, `module:<id>`, or `character:<id>`) for partitioned persistence. */
	scope?: RegexScriptScope;
}

export type TavernHelperScriptScope = "global" | `preset:${string}` | `character:${string}`;

export interface TavernHelperScriptButton {
	name: string;
	visible: boolean;
}

export interface TavernHelperScript {
	id: string;
	name: string;
	content: string;
	info?: string;
	enabled: boolean;
	button?: {
		enabled: boolean;
		buttons: TavernHelperScriptButton[];
	};
	data?: Record<string, unknown>;
	/** Owning scope tag (`global`, `preset:<id>`, or `character:<id>`) for partitioned persistence. */
	scope?: TavernHelperScriptScope;
}

export type TriggerScriptType = "start" | "manual" | "after" | "output" | "input" | "display" | "request";

export type TriggerConditionOperator = "=" | "!=" | ">" | "<" | ">=" | "<=" | "null" | "truthy";

export interface TriggerVarCondition {
	type: "var" | "value";
	var: string;
	value: string;
	operator: TriggerConditionOperator;
}

export interface TriggerChatIndexCondition {
	type: "chatindex";
	value: string;
	operator: TriggerConditionOperator;
}

export interface TriggerExistsCondition {
	type: "exists";
	value: string;
	type2: "strict" | "loose" | "regex";
	depth: number;
}

export interface TriggerGenericCondition {
	type: string;
	[key: string]: unknown;
}

export type TriggerCondition =
	TriggerVarCondition | TriggerChatIndexCondition | TriggerExistsCondition | TriggerGenericCondition;

export interface TriggerSetVarEffect {
	type: "setvar";
	operator: "=" | "+=" | "-=" | "*=" | "/=";
	var: string;
	value: string;
}

export interface TriggerSystemPromptEffect {
	type: "systemprompt";
	location?: "start" | "historyend" | "promptend";
	value: string;
}

export interface TriggerImpersonateEffect {
	type: "impersonate";
	role: "user" | "char" | "assistant" | "system";
	value: string;
}

export interface TriggerCommandEffect {
	type: "command";
	value: string;
}

export interface TriggerStopEffect {
	type: "stop";
}

export interface TriggerRunTriggerEffect {
	type: "runtrigger";
	value: string;
}

export interface TriggerCutChatEffect {
	type: "cutchat";
	start: string;
	end: string;
}

export interface TriggerModifyChatEffect {
	type: "modifychat";
	index: string;
	value: string;
}

export interface TriggerShowAlertEffect {
	type: "showalert";
	alertType?: "normal" | "error" | "input" | "select";
	value: string;
	inputVar?: string;
}

export interface TriggerLuaEffect {
	type: "triggerlua" | "triggercode";
	code: string;
}

export interface TriggerV2HeaderEffect {
	type: "v2Header";
	code?: string;
	indent?: number;
	[key: string]: unknown;
}

export interface TriggerGenericEffect {
	type: string;
	[key: string]: unknown;
}

export type TriggerEffect =
	| TriggerSetVarEffect
	| TriggerSystemPromptEffect
	| TriggerImpersonateEffect
	| TriggerCommandEffect
	| TriggerStopEffect
	| TriggerRunTriggerEffect
	| TriggerCutChatEffect
	| TriggerModifyChatEffect
	| TriggerShowAlertEffect
	| TriggerLuaEffect
	| TriggerV2HeaderEffect
	| TriggerGenericEffect;

export interface TriggerScript {
	comment: string;
	type: TriggerScriptType;
	conditions: TriggerCondition[];
	effect: TriggerEffect[];
	lowLevelAccess?: boolean;
}
