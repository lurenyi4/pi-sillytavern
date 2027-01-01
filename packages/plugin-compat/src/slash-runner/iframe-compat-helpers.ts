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
			toArray: function () { return Array.prototype.slice.call(this); },
			contents: function () {
				var out = [];
				for (var i = 0; i < this.length; i++) {
					var el = this[i];
					if (!el) continue;
					if (el.contentDocument) out.push(el.contentDocument);
					else if (el.childNodes) {
						for (var c = 0; c < el.childNodes.length; c++) out.push(el.childNodes[c]);
					}
				}
				return new JqCollection(out);
			},
			detach: function () { return this.remove(); },
			add: function (sel) {
				var combined = Array.prototype.slice.call(this);
				var extra = toNodes(sel);
				for (var i = 0; i < extra.length; i++) {
					if (combined.indexOf(extra[i]) === -1) combined.push(extra[i]);
				}
				return new JqCollection(combined);
			},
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
						var rawBaseEv = evNames[e].split(".")[0];
						var baseEv = rawBaseEv === "unload" ? "pagehide" : rawBaseEv;
						el.addEventListener(baseEv, wrapped);
						el.__jqListeners.push({ ev: evNames[e], base: baseEv, rawBase: rawBaseEv, orig: handler, wrapped: wrapped });
					}
				}
				return this;
			},
			one: function (events, selectorOrFn, maybeFn) {
				var self = this;
				var delegateSel = typeof selectorOrFn === "string" ? selectorOrFn : null;
				var handler = delegateSel ? maybeFn : selectorOrFn;
				if (typeof handler !== "function") return this;
				var onceHandler = function (ev) {
					self.off(events, onceHandler);
					return handler.apply(this, arguments);
				};
				return delegateSel ? this.on(events, delegateSel, onceHandler) : this.on(events, onceHandler);
			},
			off: function (events, handler) {
				var evNames = events ? String(events).split(/\\s+/).filter(Boolean) : null;
				for (var i = 0; i < this.length; i++) {
					var el = this[i];
					if (!el || !el.__jqListeners) continue;
					el.__jqListeners = el.__jqListeners.filter(function (rec) {
						var evMatch = !evNames || evNames.indexOf(rec.ev) !== -1 || evNames.indexOf(rec.base) !== -1 || (rec.rawBase && evNames.indexOf(rec.rawBase) !== -1);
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
			hide: function () { return this.css("display", "none"); },
			fadeIn: function (_d, cb) { this.show(); if (typeof cb === "function") setTimeout(cb, 0); return this; },
			fadeOut: function (_d, cb) { this.hide(); if (typeof cb === "function") setTimeout(cb, 0); return this; },
			slideDown: function (_d, cb) { this.show(); if (typeof cb === "function") setTimeout(cb, 0); return this; },
			slideUp: function (_d, cb) { this.hide(); if (typeof cb === "function") setTimeout(cb, 0); return this; },
			stop: function () { return this; },
			focus: function (fn) { if (typeof fn === "function") return this.on("focus", fn); if (this[0] && this[0].focus) this[0].focus(); return this; },
			blur: function (fn) { if (typeof fn === "function") return this.on("blur", fn); if (this[0] && this[0].blur) this[0].blur(); return this; },
			change: function (fn) { return typeof fn === "function" ? this.on("change", fn) : this.trigger("change"); },
			input: function (fn) { return typeof fn === "function" ? this.on("input", fn) : this.trigger("input"); },
			submit: function (fn) { return typeof fn === "function" ? this.on("submit", fn) : this.trigger("submit"); },
			width: function (val) {
				if (val !== undefined) {
					var cssVal = typeof val === "number" ? val + "px" : String(val);
					return this.css("width", cssVal);
				}
				var el = this[0];
				if (!el) return 0;
				if (el === window) return window.innerWidth || 0;
				if (el === document) return Math.max(document.documentElement ? document.documentElement.clientWidth : 0, document.body ? document.body.clientWidth : 0);
				if (typeof el.getBoundingClientRect === "function") {
					var w = el.getBoundingClientRect().width;
					if (w > 0) return w;
				}
				return el.clientWidth || el.offsetWidth || 0;
			},
			height: function (val) {
				if (val !== undefined) {
					var cssVal = typeof val === "number" ? val + "px" : String(val);
					return this.css("height", cssVal);
				}
				var el = this[0];
				if (!el) return 0;
				if (el === window) return window.innerHeight || 0;
				if (el === document) return Math.max(document.documentElement ? document.documentElement.clientHeight : 0, document.body ? document.body.clientHeight : 0);
				if (typeof el.getBoundingClientRect === "function") {
					var h = el.getBoundingClientRect().height;
					if (h > 0) return h;
				}
				return el.clientHeight || el.offsetHeight || 0;
			},
			innerWidth: function () { var el = this[0]; return el ? (el === window ? window.innerWidth : el.clientWidth || this.width()) : 0; },
			innerHeight: function () { var el = this[0]; return el ? (el === window ? window.innerHeight : el.clientHeight || this.height()) : 0; },
			outerWidth: function () { var el = this[0]; return el ? (el === window ? window.outerWidth : el.offsetWidth || this.width()) : 0; },
			outerHeight: function () { var el = this[0]; return el ? (el === window ? window.outerHeight : el.offsetHeight || this.height()) : 0; },
			offset: function () {
				var el = this[0];
				if (!el || typeof el.getBoundingClientRect !== "function") return { top: 0, left: 0 };
				var r = el.getBoundingClientRect();
				return { top: r.top + (window.scrollY || 0), left: r.left + (window.scrollX || 0) };
			},
			position: function () {
				var el = this[0];
				return el ? { top: el.offsetTop || 0, left: el.offsetLeft || 0 } : { top: 0, left: 0 };
			},
			scrollTop: function (val) {
				if (val === undefined) return this[0] ? (this[0] === window ? (window.scrollY || 0) : (this[0].scrollTop || 0)) : 0;
				for (var i = 0; i < this.length; i++) {
					if (this[i] === window) window.scrollTo(window.scrollX || 0, Number(val) || 0);
					else if (this[i]) this[i].scrollTop = Number(val) || 0;
				}
				return this;
			},
			scrollLeft: function (val) {
				if (val === undefined) return this[0] ? (this[0] === window ? (window.scrollX || 0) : (this[0].scrollLeft || 0)) : 0;
				for (var i = 0; i < this.length; i++) {
					if (this[i] === window) window.scrollTo(Number(val) || 0, window.scrollY || 0);
					else if (this[i]) this[i].scrollLeft = Number(val) || 0;
				}
				return this;
			},
			after: function () {
				for (var i = 0; i < this.length; i++) {
					var el = this[i];
					if (!el || !el.parentNode) continue;
					for (var a = arguments.length - 1; a >= 0; a--) {
						var list = typeof arguments[a] === "string" ? parseHtmlNodes(arguments[a]) : toNodes(arguments[a]);
						for (var k = list.length - 1; k >= 0; k--) el.parentNode.insertBefore(i === 0 ? list[k] : list[k].cloneNode(true), el.nextSibling);
					}
				}
				return this;
			},
			before: function () {
				for (var i = 0; i < this.length; i++) {
					var el = this[i];
					if (!el || !el.parentNode) continue;
					for (var a = 0; a < arguments.length; a++) {
						var list = typeof arguments[a] === "string" ? parseHtmlNodes(arguments[a]) : toNodes(arguments[a]);
						for (var k = 0; k < list.length; k++) el.parentNode.insertBefore(i === 0 ? list[k] : list[k].cloneNode(true), el);
					}
				}
				return this;
			},
			appendTo: function (target) {
				new JqCollection(toNodes(target)).append(this);
				return this;
			},
			prependTo: function (target) {
				new JqCollection(toNodes(target)).prepend(this);
				return this;
			},
			replaceWith: function (content) {
				this.after(content);
				return this.remove();
			},
			clone: function () {
				var out = [];
				for (var i = 0; i < this.length; i++) if (this[i] && this[i].cloneNode) out.push(this[i].cloneNode(true));
				return new JqCollection(out);
			},
			next: function (sel) {
				var out = [];
				for (var i = 0; i < this.length; i++) {
					var n = this[i] && this[i].nextElementSibling;
					if (n && (!sel || (n.matches && n.matches(sel)))) out.push(n);
				}
				return new JqCollection(out);
			},
			prev: function (sel) {
				var out = [];
				for (var i = 0; i < this.length; i++) {
					var p = this[i] && this[i].previousElementSibling;
					if (p && (!sel || (p.matches && p.matches(sel)))) out.push(p);
				}
				return new JqCollection(out);
			},
			siblings: function (sel) {
				var out = [];
				for (var i = 0; i < this.length; i++) {
					var kids = this[i] && this[i].parentElement ? this[i].parentElement.children : [];
					for (var k = 0; k < kids.length; k++) {
						if (kids[k] !== this[i] && out.indexOf(kids[k]) === -1 && (!sel || (kids[k].matches && kids[k].matches(sel)))) out.push(kids[k]);
					}
				}
				return new JqCollection(out);
			},
			filter: function (selOrFn) {
				var out = [];
				for (var i = 0; i < this.length; i++) {
					var keep = typeof selOrFn === "function" ? selOrFn.call(this[i], i, this[i]) : (this[i] && this[i].matches && this[i].matches(selOrFn));
					if (keep) out.push(this[i]);
				}
				return new JqCollection(out);
			},
			not: function (selOrFn) {
				var out = [];
				for (var i = 0; i < this.length; i++) {
					var match = typeof selOrFn === "function" ? selOrFn.call(this[i], i, this[i]) : (this[i] && this[i].matches && this[i].matches(selOrFn));
					if (!match) out.push(this[i]);
				}
				return new JqCollection(out);
			},
			map: function (fn) {
				var out = [];
				for (var i = 0; i < this.length; i++) {
					var v = fn.call(this[i], i, this[i]);
					if (v != null) out.push(v);
				}
				return new JqCollection(out);
			},
			index: function (target) {
				if (!this[0]) return -1;
				if (target === undefined) {
					var parent = this[0].parentElement;
					return parent ? Array.prototype.indexOf.call(parent.children, this[0]) : -1;
				}
				var nodes = toNodes(target);
				return nodes.length ? Array.prototype.indexOf.call(this, nodes[0]) : -1;
			},
			load: function (url, paramsOrCb, maybeCb) {
				var self = this;
				var cb = typeof paramsOrCb === "function" ? paramsOrCb : (typeof maybeCb === "function" ? maybeCb : null);
				if (typeof url !== "string" || !url.trim() || typeof fetch !== "function") return this;
				var spaceIdx = url.indexOf(" ");
				var reqUrl = spaceIdx !== -1 ? url.slice(0, spaceIdx) : url;
				var selector = spaceIdx !== -1 ? url.slice(spaceIdx + 1).trim() : "";
				fetch(reqUrl).then(function (res) {
					if (!res.ok) throw new Error("HTTP " + res.status);
					return res.text();
				}).then(function (html) {
					var tpl = document.createElement("template");
					tpl.innerHTML = html;
					var fragmentHtml = html;
					if (selector) {
						var found = tpl.content.querySelector(selector);
						fragmentHtml = found ? found.innerHTML : "";
					}
					for (var i = 0; i < self.length; i++) {
						var el = self[i];
						if (!el) continue;
						el.innerHTML = fragmentHtml;
						var scripts = Array.prototype.slice.call(el.querySelectorAll("script"));
						for (var s = 0; s < scripts.length; s++) {
							var oldScript = scripts[s];
							var newScript = document.createElement("script");
							for (var ai = 0; ai < oldScript.attributes.length; ai++) {
								var attr = oldScript.attributes[ai];
								newScript.setAttribute(attr.name, attr.value);
							}
							newScript.textContent = oldScript.textContent || "";
							if (oldScript.parentNode) oldScript.parentNode.replaceChild(newScript, oldScript);
						}
					}
					if (cb) cb.call(self[0], html, "success");
				}).catch(function (err) {
					if (cb) cb.call(self[0], "", "error", err);
				});
				return this;
			}
		};
		function jQueryLite(input, contextOrProps) {
			if (typeof input === "function") {
				return new JqCollection([document]).ready(input);
			}
			if (typeof input === "string") {
				var trimmed = input.trim();
				if (trimmed.charAt(0) === "<") {
					var col = new JqCollection(parseHtmlNodes(trimmed));
					if (
						contextOrProps &&
						typeof contextOrProps === "object" &&
						!contextOrProps.nodeType &&
						contextOrProps !== window &&
						!contextOrProps.__isJqLite
					) {
						var propKeys = Object.keys(contextOrProps);
						for (var pk = 0; pk < propKeys.length; pk++) {
							var key = propKeys[pk];
							if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
							var val = contextOrProps[key];
							if (key === "html") col.html(val);
							else if (key === "text") col.text(val);
							else if (key === "val") col.val(val);
							else if (key === "css") col.css(val);
							else if (key === "data" && val && typeof val === "object") {
								var dk = Object.keys(val);
								for (var di = 0; di < dk.length; di++) col.data(dk[di], val[dk[di]]);
							} else if (key === "class" || key === "className") col.addClass(val);
							else if ((key === "click" || key === "change" || key === "input" || key === "submit" || key === "focus" || key === "blur") && typeof val === "function") {
								col[key](val);
							} else if (key === "on" && val && typeof val === "object") {
								var ok = Object.keys(val);
								for (var oi = 0; oi < ok.length; oi++) {
									if (typeof val[ok[oi]] === "function") col.on(ok[oi], val[ok[oi]]);
								}
							} else {
								col.attr(key, val);
							}
						}
					}
					return col;
				}
				if (contextOrProps) {
					return new JqCollection(toNodes(contextOrProps)).find(trimmed);
				}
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

/**
 * Generates a Zod v4-compatible `window.z` shim supporting real-world MVU schemas
 * (`z.object`, `z.looseObject`, `z.ZodObject`, `z.z`, `z.coerce.*`, `z.preprocess`,
 * `z.record`, `z.union`, `z.literal`, `z.tuple`, `.describe()`, `.prefault()`,
 * `.default()`, `.optional()`, `.nullable()`, `.transform()`, `.catch()`, `.refine()`,
 * `.min()`, `.max()`, `.int()`, `.passthrough()`, `.strict()`, `.partial()`, `.extend()`,
 * `.merge()`, `.pick()`, `.omit()`, and `z.prettifyError()`).
 */
export function generateZodV4Shim(): string {
	return `
	// ==================== window.z (Zod v4-compatible shim) ====================
	if (!window.z) {
		function ZodSchema(check, extra) {
			this._check = check;
			if (extra && typeof extra === "object") {
				var ks = Object.keys(extra);
				for (var i = 0; i < ks.length; i++) this[ks[i]] = extra[ks[i]];
			}
		}
		ZodSchema.prototype.parse = function (val) { return this._check(val); };
		ZodSchema.prototype.safeParse = function (val) {
			try { return { success: true, data: this._check(val) }; }
			catch (err) {
				var msg = err && err.message ? err.message : String(err);
				return { success: false, error: { message: msg, issues: [{ path: [], message: msg }] } };
			}
		};
		ZodSchema.prototype.optional = function () {
			var self = this;
			return new ZodSchema(function (v) { return v === undefined ? undefined : self.parse(v); });
		};
		ZodSchema.prototype.nullable = function () {
			var self = this;
			return new ZodSchema(function (v) { return v === null ? null : self.parse(v); });
		};
		ZodSchema.prototype.nullish = function () {
			var self = this;
			return new ZodSchema(function (v) { return v === undefined || v === null ? v : self.parse(v); });
		};
		ZodSchema.prototype.default = function (defVal) {
			var self = this;
			return new ZodSchema(function (v) {
				if (v === undefined) return typeof defVal === "function" ? defVal() : (window._ ? window._.cloneDeep(defVal) : defVal);
				return self.parse(v);
			});
		};
		ZodSchema.prototype.prefault = function (defVal) {
			var self = this;
			return new ZodSchema(function (v) {
				var input = v === undefined ? (typeof defVal === "function" ? defVal() : (window._ ? window._.cloneDeep(defVal) : defVal)) : v;
				return self.parse(input);
			});
		};
		ZodSchema.prototype.catch = function (fallback) {
			var self = this;
			return new ZodSchema(function (v) {
				try { return self.parse(v); }
				catch (_e) { return typeof fallback === "function" ? fallback({ input: v }) : (window._ ? window._.cloneDeep(fallback) : fallback); }
			});
		};
		ZodSchema.prototype.describe = function (desc) {
			var cloned = new ZodSchema(this._check, { description: desc, shape: this.shape });
			if (this instanceof ZodObject) Object.setPrototypeOf(cloned, ZodObject.prototype);
			return cloned;
		};
		ZodSchema.prototype.meta = function (info) {
			var cloned = new ZodSchema(this._check, { _meta: info, shape: this.shape });
			if (this instanceof ZodObject) Object.setPrototypeOf(cloned, ZodObject.prototype);
			return cloned;
		};
		ZodSchema.prototype.transform = function (fn) {
			var self = this;
			return new ZodSchema(function (v) { return fn(self.parse(v)); });
		};
		ZodSchema.prototype.pipe = function (nextSchema) {
			var self = this;
			return new ZodSchema(function (v) { return nextSchema.parse(self.parse(v)); });
		};
		ZodSchema.prototype.refine = function (pred, msg) {
			var self = this;
			return new ZodSchema(function (v) {
				var parsed = self.parse(v);
				if (!pred(parsed)) throw new Error(typeof msg === "string" ? msg : (msg && msg.message ? msg.message : "Refinement failed"));
				return parsed;
			});
		};
		ZodSchema.prototype.superRefine = function () { return this; };
		ZodSchema.prototype.min = function (n) {
			var self = this;
			return new ZodSchema(function (v) {
				var p = self.parse(v);
				if (typeof p === "number" && p < n) throw new Error("Must be >= " + n);
				if ((typeof p === "string" || Array.isArray(p)) && p.length < n) throw new Error("Length must be >= " + n);
				return p;
			});
		};
		ZodSchema.prototype.max = function (n) {
			var self = this;
			return new ZodSchema(function (v) {
				var p = self.parse(v);
				if (typeof p === "number" && p > n) throw new Error("Must be <= " + n);
				if ((typeof p === "string" || Array.isArray(p)) && p.length > n) throw new Error("Length must be <= " + n);
				return p;
			});
		};
		ZodSchema.prototype.int = function () {
			var self = this;
			return new ZodSchema(function (v) {
				var p = self.parse(v);
				if (typeof p === "number" && !Number.isInteger(p)) return Math.trunc(p);
				return p;
			});
		};
		ZodSchema.prototype.positive = function () { return this.min(Number.MIN_VALUE); };
		ZodSchema.prototype.nonnegative = function () { return this.min(0); };
		ZodSchema.prototype.nonempty = function () { return this.min(1); };
		ZodSchema.prototype.finite = function () { return this; };
		ZodSchema.prototype.trim = function () { return this.transform(function (v) { return typeof v === "string" ? v.trim() : v; }); };
		ZodSchema.prototype.loose = function () { return this; };
		ZodSchema.prototype.or = function (other) { return zApi.union([this, other]); };

		function makeObjectCheck(shape, loose) {
			return function (v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("Expected object");
				var out = {};
				var s = shape || {};
				var keys = Object.keys(s);
				for (var k = 0; k < keys.length; k++) {
					var key = keys[k];
					var parsed = s[key].parse(v[key]);
					if (parsed !== undefined || Object.prototype.hasOwnProperty.call(v, key)) {
						out[key] = parsed;
					}
				}
				if (loose) {
					var extraKeys = Object.keys(v);
					for (var e = 0; e < extraKeys.length; e++) {
						var ek = extraKeys[e];
						if (!Object.prototype.hasOwnProperty.call(s, ek)) out[ek] = v[ek];
					}
				}
				return out;
			};
		}
		function ZodObject(shape, loose) {
			ZodSchema.call(this, makeObjectCheck(shape, !!loose), { shape: shape || {}, _loose: !!loose });
		}
		ZodObject.prototype = Object.create(ZodSchema.prototype);
		ZodObject.prototype.constructor = ZodObject;
		ZodObject.prototype.passthrough = function () { return new ZodObject(this.shape, true); };
		ZodObject.prototype.loose = function () { return new ZodObject(this.shape, true); };
		ZodObject.prototype.strict = function () { return new ZodObject(this.shape, false); };
		ZodObject.prototype.partial = function () {
			var next = {};
			var keys = Object.keys(this.shape);
			for (var i = 0; i < keys.length; i++) next[keys[i]] = this.shape[keys[i]].optional();
			return new ZodObject(next, this._loose);
		};
		ZodObject.prototype.extend = function (extraShape) {
			return new ZodObject(Object.assign({}, this.shape, extraShape || {}), this._loose);
		};
		ZodObject.prototype.merge = function (other) {
			return new ZodObject(Object.assign({}, this.shape, other && other.shape ? other.shape : {}), this._loose);
		};
		ZodObject.prototype.pick = function (mask) {
			var next = {};
			var keys = Object.keys(mask || {});
			for (var i = 0; i < keys.length; i++) if (mask[keys[i]] && this.shape[keys[i]]) next[keys[i]] = this.shape[keys[i]];
			return new ZodObject(next, this._loose);
		};
		ZodObject.prototype.omit = function (mask) {
			var next = {};
			var keys = Object.keys(this.shape);
			for (var i = 0; i < keys.length; i++) if (!mask || !mask[keys[i]]) next[keys[i]] = this.shape[keys[i]];
			return new ZodObject(next, this._loose);
		};

		var zApi = {
			ZodSchema: ZodSchema,
			ZodObject: ZodObject,
			string: function () { return new ZodSchema(function (v) { if (typeof v !== "string") throw new Error("Expected string"); return v; }); },
			number: function () { return new ZodSchema(function (v) { if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("Expected number"); return v; }); },
			boolean: function () { return new ZodSchema(function (v) { if (typeof v !== "boolean") throw new Error("Expected boolean"); return v; }); },
			bigint: function () { return new ZodSchema(function (v) { return typeof v === "bigint" ? v : BigInt(v); }); },
			date: function () { return new ZodSchema(function (v) { var d = v instanceof Date ? v : new Date(v); if (Number.isNaN(d.getTime())) throw new Error("Invalid date"); return d; }); },
			null: function () { return new ZodSchema(function (v) { if (v !== null) throw new Error("Expected null"); return null; }); },
			undefined: function () { return new ZodSchema(function (v) { if (v !== undefined) throw new Error("Expected undefined"); return undefined; }); },
			any: function () { return new ZodSchema(function (v) { return v; }); },
			unknown: function () { return new ZodSchema(function (v) { return v; }); },
			literal: function (lit) { return new ZodSchema(function (v) { if (v !== lit) throw new Error("Expected literal " + String(lit)); return v; }); },
			enum: function (values) {
				var list = Array.isArray(values) ? values : (values && typeof values === "object" ? Object.values(values) : []);
				return new ZodSchema(function (v) { if (list.indexOf(v) === -1) throw new Error("Invalid enum value: " + String(v)); return v; });
			},
			nativeEnum: function (values) { return zApi.enum(values); },
			array: function (itemSchema) {
				return new ZodSchema(function (v) {
					if (!Array.isArray(v)) throw new Error("Expected array");
					return v.map(function (item) { return itemSchema.parse(item); });
				});
			},
			tuple: function (schemas) {
				return new ZodSchema(function (v) {
					if (!Array.isArray(v)) throw new Error("Expected tuple");
					return (schemas || []).map(function (s, idx) { return s.parse(v[idx]); });
				});
			},
			object: function (shape) { return new ZodObject(shape, false); },
			looseObject: function (shape) { return new ZodObject(shape, true); },
			strictObject: function (shape) { return new ZodObject(shape, false); },
			record: function (keyOrValSchema, maybeValSchema) {
				var keySchema = maybeValSchema ? keyOrValSchema : null;
				var valSchema = maybeValSchema || keyOrValSchema;
				return new ZodSchema(function (v) {
					if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("Expected record object");
					var out = {};
					var keys = Object.keys(v);
					for (var k = 0; k < keys.length; k++) {
						var kk = keySchema ? keySchema.parse(keys[k]) : keys[k];
						out[kk] = valSchema ? valSchema.parse(v[keys[k]]) : v[keys[k]];
					}
					return out;
				});
			},
			union: function (schemas) {
				return new ZodSchema(function (v) {
					var lastErr = new Error("No union variant matched");
					for (var i = 0; i < (schemas || []).length; i++) {
						try { return schemas[i].parse(v); } catch (err) { lastErr = err; }
					}
					throw lastErr;
				});
			},
			discriminatedUnion: function (_disc, schemas) { return zApi.union(schemas); },
			preprocess: function (fn, schema) {
				return new ZodSchema(function (v) { return schema.parse(fn(v)); });
			},
			coerce: {
				string: function () { return new ZodSchema(function (v) { return v == null ? "" : String(v); }); },
				number: function () {
					return new ZodSchema(function (v) {
						var n = Number(v);
						if (!Number.isFinite(n)) throw new Error("Expected finite number");
						return n;
					});
				},
				boolean: function () {
					return new ZodSchema(function (v) {
						if (typeof v === "string") {
							var lower = v.trim().toLowerCase();
							if (lower === "false" || lower === "0" || lower === "") return false;
						}
						return Boolean(v);
					});
				},
				bigint: function () { return new ZodSchema(function (v) { return BigInt(v); }); },
				date: function () { return zApi.date(); }
			},
			prettifyError: function (err) {
				if (!err) return "Validation error";
				if (typeof err === "string") return err;
				if (Array.isArray(err.issues) && err.issues.length > 0) {
					return err.issues.map(function (iss) { return (iss.path && iss.path.length ? iss.path.join(".") + ": " : "") + (iss.message || "Invalid value"); }).join("\\n");
				}
				return err.message || String(err);
			}
		};
		zApi.z = zApi;
		window.z = zApi;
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

const OPEN_TAG_NAME_RE = /<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/y;
const CLOSE_TAG_NAME_RE = /<\/([a-zA-Z][a-zA-Z0-9-]*)(?=[\s>])/y;
const RAW_SCRIPT_CLOSE_RE = /<\/script[\t\n\f\r ]*>/gi;
const RAW_STYLE_CLOSE_RE = /<\/style[\t\n\f\r ]*>/gi;

interface OpenTagMatch {
	tagName: string;
	openTagEnd: number;
	selfClosing: boolean;
}

interface TagEndScan {
	gt: number;
	selfClosing: boolean;
	noMoreGt: boolean;
}

function isHtmlWhitespaceCode(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Quote-aware forward scan for the closing `>` of an HTML tag starting at `start` (right after
 * the tag name). Stops cleanly if an unquoted `<` appears before `>` so unclosed `<div ` tags
 * never swallow an outer closing tag's `>`.
 */
function findTagEnd(text: string, start: number): TagEndScan {
	const len = text.length;
	let quote = 0;
	for (let i = start; i < len; i++) {
		const ch = text.charCodeAt(i);
		if (quote !== 0) {
			if (ch === quote) {
				quote = 0;
			}
			continue;
		}
		if (ch === 34 || ch === 39) {
			// '"' or "'"
			quote = ch;
		} else if (ch === 60) {
			// Unquoted '<' before '>' means this is not a closed tag
			return { gt: -1, selfClosing: false, noMoreGt: false };
		} else if (ch === 62) {
			// '>'
			return {
				gt: i,
				selfClosing: i > start && text.charCodeAt(i - 1) === 47, // '/'
				noMoreGt: false,
			};
		}
	}
	return { gt: -1, selfClosing: false, noMoreGt: quote === 0 };
}

function findRawTextCloseEnd(text: string, from: number, tagName: "script" | "style"): number {
	const re = tagName === "script" ? RAW_SCRIPT_CLOSE_RE : RAW_STYLE_CLOSE_RE;
	re.lastIndex = from;
	const match = re.exec(text);
	return match ? match.index + match[0].length : -1;
}

/**
 * Matches an opening HTML tag starting at `start` in O(tag length) without slicing `text`.
 * Returns `null` if `text[start]` does not begin a valid `<tagName ...>` tag, or `noGt: true`
 * when no `>` character exists anywhere at or after the tag name (allowing callers to abort early).
 */
function matchOpenTagAt(text: string, start: number): { match: OpenTagMatch | null; noGt: boolean } {
	OPEN_TAG_NAME_RE.lastIndex = start;
	const nameMatch = OPEN_TAG_NAME_RE.exec(text);
	if (!nameMatch) {
		return { match: null, noGt: false };
	}
	const afterName = OPEN_TAG_NAME_RE.lastIndex;
	const { gt, selfClosing, noMoreGt } = findTagEnd(text, afterName);
	if (gt === -1) {
		return { match: null, noGt: noMoreGt };
	}
	return {
		match: {
			tagName: nameMatch[1].toLowerCase(),
			openTagEnd: gt + 1,
			selfClosing,
		},
		noGt: false,
	};
}

/**
 * Computes exact matching close-tag end offsets for all `FRAGMENT_CONTAINER_TAGS` in `text`
 * in a single O(N) pass using per-tag LIFO stacks. Skips HTML comments (`<!-- ... -->`),
 * treats `<script>` / `<style>` as HTML5 raw-text elements, and uses quote-aware tag-end
 * scanning so unclosed tags or quoted `>`/`</div>` never corrupt container matching.
 */
function buildContainerCloseTagIndex(text: string): Map<number, number> {
	const closeEndByOpenEnd = new Map<number, number>();
	const stacks = new Map<string, number[]>();
	const len = text.length;
	let pos = 0;

	while (pos < len) {
		const lt = text.indexOf("<", pos);
		if (lt === -1) break;

		// Skip HTML comments `<!-- ... -->`
		if (text.startsWith("<!--", lt)) {
			const commentEnd = text.indexOf("-->", lt + 4);
			if (commentEnd === -1) break;
			pos = commentEnd + 3;
			continue;
		}

		if (lt + 1 < len && text.charCodeAt(lt + 1) === 47) {
			// Potential closing tag `</tagName...>`
			CLOSE_TAG_NAME_RE.lastIndex = lt;
			const closeMatch = CLOSE_TAG_NAME_RE.exec(text);
			if (!closeMatch) {
				pos = lt + 1;
				continue;
			}
			const afterCloseName = CLOSE_TAG_NAME_RE.lastIndex;
			const { gt, noMoreGt } = findTagEnd(text, afterCloseName);
			if (gt === -1) {
				if (noMoreGt) break;
				pos = afterCloseName;
				continue;
			}
			const tagName = closeMatch[1].toLowerCase();
			if (FRAGMENT_CONTAINER_TAGS.has(tagName)) {
				const stack = stacks.get(tagName);
				if (stack && stack.length > 0) {
					const openTagEnd = stack.pop();
					if (openTagEnd !== undefined) {
						closeEndByOpenEnd.set(openTagEnd, gt + 1);
					}
				}
			}
			pos = gt + 1;
			continue;
		}

		// Potential opening tag `<tagName...>`
		OPEN_TAG_NAME_RE.lastIndex = lt;
		const openMatch = OPEN_TAG_NAME_RE.exec(text);
		if (!openMatch) {
			pos = lt + 1;
			continue;
		}
		const afterOpenName = OPEN_TAG_NAME_RE.lastIndex;
		const { gt, selfClosing, noMoreGt } = findTagEnd(text, afterOpenName);
		if (gt === -1) {
			if (noMoreGt) break;
			pos = afterOpenName;
			continue;
		}
		const tagName = openMatch[1].toLowerCase();
		const openTagEnd = gt + 1;

		// HTML5 raw-text elements: scan directly to matching `</script>` or `</style>`
		if (!selfClosing && (tagName === "script" || tagName === "style")) {
			const closeEnd = findRawTextCloseEnd(text, openTagEnd, tagName);
			if (closeEnd === -1) break;
			closeEndByOpenEnd.set(openTagEnd, closeEnd);
			pos = closeEnd;
			continue;
		}

		if (!selfClosing && FRAGMENT_CONTAINER_TAGS.has(tagName)) {
			let stack = stacks.get(tagName);
			if (!stack) {
				stack = [];
				stacks.set(tagName, stack);
			}
			stack.push(openTagEnd);
		}
		pos = openTagEnd;
	}

	return closeEndByOpenEnd;
}

export interface FencedCodeBlockMatch {
	/** Full raw fenced code block text from opening fence line start through closing fence line end (or EOF if unclosed). */
	fullMatch: string;
	/** Fence marker character (` or ~). */
	fenceChar: "`" | "~";
	/** Opening fence length (>= 3). */
	fenceLength: number;
	/** Raw info string after the opening fence characters (excluding line break). */
	infoString: string;
	/** Inner content between the opening fence line break and the closing fence line start (or EOF if unclosed). */
	inner: string;
	/** Whether a matching closing fence line was found. */
	closed: boolean;
}

export interface ReplaceFencedCodeBlocksOptions {
	/**
	 * When true, enables HTML-document-aware closing fence detection for `html`/`htm`/`text`/`txt`/`plaintext`/unlabeled
	 * fences:
	 * - Recognizes inline closing fences on the same line as `</html>` (e.g. `</html>``` `).
	 * - Avoids prematurely closing an HTML document fence on a ```` ``` ```` line inside an unclosed `<script>` or `<style>` block
	 *   when a closing `</html>` and matching fence follow later.
	 */
	htmlAware?: boolean;
}

const FENCE_OPEN_LINE_RE = /^\uFEFF?[ \t]*(`{3,}|~{3,})([^\r\n]*)$/;
const FENCE_CLOSE_LINE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const INLINE_HTML_CLOSE_FENCE_RE = /^(.*<\/html\s*>)[ \t]*(`{3,}|~{3,})[ \t]*$/i;
const HTML_ELIGIBLE_FENCE_LANGS = new Set([
	"",
	"html",
	"htm",
	"html5",
	"text/html",
	"text",
	"txt",
	"plaintext",
	"plain",
]);
const HTML_INLINE_DOC_START_RE = /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i;

function isHtmlEligibleFenceInfo(infoString: string): boolean {
	const trimmed = infoString.replace(/^\uFEFF/, "").trim();
	if (!trimmed) return true;
	if (trimmed.startsWith("<!--") || HTML_INLINE_DOC_START_RE.test(trimmed)) return true;
	const firstToken = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
	return HTML_ELIGIBLE_FENCE_LANGS.has(firstToken);
}

/**
 * Returns true if `snippet` currently ends inside an unclosed `<script>` or `<style>`
 * HTML5 raw-text element.
 */
function isInsideUnclosedRawHtmlTag(snippet: string): boolean {
	const len = snippet.length;
	let pos = 0;
	while (pos < len) {
		const lt = snippet.indexOf("<", pos);
		if (lt === -1) return false;
		if (snippet.startsWith("<!--", lt)) {
			const commentEnd = snippet.indexOf("-->", lt + 4);
			if (commentEnd === -1) return false;
			pos = commentEnd + 3;
			continue;
		}
		OPEN_TAG_NAME_RE.lastIndex = lt;
		const openMatch = OPEN_TAG_NAME_RE.exec(snippet);
		if (!openMatch) {
			pos = lt + 1;
			continue;
		}
		const afterName = OPEN_TAG_NAME_RE.lastIndex;
		const { gt, selfClosing, noMoreGt } = findTagEnd(snippet, afterName);
		if (gt === -1) {
			if (noMoreGt) return false;
			pos = afterName;
			continue;
		}
		const tagName = openMatch[1].toLowerCase();
		const openTagEnd = gt + 1;
		if (!selfClosing && (tagName === "script" || tagName === "style")) {
			const closeEnd = findRawTextCloseEnd(snippet, openTagEnd, tagName);
			if (closeEnd === -1) return true;
			pos = closeEnd;
			continue;
		}
		pos = openTagEnd;
	}
	return false;
}

/**
 * Line-anchored CommonMark-style balanced fenced code block scanner.
 * - Matches opening fences at line start (allowing optional UTF-8 BOM and leading spaces/tabs),
 *   rejecting backticks inside backtick info strings.
 * - Closes on a line-start fence of the same character with length >= opening length.
 * - When `options.htmlAware` is true, also handles inline `</html>``` ` closings and avoids
 *   prematurely closing an HTML document fence on a ```` ``` ```` line inside `<script>`/`<style>`.
 * - Preserves CRLF (`\r\n`) and handles unclosed fences cleanly (extending to EOF with `closed: false`).
 */
export function replaceFencedCodeBlocks(
	text: string,
	replacer: (block: FencedCodeBlockMatch) => string,
	options?: ReplaceFencedCodeBlocksOptions,
): string {
	let out = "";
	let pos = 0;
	const len = text.length;
	const htmlAware = options?.htmlAware === true;

	while (pos < len) {
		const nlIdx = text.indexOf("\n", pos);
		const lineEnd = nlIdx === -1 ? len : nlIdx;
		const contentEnd = lineEnd > pos && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
		const nextLineStart = nlIdx === -1 ? len : nlIdx + 1;
		const lineContent = text.slice(pos, contentEnd);

		const openMatch = FENCE_OPEN_LINE_RE.exec(lineContent);
		if (!openMatch) {
			out += text.slice(pos, nextLineStart);
			pos = nextLineStart;
			continue;
		}

		const fenceRun = openMatch[1];
		const fenceChar = fenceRun[0] as "`" | "~";
		const fenceLength = fenceRun.length;
		const infoString = openMatch[2];

		// CommonMark: backtick fence info strings may not contain backtick characters.
		if (fenceChar === "`" && infoString.includes("`")) {
			out += text.slice(pos, nextLineStart);
			pos = nextLineStart;
			continue;
		}

		const openLineStart = pos;
		const bodyStart = nextLineStart;
		const useHtmlAwareClose = htmlAware && isHtmlEligibleFenceInfo(infoString);
		let scanPos = nextLineStart;
		let closed = false;
		let closeLineStart = len;
		let closeContentEnd = len;
		let closeNextLineStart = len;
		let inlineCloseTail = "";

		while (scanPos < len) {
			const cNlIdx = text.indexOf("\n", scanPos);
			const cLineEnd = cNlIdx === -1 ? len : cNlIdx;
			const cContentEnd = cLineEnd > scanPos && text[cLineEnd - 1] === "\r" ? cLineEnd - 1 : cLineEnd;
			const cNextLineStart = cNlIdx === -1 ? len : cNlIdx + 1;
			const cLineContent = text.slice(scanPos, cContentEnd);

			const closeMatch = FENCE_CLOSE_LINE_RE.exec(cLineContent);
			if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLength) {
				if (useHtmlAwareClose) {
					const soFar = text.slice(bodyStart, scanPos);
					if (isInsideUnclosedRawHtmlTag(soFar) && /<\/html\s*>/i.test(text.slice(cNextLineStart))) {
						scanPos = cNextLineStart;
						continue;
					}
				}
				closed = true;
				closeLineStart = scanPos;
				closeContentEnd = cContentEnd;
				closeNextLineStart = cNextLineStart;
				break;
			}

			if (useHtmlAwareClose) {
				const inlineCloseMatch = INLINE_HTML_CLOSE_FENCE_RE.exec(cLineContent);
				if (inlineCloseMatch && inlineCloseMatch[2][0] === fenceChar && inlineCloseMatch[2].length >= fenceLength) {
					closed = true;
					closeLineStart = scanPos;
					inlineCloseTail = inlineCloseMatch[1];
					closeContentEnd = cContentEnd;
					closeNextLineStart = cNextLineStart;
					break;
				}
			}

			scanPos = cNextLineStart;
		}

		const fullMatch = text.slice(openLineStart, closed ? closeContentEnd : len);
		const inner = closed ? `${text.slice(bodyStart, closeLineStart)}${inlineCloseTail}` : text.slice(bodyStart, len);
		out += replacer({
			fullMatch,
			fenceChar,
			fenceLength,
			infoString,
			inner,
			closed,
		});
		if (closed) {
			out += text.slice(closeContentEnd, closeNextLineStart);
			pos = closeNextLineStart;
		} else {
			pos = len;
		}
	}

	return out;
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
	const protectedText = replaceFencedCodeBlocks(working, (block) => {
		const idx = fences.length;
		fences.push(block.fullMatch);
		return `\uE010FENCE_${idx}\uE011`;
	});

	const restoreFences = (value: string): string =>
		value.replace(/\uE010FENCE_(\d+)\uE011/g, (_m, idxStr: string) => fences[Number(idxStr)] ?? "");

	const closeTagIndex = buildContainerCloseTagIndex(protectedText);
	let out = "";
	let pos = 0;
	const len = protectedText.length;

	while (pos < len) {
		const lt = protectedText.indexOf("<", pos);
		if (lt === -1) {
			out += protectedText.slice(pos);
			break;
		}

		// Preserve HTML comments verbatim so commented-out tags are never extracted
		if (protectedText.startsWith("<!--", lt)) {
			const commentEnd = protectedText.indexOf("-->", lt + 4);
			if (commentEnd === -1) {
				out += protectedText.slice(pos);
				break;
			}
			out += protectedText.slice(pos, commentEnd + 3);
			pos = commentEnd + 3;
			continue;
		}

		// Parse opening tag name without slicing `protectedText`
		const { match: tagMatch, noGt } = matchOpenTagAt(protectedText, lt);
		if (noGt) {
			out += protectedText.slice(pos);
			break;
		}
		if (!tagMatch) {
			out += protectedText.slice(pos, lt + 1);
			pos = lt + 1;
			continue;
		}

		const { tagName, openTagEnd, selfClosing } = tagMatch;
		if (!FRAGMENT_CONTAINER_TAGS.has(tagName)) {
			out += protectedText.slice(pos, openTagEnd);
			pos = openTagEnd;
			continue;
		}

		let blockEnd = selfClosing ? openTagEnd : (closeTagIndex.get(openTagEnd) ?? -1);
		if (blockEnd === -1) {
			out += protectedText.slice(pos, openTagEnd);
			pos = openTagEnd;
			continue;
		}

		// Merge consecutive sibling HTML container tags (e.g. `<style>...</style>\n<div...>...</div>\n<script>...</script>`)
		while (blockEnd < len) {
			let nextPos = blockEnd;
			while (nextPos < len && isHtmlWhitespaceCode(protectedText.charCodeAt(nextPos))) {
				nextPos++;
			}
			if (nextPos >= len || protectedText.charCodeAt(nextPos) !== 60) break; // '<'
			const { match: nextTagMatch } = matchOpenTagAt(protectedText, nextPos);
			if (!nextTagMatch) break;
			if (!FRAGMENT_CONTAINER_TAGS.has(nextTagMatch.tagName)) break;
			const nextEnd = nextTagMatch.selfClosing
				? nextTagMatch.openTagEnd
				: (closeTagIndex.get(nextTagMatch.openTagEnd) ?? -1);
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
			out += protectedText.slice(pos, blockEnd);
			pos = blockEnd;
		}
	}

	return restoreFences(out);
}
