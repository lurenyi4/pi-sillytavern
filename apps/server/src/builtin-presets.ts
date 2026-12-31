import type { Preset } from "@pi-sillytavern/core";

export interface BuiltInExtensionInfo {
	id: string;
	name: string;
	displayName: string;
	displayNameZh: string;
	description: string;
	descriptionZh: string;
	type: "system";
	builtIn: true;
	enabled: true;
	version?: string;
	repo?: string;
}

export const BUILT_IN_EXTENSIONS: readonly BuiltInExtensionInfo[] = Object.freeze([
	{
		id: "JS-Slash-Runner",
		name: "JS-Slash-Runner",
		displayName: "JS-Slash-Runner (TavernHelper)",
		displayNameZh: "JS-Slash-Runner（酒馆助手 / TavernHelper）",
		description: "Built-in TavernHelper iframe RPC, STScript slash commands, and MVU variable runtime.",
		descriptionZh: "内置酒馆助手（TavernHelper）iframe 桥接、斜杠命令与 MVU 变量运行时。",
		type: "system",
		builtIn: true,
		enabled: true,
		version: "3.0.0",
		repo: "https://github.com/N0VI028/JS-Slash-Runner",
	},
	{
		id: "ST-Prompt-Template",
		name: "ST-Prompt-Template",
		displayName: "ST-Prompt-Template (EJS)",
		displayNameZh: "ST-Prompt-Template（EJS 提示词模板）",
		description: "Built-in sandboxed AST EJS template engine, @@if/@@inject decorators, and variable macros.",
		descriptionZh: "内置安全沙箱 EJS 提示词模板引擎、@@if/@@inject 装饰器与变量宏支持。",
		type: "system",
		builtIn: true,
		enabled: true,
		repo: "https://github.com/zonde306/ST-Prompt-Template",
	},
	{
		id: "risu-compat",
		name: "RisuAI Compat",
		displayName: "RisuAI Compat (Lua 5.4 / CBS / .risum)",
		displayNameZh: "RisuAI 兼容层（Lua 5.4 / CBS / .risum 模块）",
		description: "Built-in parser and runtime for .charx, .risum, .risup, CBS macros, regex, and Lua triggers.",
		descriptionZh: "内置 .charx / .risum / .risup 解析器、CBS 宏、正则脚本与 Lua 5.4 触发器引擎。",
		type: "system",
		builtIn: true,
		enabled: true,
	},
]);

export const BUILT_IN_PRESETS: readonly Preset[] = Object.freeze([
	{
		id: "builtin-roleplay-default",
		name: "Cache-First Roleplay (Built-in)",
		temperature: 0.85,
		topP: 0.95,
		maxTokens: 2048,
		promptBlocks: [
			{
				identifier: "main",
				name: "Main Roleplay System Prompt",
				role: "system",
				content:
					"Write {{char}}'s next reply in a natural, immersive roleplay conversation with {{user}}. Stay faithfully in character, match the user's language (English or Chinese) seamlessly, and keep pacing engaging and grounded in the scene. Never speak or act on behalf of {{user}}.",
				enabled: true,
				tier: 0,
			},
			{
				identifier: "post-history",
				name: "Post-History Steering",
				role: "system",
				content:
					"Respond directly as {{char}} to {{user}}'s latest message. Show emotion through sensory details, dialogue, and subtle actions.",
				enabled: true,
				tier: 2,
			},
		],
		providerSettings: {
			builtIn: true,
			description: "Balanced roleplay preset with clean Tier 0 static prefix and Tier 2 volatile tail.",
			descriptionZh: "均衡角色扮演预设，采用 Tier 0 静态前缀 + Tier 2 动态尾部设计，最大化缓存命中率。",
		},
	},
	{
		id: "builtin-creative-story",
		name: "Creative Storytelling (Built-in)",
		temperature: 1.0,
		topP: 0.95,
		maxTokens: 4096,
		promptBlocks: [
			{
				identifier: "main",
				name: "Creative Narrative System Prompt",
				role: "system",
				content:
					"Craft rich, atmospheric, novel-quality prose as {{char}} interacting with {{user}}. Develop vivid imagery, nuanced character psychology, and organic worldbuilding while matching the conversation's language (English or Chinese). Advance the narrative naturally without taking control of {{user}}'s actions or thoughts.",
				enabled: true,
				tier: 0,
			},
			{
				identifier: "post-history",
				name: "Narrative Continuation",
				role: "system",
				content: "Continue the story seamlessly from {{char}}'s perspective with expressive pacing and layered detail.",
				enabled: true,
				tier: 2,
			},
		],
		providerSettings: {
			builtIn: true,
			description: "Higher-temperature literary prose preset for long-form interactive storytelling.",
			descriptionZh: "高温度文学叙事预设，适合长篇剧情演绎与细腻环境描写。",
		},
	},
	{
		id: "builtin-concise-assistant",
		name: "Concise & Structured (Built-in)",
		temperature: 0.5,
		topP: 0.9,
		maxTokens: 2048,
		promptBlocks: [
			{
				identifier: "main",
				name: "Focused System Prompt",
				role: "system",
				content:
					"Respond as {{char}} with clarity, precision, and concise structure. Stay in character while avoiding unnecessary filler, and match {{user}}'s language (English or Chinese) accurately.",
				enabled: true,
				tier: 0,
			},
			{
				identifier: "post-history",
				name: "Concise Reply Reminder",
				role: "system",
				content: "Keep the reply focused, coherent, and directly responsive to {{user}}'s latest input.",
				enabled: true,
				tier: 2,
			},
		],
		providerSettings: {
			builtIn: true,
			description: "Lower-temperature focused preset for crisp dialogue and structured replies.",
			descriptionZh: "低温度精准预设，适合清晰对话、逻辑推理与结构化回复。",
		},
	},
]);

const BUILT_IN_PRESET_MAP = new Map<string, Preset>(BUILT_IN_PRESETS.map((p) => [p.id, p]));

export function getBuiltInPresets(): Preset[] {
	return BUILT_IN_PRESETS.map((preset) => structuredClone(preset));
}

export function getBuiltInPreset(id: string): Preset | null {
	const found = BUILT_IN_PRESET_MAP.get(id);
	return found ? structuredClone(found) : null;
}

export const RESERVED_BUILT_IN_PRESET_PREFIX_RE = /^builtin-/i;

export function isBuiltInPresetId(id: string): boolean {
	return BUILT_IN_PRESET_MAP.has(id);
}

export function isReservedBuiltInPresetId(id: string): boolean {
	return BUILT_IN_PRESET_MAP.has(id) || RESERVED_BUILT_IN_PRESET_PREFIX_RE.test(id.trim());
}
