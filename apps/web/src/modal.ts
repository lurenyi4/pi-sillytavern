import { isImeComposing } from "./ime.js";

const FOCUSABLE_SELECTOR = [
	'a[href]:not([tabindex="-1"])',
	'button:not([disabled]):not([tabindex="-1"])',
	'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
	'select:not([disabled]):not([tabindex="-1"])',
	'textarea:not([disabled]):not([tabindex="-1"])',
	'[tabindex]:not([tabindex="-1"])',
].join(", ");

interface ActiveModalEntry {
	modal: HTMLElement;
	restoreFocusTo: HTMLElement | null;
	onClose?: () => void;
}

/**
 * WCAG 2.2 AA Modal Focus Trap & Focus Restoration Manager (SC 2.4.3).
 * Keeps Tab / Shift+Tab cycling strictly inside the topmost open dialog and
 * restores focus to the triggering element when the dialog closes.
 */
export class ModalFocusManager {
	private readonly stack: ActiveModalEntry[] = [];

	constructor() {
		document.addEventListener("keydown", this.handleKeyDown, true);
	}

	get hasOpenModal(): boolean {
		return this.stack.length > 0;
	}

	get topModal(): HTMLElement | null {
		return this.stack.length > 0 ? this.stack[this.stack.length - 1].modal : null;
	}

	open(modal: HTMLElement, options: { initialFocus?: HTMLElement | null; onClose?: () => void } = {}): void {
		let restoreFocusTo: HTMLElement | null =
			document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const alreadyIdx = this.stack.findIndex((entry) => entry.modal === modal);
		if (alreadyIdx >= 0) {
			restoreFocusTo = this.stack[alreadyIdx].restoreFocusTo;
			this.stack.splice(alreadyIdx, 1);
		}
		this.stack.push({ modal, restoreFocusTo, onClose: options.onClose });
		modal.classList.remove("hidden");

		const target = options.initialFocus ?? this.getFocusableElements(modal)[0] ?? modal;
		window.requestAnimationFrame(() => {
			if (!modal.classList.contains("hidden")) {
				target.focus();
			}
		});
	}

	close(modal: HTMLElement): void {
		modal.classList.add("hidden");
		const idx = this.stack.findIndex((entry) => entry.modal === modal);
		if (idx < 0) return;
		const [removed] = this.stack.splice(idx, 1);
		while (this.stack.length > 0 && this.stack[this.stack.length - 1].modal.classList.contains("hidden")) {
			this.stack.pop();
		}
		const target = removed.restoreFocusTo;
		if (this.stack.length > 0) {
			const nextTop = this.stack[this.stack.length - 1].modal;
			if (target?.isConnected && nextTop.contains(target)) {
				target.focus();
			} else {
				const fallback = this.getFocusableElements(nextTop)[0] ?? nextTop;
				fallback.focus();
			}
			return;
		}
		if (target?.isConnected) {
			target.focus();
		}
	}

	closeTop(): boolean {
		while (this.stack.length > 0 && this.stack[this.stack.length - 1].modal.classList.contains("hidden")) {
			this.stack.pop();
		}
		if (this.stack.length === 0) return false;
		const top = this.stack[this.stack.length - 1];
		if (top.onClose) {
			top.onClose();
		} else {
			this.close(top.modal);
		}
		return true;
	}

	private getFocusableElements(modal: HTMLElement): HTMLElement[] {
		const candidates = Array.from(modal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
		return candidates.filter((el) => {
			if (el.closest(".hidden")) return false;
			const style = window.getComputedStyle(el);
			return style.display !== "none" && style.visibility !== "hidden" && el.offsetParent !== null;
		});
	}

	private readonly handleKeyDown = (ev: KeyboardEvent): void => {
		if (isImeComposing(ev)) return;
		while (this.stack.length > 0 && this.stack[this.stack.length - 1].modal.classList.contains("hidden")) {
			this.stack.pop();
		}
		if (this.stack.length === 0) return;
		const top = this.stack[this.stack.length - 1];
		if (ev.key !== "Tab") return;

		const focusable = this.getFocusableElements(top.modal);
		if (focusable.length === 0) {
			ev.preventDefault();
			return;
		}

		const first = focusable[0];
		const last = focusable[focusable.length - 1];
		const active = document.activeElement as HTMLElement | null;

		if (ev.shiftKey) {
			if (!active || active === first || !top.modal.contains(active)) {
				ev.preventDefault();
				last.focus();
			}
		} else if (!active || active === last || !top.modal.contains(active)) {
			ev.preventDefault();
			first.focus();
		}
	};
}
