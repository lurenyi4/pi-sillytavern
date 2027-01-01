import type { TavernHelperScript } from "@pi-sillytavern/core";
import {
	buildVendorVueScriptTag,
	generateIframeClientShim,
	type IframeClientShimOptions,
	safeJsonForInlineScript,
} from "./iframe-bridge.ts";

/**
 * Strips single-line comments, block comments, and string/template literals
 * to reliably detect top-level ES module `import` / `export` syntax without
 * false positives on strings or comments.
 */
function stripCommentsAndStrings(code: string): string {
	let out = "";
	let i = 0;
	const len = code.length;
	while (i < len) {
		const ch = code[i];
		const next = code[i + 1];

		// Single-line comment
		if (ch === "/" && next === "/") {
			i += 2;
			while (i < len && code[i] !== "\n") i++;
			continue;
		}
		// Block comment
		if (ch === "/" && next === "*") {
			i += 2;
			while (i + 1 < len && !(code[i] === "*" && code[i + 1] === "/")) i++;
			i += 2;
			out += " ";
			continue;
		}
		// Quoted string or template literal
		if (ch === "'" || ch === '"' || ch === "`") {
			const quote = ch;
			i++;
			while (i < len) {
				if (code[i] === "\\") {
					i += 2;
					continue;
				}
				if (code[i] === quote) {
					i++;
					break;
				}
				i++;
			}
			out += '""';
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

const ESM_IMPORT_STMT_RE = /(?:^|[;\n\r])\s*import\s+(?:""|[\w*{])/m;
const ESM_EXPORT_STMT_RE =
	/(?:^|[;\n\r])\s*export\s+(?:default\b|const\b|let\b|var\b|function\b|async\b|class\b|\{|\*)/m;

/**
 * Detects whether a Tavern Helper JS script uses ES module syntax (`import ...` or `export ...`).
 * Note: dynamic `import(...)` expressions work in both classic and module scripts, while static
 * `import 'https://...'`, `import x from '...'`, and `export ...` require `<script type="module">`.
 */
export function isEsModuleScript(code: string): boolean {
	if (!code?.trim()) return false;
	const stripped = stripCommentsAndStrings(code);
	return ESM_IMPORT_STMT_RE.test(stripped) || ESM_EXPORT_STMT_RE.test(stripped);
}

/**
 * Safely escapes `</script` inside inline `<script>` bodies so HTML5 parsing
 * never prematurely terminates the script tag.
 */
export function escapeInlineScriptBody(code: string): string {
	return code.replace(/<\/(script)/gi, "<\\/$1");
}

export interface WrapTavernHelperScriptOptions extends IframeClientShimOptions {
	/** Force ES module execution regardless of static syntax detection. */
	forceModule?: boolean;
}

/**
 * Wraps a Tavern Helper (`JS-Slash-Runner`) script in an isolated HTML document
 * suitable for `<iframe sandbox="allow-scripts" srcdoc="...">`.
 *
 * - Installs the synchronous `TavernHelper` + `SillyTavern` + `$`/`jQuery` client shim in `<head>`
 *   BEFORE the user script executes.
 * - Automatically selects `<script type="module">` when ES module `import`/`export` syntax is detected
 *   (supporting `import 'https://...'` CDN bundles), while keeping classic `<script>` compatibility
 *   for non-module scripts.
 * - Reports execution lifecycle & runtime/module load errors to the parent via `postMessage`.
 */
export function wrapTavernHelperScriptHtml(
	script: Pick<TavernHelperScript, "id" | "name" | "content">,
	options: WrapTavernHelperScriptOptions = {},
): string {
	const useModule = options.forceModule || isEsModuleScript(script.content);
	const shimCode = generateIframeClientShim({
		...options,
		scriptId: options.scriptId ?? script.id,
		scriptName: options.scriptName ?? script.name,
		iframeName: options.iframeName ?? `tavern-script::${script.id}`,
	});
	const targetOriginJson = safeJsonForInlineScript(options.targetOrigin ?? "*");
	const scriptIdJson = safeJsonForInlineScript(script.id);
	const scriptNameJson = safeJsonForInlineScript(script.name);
	const modeJson = safeJsonForInlineScript(useModule ? "module" : "classic");

	const statusReporter = `(function () {
	var TARGET = ${targetOriginJson};
	var SCRIPT_ID = ${scriptIdJson};
	var SCRIPT_NAME = ${scriptNameJson};
	var MODE = ${modeJson};
	var settledError = null;
	var lastHasUi = false;
	var lastHeight = 0;
	function reportStatus(status, errorMessage) {
		try {
			window.parent.postMessage({
				__piStRpc: true,
				kind: "script_status",
				scriptId: SCRIPT_ID,
				scriptName: SCRIPT_NAME,
				mode: MODE,
				status: status,
				error: errorMessage || undefined
			}, TARGET);
		} catch (_e) {}
	}
	function checkExtensionsSettingsUi(force) {
		try {
			var container = document.getElementById("extensions_settings");
			if (!container) return;
			var hasUi = container.children.length > 0 || (container.textContent || "").trim().length > 0;
			var height = hasUi ? Math.max(container.scrollHeight || 0, document.body ? document.body.scrollHeight || 0 : 0, 120) : 0;
			if (force === true || hasUi !== lastHasUi || (hasUi && Math.abs(height - lastHeight) > 8)) {
				lastHasUi = hasUi;
				lastHeight = height;
				window.parent.postMessage({
					__piStRpc: true,
					kind: "script_ui_state",
					scriptId: SCRIPT_ID,
					scriptName: SCRIPT_NAME,
					hasUi: hasUi,
					height: height
				}, TARGET);
			}
		} catch (_e) {}
	}
	function installUiObserver() {
		var container = document.getElementById("extensions_settings");
		if (!container) return;
		if (typeof MutationObserver === "function") {
			var mo = new MutationObserver(function () { checkExtensionsSettingsUi(false); });
			mo.observe(container, { childList: true, subtree: true, characterData: true, attributes: true });
		}
		if (typeof ResizeObserver === "function") {
			var ro = new ResizeObserver(function () { checkExtensionsSettingsUi(false); });
			ro.observe(container);
			if (document.body) {
				ro.observe(document.body);
			}
		}
		window.addEventListener("resize", function () { checkExtensionsSettingsUi(false); });
		window.addEventListener("message", function (ev) {
			var d = ev && ev.data;
			if (d && d.__piStRpc === true && d.kind === "script_ui_remeasure") {
				checkExtensionsSettingsUi(true);
			}
		});
		checkExtensionsSettingsUi(false);
	}
	window.__piStReportScriptError = function (msg) {
		settledError = String(msg || "Unknown script error");
		reportStatus("error", settledError);
	};
	window.addEventListener("error", function (ev) {
		var msg = (ev && ev.message) || (ev && ev.error && ev.error.message) || "Script runtime error";
		window.__piStReportScriptError(msg);
	});
	window.addEventListener("unhandledrejection", function (ev) {
		var reason = ev && ev.reason;
		var msg = reason && reason.message ? reason.message : String(reason || "Unhandled promise rejection");
		window.__piStReportScriptError(msg);
	});
	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", installUiObserver, { once: true });
	} else {
		installUiObserver();
	}
	window.addEventListener("load", function () {
		checkExtensionsSettingsUi();
		if (!settledError) {
			reportStatus("loaded");
		}
	}, { once: true });
})();`;

	const escapedUserCode = escapeInlineScriptBody(script.content);
	const userScriptTag = useModule
		? `<script type="module" onerror="window.__piStReportScriptError && window.__piStReportScriptError('Failed to load ES module script')">\n${escapedUserCode}\n</script>`
		: `<script>\n${escapedUserCode}\n</script>`;

	return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>body{margin:0;padding:8px;font-family:system-ui,-apple-system,sans-serif;color:#e5e7eb;background:transparent;}#extensions_settings:empty{display:none;}</style>
<script>${escapeInlineScriptBody(shimCode)}</script>
${buildVendorVueScriptTag(options.vendorBaseUrl)}
<script>${escapeInlineScriptBody(statusReporter)}</script>
</head>
<body>
<div id="extensions_settings"></div>
<select id="world_info_sort_order" style="display:none" aria-hidden="true"><option value="13">Custom</option></select>
${userScriptTag}
</body>
</html>`;
}
