import { CACHE_DIAG_EN, CACHE_DIAG_ZH, type CacheDiagTranslationKey } from "./i18n-cache-diagnostics.js";
import { type TranslationKey as BaseTranslationKey, EN_MESSAGES } from "./i18n-en.js";
import { ZH_CN_MESSAGES } from "./i18n-zh.js";

export type Locale = "en" | "zh-CN";
export type TranslationKey = BaseTranslationKey | CacheDiagTranslationKey;

export const LANG_STORAGE_KEY = "pi-st-lang";

const ALL_EN_MESSAGES: Record<TranslationKey, string> = {
	...EN_MESSAGES,
	...CACHE_DIAG_EN,
};

const ALL_ZH_CN_MESSAGES: Record<TranslationKey, string> = {
	...ZH_CN_MESSAGES,
	...CACHE_DIAG_ZH,
};

const DICTIONARIES: Record<Locale, Record<TranslationKey, string>> = {
	en: ALL_EN_MESSAGES,
	"zh-CN": ALL_ZH_CN_MESSAGES,
};

let currentLocale: Locale = "en";
const localeListeners = new Set<(locale: Locale) => void>();

export function normalizeLocale(raw: string | null | undefined): Locale | null {
	if (!raw) return null;
	const lower = raw.trim().toLowerCase();
	if (lower === "zh" || lower.startsWith("zh-") || lower.startsWith("zh_")) {
		return "zh-CN";
	}
	if (lower === "en" || lower.startsWith("en-") || lower.startsWith("en_")) {
		return "en";
	}
	return null;
}

export function getUrlLocaleOverride(): Locale | null {
	try {
		const params = new URLSearchParams(window.location.search);
		return normalizeLocale(params.get("lang"));
	} catch {
		return null;
	}
}

export function getStoredLocale(): Locale | null {
	try {
		return normalizeLocale(window.localStorage.getItem(LANG_STORAGE_KEY));
	} catch {
		return null;
	}
}

/**
 * Resolves the active locale using precedence:
 * 1. Explicit URL `?lang=`
 * 2. `localStorage.getItem("pi-st-lang")`
 * 3. `ServerSettings.language`
 * 4. `navigator.language` (starts with `zh` -> `zh-CN`, otherwise `en`)
 */
export function resolveInitialLocale(serverLanguage?: string): Locale {
	const fromUrl = getUrlLocaleOverride();
	if (fromUrl) return fromUrl;

	const fromStorage = getStoredLocale();
	if (fromStorage) return fromStorage;

	const fromServer = normalizeLocale(serverLanguage);
	if (fromServer) return fromServer;

	const navLang = typeof navigator !== "undefined" ? navigator.language : "en";
	return navLang?.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function getLocale(): Locale {
	return currentLocale;
}

export function t(key: TranslationKey, params?: Record<string, string | number>): string {
	const template = DICTIONARIES[currentLocale][key] ?? ALL_EN_MESSAGES[key] ?? key;
	if (!params) return template;
	return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) =>
		params[name] !== undefined ? String(params[name]) : `{${name}}`,
	);
}

export function applyStaticTranslations(root: ParentNode = document): void {
	document.documentElement.lang = currentLocale;
	document.title = t("doc.title");

	for (const node of root.querySelectorAll<HTMLElement>("[data-i18n]")) {
		const key = node.dataset.i18n as TranslationKey | undefined;
		if (key && key in ALL_EN_MESSAGES) {
			node.textContent = t(key);
		}
	}
	for (const node of root.querySelectorAll<HTMLElement>("[data-i18n-placeholder]")) {
		const key = node.dataset.i18nPlaceholder as TranslationKey | undefined;
		if (key && key in ALL_EN_MESSAGES && ("placeholder" in node || node.hasAttribute("placeholder"))) {
			(node as HTMLInputElement | HTMLTextAreaElement).placeholder = t(key);
		}
	}
	for (const node of root.querySelectorAll<HTMLElement>("[data-i18n-title]")) {
		const key = node.dataset.i18nTitle as TranslationKey | undefined;
		if (key && key in ALL_EN_MESSAGES) {
			node.title = t(key);
		}
	}
	for (const node of root.querySelectorAll<HTMLElement>("[data-i18n-aria]")) {
		const key = node.dataset.i18nAria as TranslationKey | undefined;
		if (key && key in ALL_EN_MESSAGES) {
			node.setAttribute("aria-label", t(key));
		}
	}
}

export function setLocale(locale: Locale, options: { persist?: boolean } = {}): void {
	currentLocale = locale;
	if (options.persist !== false) {
		try {
			window.localStorage.setItem(LANG_STORAGE_KEY, locale);
		} catch {
			// Ignore private browsing storage errors
		}
	}
	applyStaticTranslations();
	for (const listener of localeListeners) {
		listener(locale);
	}
}

export function initLocale(): Locale {
	currentLocale = resolveInitialLocale();
	applyStaticTranslations();
	return currentLocale;
}

export function onLocaleChange(listener: (locale: Locale) => void): () => void {
	localeListeners.add(listener);
	return () => localeListeners.delete(listener);
}
