/**
 * Lightweight browser shims and HTML fragment extraction helpers for
 * sandboxed Tavern Helper (`JS-Slash-Runner`) iframes.
 */

/**
 * Generates an in-iframe `localStorage` and `sessionStorage` shim that activates
 * automatically when `<iframe sandbox="allow-scripts">` throws `SecurityError`
 * on opaque-origin storage access. Backed by an in-memory map + parent-window
 * `postMessage` sync (`kind: "storage_sync"`) namespaced per character/script.
 */
export function generateOpaqueOriginStorageShim(): string {
	return `
	// ==================== Opaque-origin localStorage / sessionStorage shim ====================
	(function () {
		var STORAGE_NS = (typeof STORAGE_NAMESPACE === "string" && STORAGE_NAMESPACE) ? STORAGE_NAMESPACE : "default";
		var initialSnapshot = (window.__piStInitialStorage && typeof window.__piStInitialStorage === "object")
			? window.__piStInitialStorage
			: null;
		try { delete window.__piStInitialStorage; } catch (_delErr) {}
		function createMemoryStorage(scopeName, syncToParent, initialEntries) {
			var store = Object.create(null);
			var dirtyKeys = Object.create(null);
			var clearedLocally = false;
			if (initialEntries && typeof initialEntries === "object") {
				var initKeys = Object.keys(initialEntries);
				for (var j = 0; j < initKeys.length; j++) {
					if (typeof initialEntries[initKeys[j]] === "string") {
						store[initKeys[j]] = initialEntries[initKeys[j]];
					}
				}
			}
			function keys() { return Object.keys(store); }
			var api = {
				getItem: function (k) {
					var key = String(k);
					return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
				},
				setItem: function (k, v) {
					var key = String(k);
					var val = String(v);
					store[key] = val;
					dirtyKeys[key] = true;
					if (syncToParent) {
						try {
							window.parent.postMessage({
								__piStRpc: true,
								kind: "storage_sync",
								scope: scopeName,
								namespace: STORAGE_NS,
								op: "set",
								key: key,
								value: val
							}, TARGET_ORIGIN);
						} catch (_e) {}
					}
				},
				removeItem: function (k) {
					var key = String(k);
					delete store[key];
					dirtyKeys[key] = true;
					if (syncToParent) {
						try {
							window.parent.postMessage({
								__piStRpc: true,
								kind: "storage_sync",
								scope: scopeName,
								namespace: STORAGE_NS,
								op: "remove",
								key: key
							}, TARGET_ORIGIN);
						} catch (_e) {}
					}
				},
				clear: function () {
					var all = keys();
					for (var i = 0; i < all.length; i++) delete store[all[i]];
					clearedLocally = true;
					if (syncToParent) {
						try {
							window.parent.postMessage({
								__piStRpc: true,
								kind: "storage_sync",
								scope: scopeName,
								namespace: STORAGE_NS,
								op: "clear"
							}, TARGET_ORIGIN);
						} catch (_e) {}
					}
				},
				key: function (index) {
					var all = keys();
					return index >= 0 && index < all.length ? all[index] : null;
				},
				__hydrate: function (entries) {
					if (clearedLocally || !entries || typeof entries !== "object") return;
					var ks = Object.keys(entries);
					for (var i = 0; i < ks.length; i++) {
						var k = ks[i];
						if (dirtyKeys[k]) continue;
						if (typeof entries[k] === "string") {
							store[k] = entries[k];
						}
					}
				}
			};
			Object.defineProperty(api, "length", {
				get: function () { return keys().length; },
				enumerable: true,
				configurable: true
			});
			return api;
		}
		var shimsByScope = Object.create(null);
		function installStorageFallback(propName, scopeName, syncToParent) {
			var accessible = false;
			try {
				var nativeStore = window[propName];
				if (nativeStore && typeof nativeStore.getItem === "function") {
					nativeStore.getItem("__pi_st_storage_probe__");
					accessible = true;
				}
			} catch (_err) {
				accessible = false;
			}
			if (!accessible) {
				var seed = initialSnapshot && initialSnapshot[scopeName] && typeof initialSnapshot[scopeName] === "object"
					? initialSnapshot[scopeName]
					: null;
				var shim = createMemoryStorage(scopeName, syncToParent, seed);
				shimsByScope[scopeName] = shim;
				try {
					Object.defineProperty(window, propName, {
						value: shim,
						configurable: true,
						enumerable: true,
						writable: true
					});
				} catch (_defErr) {}
			}
		}
		installStorageFallback("localStorage", "local", true);
		installStorageFallback("sessionStorage", "session", true);
		window.__piStHydrateStorage = function (entries, scopeName) {
			var scope = scopeName === "session" ? "session" : "local";
			if (shimsByScope[scope]) {
				shimsByScope[scope].__hydrate(entries);
			}
		};
	})();`;
}

/**
 * Generates a compact, zero-dependency `window.$` / `window.jQuery` shim
 * supporting common SillyTavern / JS-Slash-Runner script patterns
 * (`$(fn)`, `$(selector)`, `$(html)`, `.on/.off/.trigger/.click`,
 * `.append/.prepend/.remove/.empty/.html/.text/.val/.attr/.prop/.data/.css`,
 * `.addClass/.removeClass/.toggleClass/.hasClass/.show/.hide/.find/.each`).
 */
export function generateJQueryLiteShim(): string {
	return `
	// ==================== window.$ / window.jQuery (lightweight DOM shim) ====================
	if (!window.jQuery && !window.$) {
		function parseHtmlNodes(html) {
			var tpl = document.createElement("template");
			tpl.innerHTML = String(html).trim();
			return Array.prototype.slice.call(tpl.content.childNodes);
		}
		function toNodes(input) {
			if (!input) return [];
			if (input.__isJqLite) return input.slice();
			if (typeof input === "string") {
				var trimmed = input.trim();
				if (trimmed.charAt(0) === "<") return parseHtmlNodes(trimmed);
				try { return Array.prototype.slice.call(document.querySelectorAll(trimmed)); } catch (_e) { return []; }
			}
			if (input === window || input === document || input.nodeType) return [input];
			if (typeof input.length === "number") return Array.prototype.slice.call(input);
			return [];
		}
		function JqCollection(nodes) {
			var arr = Array.isArray(nodes) ? nodes : [];
			for (var i = 0; i < arr.length; i++) this[i] = arr[i];
			this.length = arr.length;
		}
		JqCollection.prototype = {
			__isJqLite: true,
			slice: Array.prototype.slice,
			each: function (fn) {
				for (var i = 0; i < this.length; i++) {
					if (fn.call(this[i], i, this[i]) === false) break;
				}
				return this;
			},
			get: function (idx) { return idx === undefined ? Array.prototype.slice.call(this) : this[idx]; },
			first: function () { return new JqCollection(this.length > 0 ? [this[0]] : []); },
			last: function () { return new JqCollection(this.length > 0 ? [this[this.length - 1]] : []); },
			eq: function (i) { var idx = i < 0 ? this.length + i : i; return new JqCollection(this[idx] ? [this[idx]] : []); },
			find: function (sel) {
				var found = [];
				for (var i = 0; i < this.length; i++) {
					if (this[i] && typeof this[i].querySelectorAll === "function") {
						var matched = this[i].querySelectorAll(sel);
						for (var j = 0; j < matched.length; j++) if (found.indexOf(matched[j]) === -1) found.push(matched[j]);
					}
				}
				return new JqCollection(found);
			},
			children: function (sel) {
				var found = [];
				for (var i = 0; i < this.length; i++) {
					var kids = this[i] && this[i].children;
					if (!kids) continue;
					for (var j = 0; j < kids.length; j++) {
						if (!sel || (kids[j].matches && kids[j].matches(sel))) found.push(kids[j]);
					}
				}
				return new JqCollection(found);
			},
			parent: function () {
				var found = [];
				for (var i = 0; i < this.length; i++) {
					var p = this[i] && this[i].parentElement;
					if (p && found.indexOf(p) === -1) found.push(p);
				}
				return new JqCollection(found);
			},
			closest: function (sel) {
				var found = [];
				for (var i = 0; i < this.length; i++) {
					var c = this[i] && typeof this[i].closest === "function" ? this[i].closest(sel) : null;
					if (c && found.indexOf(c) === -1) found.push(c);
				}
				return new JqCollection(found);
			},
			is: function (sel) {
				for (var i = 0; i < this.length; i++) {
					if (this[i] && typeof this[i].matches === "function" && this[i].matches(sel)) return true;
				}
				return false;
			},
			ready: function (fn) {
				if (typeof fn === "function") {
					if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn, { once: true });
					else setTimeout(fn, 0);
				}
				return this;
			},
			on: function (events, selectorOrFn, maybeFn) {
				var evNames = String(events || "").split(/\\s+/).filter(Boolean);
				var delegateSel = typeof selectorOrFn === "string" ? selectorOrFn : null;
				var handler = delegateSel ? maybeFn : selectorOrFn;
				if (typeof handler !== "function") return this;
				for (var i = 0; i < this.length; i++) {
					var el = this[i];
					if (!el || typeof el.addEventListener !== "function") continue;
					var wrapped = delegateSel
						? function (ev) {
								var target = ev.target && typeof ev.target.closest === "function" ? ev.target.closest(delegateSel) : null;
								if (target && el.contains(target)) handler.call(target, ev);
							}
						: handler;
					if (!el.__jqListeners) el.__jqListeners = [];
					for (var e = 0; e < evNames.length; e++) {
						var baseEv = evNames[e].split(".")[0];
						el.addEventListener(baseEv, wrapped);
						el.__jqListeners.push({ ev: evNames[e], base: baseEv, orig: handler, wrapped: wrapped });
					}
				}
				return this;
			},
			off: function (events, handler) {
				var evNames = events ? String(events).split(/\\s+/).filter(Boolean) : null;
				for (var i = 0; i < this.length; i++) {
					var el = this[i];
					if (!el || !el.__jqListeners) continue;
					el.__jqListeners = el.__jqListeners.filter(function (rec) {
						var evMatch = !evNames || evNames.indexOf(rec.ev) !== -1 || evNames.indexOf(rec.base) !== -1;
						var fnMatch = !handler || rec.orig === handler;
						if (evMatch && fnMatch) {
							el.removeEventListener(rec.base, rec.wrapped);
							return false;
						}
						return true;
					});
				}
				return this;
			},
			click: function (fn) {
				if (typeof fn === "function") return this.on("click", fn);
				return this.trigger("click");
			},
			trigger: function (evName) {
				for (var i = 0; i < this.length; i++) {
					if (this[i] && typeof this[i].dispatchEvent === "function") {
						this[i].dispatchEvent(new Event(String(evName), { bubbles: true, cancelable: true }));
					}
				}
				return this;
			},
			append: function () {
				for (var i = 0; i < this.length; i++) {
					var el = this[i];
					if (!el || typeof el.appendChild !== "function") continue;
					for (var a = 0; a < arguments.length; a++) {
						var arg = arguments[a];
						if (typeof arg === "string") {
							var nodes = parseHtmlNodes(arg);
							for (var n = 0; n < nodes.length; n++) el.appendChild(i === 0 ? nodes[n] : nodes[n].cloneNode(true));
						} else {
							var list = toNodes(arg);
							for (var k = 0; k < list.length; k++) el.appendChild(i === 0 ? list[k] : list[k].cloneNode(true));
						}
					}
				}
				return this;
			},
			prepend: function () {
				for (var i = 0; i < this.length; i++) {
					var el = this[i];
					if (!el || typeof el.insertBefore !== "function") continue;
					for (var a = arguments.length - 1; a >= 0; a--) {
						var arg = arguments[a];
						var list = typeof arg === "string" ? parseHtmlNodes(arg) : toNodes(arg);
						for (var k = list.length - 1; k >= 0; k--) {
							el.insertBefore(i === 0 ? list[k] : list[k].cloneNode(true), el.firstChild);
						}
					}
				}
				return this;
			},
			remove: function () {
				for (var i = 0; i < this.length; i++) {
					if (this[i] && this[i].parentNode) this[i].parentNode.removeChild(this[i]);
				}
				return this;
			},
			empty: function () {
				for (var i = 0; i < this.length; i++) {
					if (this[i]) this[i].innerHTML = "";
				}
				return this;
			},
			html: function (val) {
				if (val === undefined) return this[0] ? this[0].innerHTML : "";
				for (var i = 0; i < this.length; i++) if (this[i]) this[i].innerHTML = String(val);
				return this;
			},
			text: function (val) {
				if (val === undefined) return this[0] ? this[0].textContent : "";
				for (var i = 0; i < this.length; i++) if (this[i]) this[i].textContent = String(val);
				return this;
			},
			val: function (val) {
				if (val === undefined) return this[0] ? this[0].value : undefined;
				for (var i = 0; i < this.length; i++) if (this[i]) this[i].value = val;
				return this;
			},
			attr: function (name, val) {
				if (val === undefined) return this[0] && this[0].getAttribute ? this[0].getAttribute(name) : undefined;
				for (var i = 0; i < this.length; i++) {
					if (this[i] && this[i].setAttribute) {
						if (val === null) this[i].removeAttribute(name);
						else this[i].setAttribute(name, String(val));
					}
				}
				return this;
			},
			removeAttr: function (name) {
				for (var i = 0; i < this.length; i++) if (this[i] && this[i].removeAttribute) this[i].removeAttribute(name);
				return this;
			},
			prop: function (name, val) {
				if (val === undefined) return this[0] ? this[0][name] : undefined;
				for (var i = 0; i < this.length; i++) if (this[i]) this[i][name] = val;
				return this;
			},
			data: function (key, val) {
				if (!this[0]) return val === undefined ? undefined : this;
				if (val === undefined) return this[0].dataset ? this[0].dataset[key] : undefined;
				for (var i = 0; i < this.length; i++) if (this[i] && this[i].dataset) this[i].dataset[key] = String(val);
				return this;
			},
			css: function (prop, val) {
				if (typeof prop === "object" && prop !== null) {
					var keys = Object.keys(prop);
					for (var i = 0; i < this.length; i++) {
						if (!this[i] || !this[i].style) continue;
						for (var k = 0; k < keys.length; k++) this[i].style[keys[k]] = prop[keys[k]];
					}
					return this;
				}
				if (val === undefined) return this[0] && this[0].style ? this[0].style[prop] : "";
				for (var j = 0; j < this.length; j++) if (this[j] && this[j].style) this[j].style[prop] = val;
				return this;
			},
			addClass: function (cls) {
				var parts = String(cls || "").split(/\\s+/).filter(Boolean);
				for (var i = 0; i < this.length; i++) if (this[i] && this[i].classList) this[i].classList.add.apply(this[i].classList, parts);
				return this;
			},
			removeClass: function (cls) {
				var parts = String(cls || "").split(/\\s+/).filter(Boolean);
				for (var i = 0; i < this.length; i++) if (this[i] && this[i].classList) this[i].classList.remove.apply(this[i].classList, parts);
				return this;
			},
			toggleClass: function (cls, force) {
				var parts = String(cls || "").split(/\\s+/).filter(Boolean);
				for (var i = 0; i < this.length; i++) {
					if (!this[i] || !this[i].classList) continue;
					for (var p = 0; p < parts.length; p++) {
						if (force === undefined) this[i].classList.toggle(parts[p]);
						else this[i].classList.toggle(parts[p], !!force);
					}
				}
				return this;
			},
			hasClass: function (cls) {
				return !!(this[0] && this[0].classList && this[0].classList.contains(cls));
			},
			show: function () { return this.css("display", ""); },
			hide: function () { return this.css("display", "none"); }
		};
		function jQueryLite(input) {
			if (typeof input === "function") {
				return new JqCollection([document]).ready(input);
			}
			return new JqCollection(toNodes(input));
		}
		jQueryLite.fn = JqCollection.prototype;
		jQueryLite.extend = function (target) {
			var out = target || {};
			for (var a = 1; a < arguments.length; a++) {
				var src = arguments[a];
				if (!src || typeof src !== "object") continue;
				var keys = Object.keys(src);
				for (var k = 0; k < keys.length; k++) out[keys[k]] = src[keys[k]];
			}
			return out;
		};
		window.jQuery = jQueryLite;
		window.$ = jQueryLite;
	}`;
}

const FRAGMENT_CONTAINER_TAGS = new Set([
	"div",
	"section",
	"article",
	"main",
	"header",
	"footer",
	"aside",
	"nav",
	"table",
	"details",
	"figure",
	"style",
	"script",
	"iframe",
	"svg",
	"canvas",
]);

const RICH_FRAGMENT_SIGNAL_RE =
	/<(?:style|script|svg|canvas|iframe|table)\b|\b(?:style|class|id|onclick|data-[a-z0-9_-]+)\s*=/i;
const RISU_PRESERVED_ONLY_RE =
	/^\s*(?:<button\s+type="button"\s+class="risu-trigger-btn"[^>]*>[\s\S]*?<\/button>|<img\s+src="\/api\/assets\/[^"]*"\s+alt="[^"]*"\s+class="risu-asset-img"\s*\/>)\s*$/i;

function findMatchingCloseTagEnd(text: string, tagName: string, searchStart: number): number {
	const lower = text.toLowerCase();
	const openToken = `<${tagName}`;
	const closeToken = `</${tagName}`;
	let depth = 1;
	let pos = searchStart;

	while (pos < lower.length) {
		const nextOpen = lower.indexOf(openToken, pos);
		const nextClose = lower.indexOf(closeToken, pos);
		if (nextClose === -1) return -1;

		if (nextOpen !== -1 && nextOpen < nextClose) {
			const afterOpen = lower[nextOpen + openToken.length];
			if (!afterOpen || /[\s/>]/.test(afterOpen)) {
				const openEnd = lower.indexOf(">", nextOpen + openToken.length);
				if (openEnd === -1) return -1;
				const selfClosing = lower[openEnd - 1] === "/";
				if (!selfClosing) depth++;
				pos = openEnd + 1;
				continue;
			}
			pos = nextOpen + openToken.length;
			continue;
		}

		const afterClose = lower[nextClose + closeToken.length];
		if (!afterClose || /[\s>]/.test(afterClose)) {
			const closeEnd = lower.indexOf(">", nextClose + closeToken.length);
			if (closeEnd === -1) return -1;
			depth--;
			pos = closeEnd + 1;
			if (depth === 0) return pos;
			continue;
		}
		pos = nextClose + closeToken.length;
	}
	return -1;
}

/**
 * Extracts standalone styled/interactive HTML fragments (e.g. `<style>...</style><div>...</div>`,
 * `<div class="kuro-bar">...</div>`, `<section>...<script>...</script></section>`) produced by
 * SillyTavern regex scripts so they mount in isolated TavernHelper iframes instead of being
 * HTML-escaped as raw text by the markdown renderer.
 *
 * Preserves fenced code blocks and RisuAI inline buttons/images untouched.
 */
export function extractStyledHtmlFragments(working: string, onExtract: (html: string) => string): string {
	// Protect fenced code blocks so HTML inside markdown code fences is never extracted
	const fences: string[] = [];
	const protectedText = working.replace(/```[\s\S]*?```/g, (m) => {
		const idx = fences.length;
		fences.push(m);
		return `\uE010FENCE_${idx}\uE011`;
	});

	const restoreFences = (value: string): string =>
		value.replace(/\uE010FENCE_(\d+)\uE011/g, (_m, idxStr: string) => fences[Number(idxStr)] ?? "");

	let out = "";
	let pos = 0;
	const len = protectedText.length;

	while (pos < len) {
		const lt = protectedText.indexOf("<", pos);
		if (lt === -1) {
			out += protectedText.slice(pos);
			break;
		}

		// Parse opening tag name
		const tagMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])[^>]*>/.exec(protectedText.slice(lt));
		if (!tagMatch) {
			out += protectedText.slice(pos, lt + 1);
			pos = lt + 1;
			continue;
		}

		const tagName = tagMatch[1].toLowerCase();
		if (!FRAGMENT_CONTAINER_TAGS.has(tagName)) {
			out += protectedText.slice(pos, lt + tagMatch[0].length);
			pos = lt + tagMatch[0].length;
			continue;
		}

		const openTagEnd = lt + tagMatch[0].length;
		const selfClosing = tagMatch[0].endsWith("/>");
		let blockEnd = selfClosing ? openTagEnd : findMatchingCloseTagEnd(protectedText, tagName, openTagEnd);
		if (blockEnd === -1) {
			out += protectedText.slice(pos, openTagEnd);
			pos = openTagEnd;
			continue;
		}

		// Merge consecutive sibling HTML container tags (e.g. `<style>...</style>\n<div...>...</div>\n<script>...</script>`)
		while (blockEnd < len) {
			const wsMatch = /^[ \t\r\n]*/.exec(protectedText.slice(blockEnd));
			const nextPos = blockEnd + (wsMatch ? wsMatch[0].length : 0);
			if (nextPos >= len || protectedText[nextPos] !== "<") break;
			const nextTagMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])[^>]*>/.exec(protectedText.slice(nextPos));
			if (!nextTagMatch) break;
			const nextTag = nextTagMatch[1].toLowerCase();
			if (!FRAGMENT_CONTAINER_TAGS.has(nextTag)) break;
			const nextOpenEnd = nextPos + nextTagMatch[0].length;
			const nextEnd = nextTagMatch[0].endsWith("/>")
				? nextOpenEnd
				: findMatchingCloseTagEnd(protectedText, nextTag, nextOpenEnd);
			if (nextEnd === -1) break;
			blockEnd = nextEnd;
		}

		const candidate = protectedText.slice(lt, blockEnd).trim();
		if (
			!RISU_PRESERVED_ONLY_RE.test(candidate) &&
			(RICH_FRAGMENT_SIGNAL_RE.test(candidate) || tagName === "style" || tagName === "script" || tagName === "iframe")
		) {
			out += protectedText.slice(pos, lt);
			out += onExtract(restoreFences(candidate));
			pos = blockEnd;
		} else {
			out += protectedText.slice(pos, openTagEnd);
			pos = openTagEnd;
		}
	}

	return restoreFences(out);
}
