import { type TranslationKey, t } from "./i18n.js";
import { isImeComposing } from "./ime.js";

export interface SlashCommandSpec {
	name: string;
	syntax: string;
	descriptionKey: TranslationKey;
	description: string;
	insertTemplate: string;
}

/**
 * Complete registry of STScript slash commands supported by `@pi-sillytavern/plugin-compat`.
 */
export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
	{
		name: "/echo",
		syntax: "/echo <text>",
		descriptionKey: "slash.echo",
		description: "Output text or pipe value as a system message",
		insertTemplate: "/echo ",
	},
	{
		name: "/setvar",
		syntax: "/setvar key=<name> <value>",
		descriptionKey: "slash.setvar",
		description: "Set a chat/global variable",
		insertTemplate: "/setvar key=",
	},
	{
		name: "/getvar",
		syntax: "/getvar key=<name>",
		descriptionKey: "slash.getvar",
		description: "Read a chat/global variable into the pipe",
		insertTemplate: "/getvar key=",
	},
	{
		name: "/addvar",
		syntax: "/addvar key=<name> <delta>",
		descriptionKey: "slash.addvar",
		description: "Increment or append to a variable",
		insertTemplate: "/addvar key=",
	},
	{
		name: "/pass",
		syntax: "/pass <value>",
		descriptionKey: "slash.pass",
		description: "Pass a literal value to the next piped command",
		insertTemplate: "/pass ",
	},
	{
		name: "/let",
		syntax: "/let key=<name> <value>",
		descriptionKey: "slash.let",
		description: "Declare a local pipe-scoped variable",
		insertTemplate: "/let key=",
	},
	{
		name: "/var",
		syntax: "/var <name> [value]",
		descriptionKey: "slash.var",
		description: "Read or update a local pipe-scoped variable",
		insertTemplate: "/var ",
	},
	{
		name: "/send",
		syntax: "/send [role=user|assistant|system] <text>",
		descriptionKey: "slash.send",
		description: "Insert a message directly into the chat log",
		insertTemplate: "/send ",
	},
	{
		name: "/inject",
		syntax: "/inject id=<id> [role=system] <text>",
		descriptionKey: "slash.inject",
		description: "Inject a dynamic Tier 2 prompt block",
		insertTemplate: "/inject id=",
	},
	{
		name: "/flushinject",
		syntax: "/flushinject [id=<id>]",
		descriptionKey: "slash.flushinject",
		description: "Remove one or all dynamic prompt injections",
		insertTemplate: "/flushinject ",
	},
	{
		name: "/event-emit",
		syntax: "/event-emit <eventName> [args...]",
		descriptionKey: "slash.eventEmit",
		description: "Emit a TavernHelper event to listeners",
		insertTemplate: "/event-emit ",
	},
	{
		name: "/ejs",
		syntax: "/ejs <template>",
		descriptionKey: "slash.ejs",
		description: "Evaluate a sandboxed EJS template expression",
		insertTemplate: "/ejs ",
	},
];

export class SlashAutocompleteController {
	private readonly input: HTMLTextAreaElement;
	private readonly popup: HTMLDivElement;
	private matches: SlashCommandSpec[] = [];
	private selectedIndex = 0;
	private activeTokenStart = -1;

	constructor(input: HTMLTextAreaElement, popup: HTMLDivElement) {
		this.input = input;
		this.popup = popup;

		this.input.addEventListener("input", () => this.update());
		this.input.addEventListener("blur", () => {
			window.setTimeout(() => this.hide(), 150);
		});
	}

	get isOpen(): boolean {
		return !this.popup.classList.contains("hidden") && this.matches.length > 0;
	}

	hide(): void {
		this.popup.classList.add("hidden");
		this.popup.innerHTML = "";
		this.matches = [];
		this.selectedIndex = 0;
		this.activeTokenStart = -1;
		this.input.setAttribute("aria-expanded", "false");
	}

	update(): void {
		const cursor = this.input.selectionStart ?? this.input.value.length;
		const beforeCursor = this.input.value.slice(0, cursor);
		// Trigger when typing a slash command at start of input or right after a pipe `|`
		const match = /(?:^|\|\s*)(\/[a-zA-Z0-9_-]*)$/.exec(beforeCursor);
		if (!match) {
			this.hide();
			return;
		}
		const prefix = match[1].toLowerCase();
		this.activeTokenStart = cursor - prefix.length;
		this.matches = SLASH_COMMANDS.filter((cmd) => cmd.name.toLowerCase().startsWith(prefix));
		if (this.matches.length === 0) {
			this.hide();
			return;
		}
		this.selectedIndex = Math.min(this.selectedIndex, this.matches.length - 1);
		this.render();
	}

	handleKeyDown(ev: KeyboardEvent): boolean {
		if (isImeComposing(ev)) return false;
		if (!this.isOpen) return false;
		if (ev.key === "ArrowDown") {
			ev.preventDefault();
			this.selectedIndex = (this.selectedIndex + 1) % this.matches.length;
			this.render();
			return true;
		}
		if (ev.key === "ArrowUp") {
			ev.preventDefault();
			this.selectedIndex = (this.selectedIndex - 1 + this.matches.length) % this.matches.length;
			this.render();
			return true;
		}
		if (ev.key === "Tab" || (ev.key === "Enter" && !ev.shiftKey)) {
			ev.preventDefault();
			this.applySelection(this.matches[this.selectedIndex]);
			return true;
		}
		if (ev.key === "Escape") {
			ev.preventDefault();
			ev.stopPropagation();
			this.hide();
			return true;
		}
		return false;
	}

	private applySelection(spec: SlashCommandSpec): void {
		if (this.activeTokenStart < 0) return;
		const cursor = this.input.selectionStart ?? this.input.value.length;
		const before = this.input.value.slice(0, this.activeTokenStart);
		const after = this.input.value.slice(cursor);
		const nextVal = `${before}${spec.insertTemplate}${after}`;
		this.input.value = nextVal;
		const nextCursor = before.length + spec.insertTemplate.length;
		this.input.setSelectionRange(nextCursor, nextCursor);
		this.input.focus();
		this.hide();
	}

	private render(): void {
		this.popup.innerHTML = "";
		const list = document.createElement("ul");
		list.className = "slash-list";
		list.setAttribute("role", "listbox");
		list.setAttribute("aria-label", t("slash.listboxAria"));

		this.matches.forEach((spec, idx) => {
			const li = document.createElement("li");
			li.setAttribute("role", "option");
			li.setAttribute("aria-selected", String(idx === this.selectedIndex));

			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = `slash-item${idx === this.selectedIndex ? " active" : ""}`;
			btn.setAttribute("data-testid", `slash-option-${spec.name.slice(1)}`);
			btn.addEventListener("mousedown", (ev) => {
				ev.preventDefault();
				this.applySelection(spec);
			});

			const top = document.createElement("span");
			top.className = "slash-item-top";
			const cmdSpan = document.createElement("code");
			cmdSpan.className = "slash-cmd";
			cmdSpan.textContent = spec.syntax;
			top.appendChild(cmdSpan);

			const desc = document.createElement("span");
			desc.className = "slash-desc";
			desc.textContent = t(spec.descriptionKey);

			btn.append(top, desc);
			li.appendChild(btn);
			list.appendChild(li);
		});

		this.popup.appendChild(list);
		this.popup.classList.remove("hidden");
		this.input.setAttribute("aria-expanded", "true");
	}
}
