/**
 * Returns true when a keyboard event occurs during an active CJK / dead-key IME
 * composition session (standard `ev.isComposing`, legacy WebKit/Safari `ev.keyCode === 229`,
 * or `ev.key === "Process"`).
 */
export function isImeComposing(ev: KeyboardEvent): boolean {
	return ev.isComposing || ev.keyCode === 229 || ev.key === "Process";
}
