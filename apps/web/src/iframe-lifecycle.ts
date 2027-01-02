export interface IframeLifecycleBinding {
	iframe: HTMLIFrameElement;
	ready: boolean;
	readyPromise: Promise<void>;
	resolveReady: () => void;
	isScriptRunner?: boolean;
}

export interface IframeTeardownDeps<T extends IframeLifecycleBinding> {
	iframeBindings: Map<Window, T>;
	iframeEventSubscriptions: Map<Window, Set<string>>;
	cleanupGlobalsForWindow: (win: Window) => void;
}

/**
 * Resolves any pending readiness promise, removes the window from iframe binding and
 * event-subscription registries, and cleans up cross-iframe globals owned by or waiting on `win`.
 */
export function broadcastIframeGlobalRemoved(
	name: string,
	ownerWin: Window,
	iframeBindings: Map<Window, { iframe: HTMLIFrameElement }>,
): void {
	for (const [win, other] of iframeBindings.entries()) {
		if (win === ownerWin || !other.iframe.isConnected || other.iframe.contentWindow !== win) continue;
		try {
			win.postMessage({ __piStRpc: true, kind: "global_removed", name }, "*");
		} catch {
			// Ignore detached postMessage errors
		}
	}
}

export function teardownIframeBinding<T extends IframeLifecycleBinding>(
	win: Window,
	binding: T,
	deps: IframeTeardownDeps<T>,
): void {
	binding.ready = true;
	binding.resolveReady();
	deps.iframeBindings.delete(win);
	deps.iframeEventSubscriptions.delete(win);
	deps.cleanupGlobalsForWindow(win);
}

/**
 * Resets an iframe binding back to not-ready and allocates a fresh `readyPromise`.
 * If the binding had an unresolved prior readiness promise, chains its resolver so
 * earlier `waitForConnectedIframesReady` callers wait for the reloaded document as well.
 */
export function resetIframeBindingReadiness<T extends IframeLifecycleBinding>(binding: T): void {
	const previousResolve = binding.ready ? null : binding.resolveReady;
	binding.ready = false;
	let resolveNext!: () => void;
	const nextPromise = new Promise<void>((resolve) => {
		resolveNext = resolve;
	});
	binding.readyPromise = nextPromise;
	binding.resolveReady = () => {
		resolveNext();
		previousResolve?.();
	};
}

/**
 * Hydrates `input[name="rx-placement"]` checkboxes inside the regex editor modal and
 * returns any deduplicated placement values that do not correspond to a rendered checkbox.
 */
export function hydrateRegexPlacementCheckboxes(modal: HTMLElement, placements: readonly string[]): string[] {
	const checkboxes = Array.from(modal.querySelectorAll<HTMLInputElement>('input[name="rx-placement"]'));
	const knownValues = new Set(checkboxes.map((cb) => cb.value));
	const selected = new Set(placements);
	for (const cb of checkboxes) {
		cb.checked = selected.has(cb.value);
	}
	const unknown: string[] = [];
	const seenUnknown = new Set<string>();
	for (const p of placements) {
		if (typeof p !== "string" || !p || knownValues.has(p) || seenUnknown.has(p)) continue;
		seenUnknown.add(p);
		unknown.push(p);
	}
	return unknown;
}

/**
 * Merges checked placement checkboxes with preserved unknown placement strings,
 * deduplicating while preserving order, and falling back to `["ai_output"]` only when both are empty.
 */
export function collectMergedRegexPlacements(modal: HTMLElement, unknownPlacements: readonly string[]): string[] {
	const checked = Array.from(modal.querySelectorAll<HTMLInputElement>('input[name="rx-placement"]:checked')).map(
		(cb) => cb.value,
	);
	const merged: string[] = [];
	const seen = new Set<string>();
	for (const value of [...checked, ...unknownPlacements]) {
		if (!value || seen.has(value)) continue;
		seen.add(value);
		merged.push(value);
	}
	return merged.length > 0 ? merged : ["ai_output"];
}

export function readHostStorageEntries(
	storage: Storage,
	prefix: string,
	maxKeys: number,
	maxValueLength: number,
): Record<string, string> {
	const entries: Record<string, string> = {};
	let count = 0;
	for (let i = 0; i < storage.length && count < maxKeys; i++) {
		const fullKey = storage.key(i);
		if (fullKey?.startsWith(prefix)) {
			const val = storage.getItem(fullKey);
			if (val !== null && val.length <= maxValueLength) {
				entries[fullKey.slice(prefix.length)] = val;
				count++;
			}
		}
	}
	return entries;
}

function safeJsonForInlineScript(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029")
		.replace(/<\/(script)/gi, "<\\/$1");
}

export function injectIframeStorageBootstrapHtml(
	html: string,
	namespace: string,
	opts: {
		prefix: string;
		bootstrapTagRe: RegExp;
		maxKeys: number;
		maxValueLength: number;
	},
): string {
	const origin = window.location.origin && window.location.origin !== "null" ? window.location.origin : "";
	const cleaned = html
		.replace(opts.bootstrapTagRe, "")
		.replace(
			/<script\s+src="(\/vendor\/[a-zA-Z0-9._-]+\.js)"><\/script>/g,
			(_, p: string) => `<script src="${origin}${p}"></script>`,
		);
	const fullPrefix = `${opts.prefix}${namespace}:`;
	let localEntries: Record<string, string> = {};
	let sessionEntries: Record<string, string> = {};
	try {
		localEntries = readHostStorageEntries(window.localStorage, fullPrefix, opts.maxKeys, opts.maxValueLength);
	} catch {
		// Ignore host localStorage access errors
	}
	try {
		sessionEntries = readHostStorageEntries(window.sessionStorage, fullPrefix, opts.maxKeys, opts.maxValueLength);
	} catch {
		// Ignore host sessionStorage access errors
	}
	const hasLocal = Object.keys(localEntries).length > 0;
	const hasSession = Object.keys(sessionEntries).length > 0;
	if (!hasLocal && !hasSession) {
		return cleaned;
	}
	const payload = safeJsonForInlineScript({
		...(hasLocal ? { local: localEntries } : {}),
		...(hasSession ? { session: sessionEntries } : {}),
	});
	const bootstrapTag = `<script data-pi-st-storage-bootstrap>window.__piStInitialStorage=${payload};</script>`;
	if (/<head\b[^>]*>/i.test(cleaned)) {
		return cleaned.replace(/<head\b[^>]*>/i, (match) => `${match}\n${bootstrapTag}`);
	}
	if (/<script\b/i.test(cleaned)) {
		return cleaned.replace(/<script\b/i, `${bootstrapTag}\n<script`);
	}
	return `${bootstrapTag}\n${cleaned}`;
}
