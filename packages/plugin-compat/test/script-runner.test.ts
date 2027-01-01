import vm from "node:vm";
import {
	extractIframeBlocks,
	generateIframeClientShim,
	injectInitialIframeStorage,
	isEsModuleScript,
	wrapIframeHtml,
	wrapTavernHelperScriptHtml,
} from "@pi-sillytavern/plugin-compat";
import { describe, expect, it } from "vitest";

describe("Tavern Helper script runner & styled HTML fragment extraction", () => {
	it("detects ES module syntax accurately while ignoring comments and strings", () => {
		expect(isEsModuleScript("import 'https://testingcf.jsdelivr.net/gh/example/mod.js';")).toBe(true);
		expect(isEsModuleScript("import { foo } from 'https://example.com/foo.js';\nconsole.log(foo);")).toBe(true);
		expect(isEsModuleScript("export const x = 1;")).toBe(true);

		// Classic scripts or comments mentioning import should NOT be flagged as ESM
		expect(isEsModuleScript("// import 'https://example.com/a.js'\nconsole.log('classic');")).toBe(false);
		expect(isEsModuleScript("const msg = \"import 'https://example.com/a.js'\"; console.log(msg);")).toBe(false);
		expect(isEsModuleScript("console.log('hello');")).toBe(false);
	});

	it('wraps ES module scripts with <script type="module"> and classic scripts with <script> without blocking CSP', () => {
		const esmHtml = wrapTavernHelperScriptHtml({
			id: "th-esm-1",
			name: "External ESM",
			content: "import 'https://example.com/lib.js';\nconsole.log('ok');",
		});
		expect(esmHtml).toContain('<script type="module"');
		expect(esmHtml).toContain('id="extensions_settings"');
		expect(esmHtml).not.toContain("Content-Security-Policy");
		expect(esmHtml).toContain("script_status");

		const classicHtml = wrapTavernHelperScriptHtml({
			id: "th-classic-1",
			name: "Classic Script",
			content: "window.TavernHelper.eventEmit('classic_ready');",
		});
		expect(classicHtml).not.toContain('<script type="module"');
		expect(classicHtml).toContain("window.TavernHelper.eventEmit");
	});

	it("extracts regex-produced styled HTML fragments into iframe blocks while preserving fenced code and RisuAI inline buttons", () => {
		const input = [
			"欢迎来到学院。",
			'<style>.kuro-hud{background:#111;color:#fff;padding:12px}</style><div class="kuro-hud"><h3>状态栏</h3><p>HP: 100</p></div>',
			"```html\n<div>keep inside fence</div>\n```",
			'<button type="button" class="risu-trigger-btn" data-risu-trigger="ping">Ping</button>',
		].join("\n\n");

		const extracted = extractIframeBlocks(input);
		expect(extracted.blocks).toHaveLength(1);
		expect(extracted.blocks[0].html).toContain('class="kuro-hud"');
		expect(extracted.blocks[0].html).toContain("状态栏");
		expect(wrapIframeHtml(extracted.blocks[0].html)).toContain("window.TavernHelper");
		expect(extracted.textWithPlaceholders).toContain("```html\n<div>keep inside fence</div>\n```");
		expect(extracted.textWithPlaceholders).toContain('class="risu-trigger-btn"');
	});

	it("injects jQuery-lite, SillyTavern.getContext(), updateVariablesWith, setChatMessage, eventOff, errorCatched, and builtin into the iframe client shim", () => {
		const shim = generateIframeClientShim({
			scriptId: "s-1",
			scriptName: "Test Script",
			contextSnapshot: {
				characterId: "char-1",
				userName: "Player",
				characterName: "Kuro",
				chatMessages: [{ name: "Kuro", is_user: false, mes: "Hello <script>alert(1)</script>" }],
			},
		});

		expect(shim).not.toContain("</script>");
		expect(shim).toContain("window.$ = jQueryLite");
		expect(shim).toContain("window.jQuery = jQueryLite");
		expect(shim).toContain("window.SillyTavern");
		expect(shim).toContain("saveSettingsDebounced");
		expect(shim).toContain("eventSource");
		expect(shim).toContain("event_types");
		expect(shim).toContain("updateVariablesWith");
		expect(shim).toContain("setChatMessage");
		expect(shim).toContain("eventOff");
		expect(shim).toContain("errorCatched");
		expect(shim).toContain("builtin");
		expect(shim).toContain("getGlobalWorldbookNames");
	});

	it("escapes </script> injection payloads in script name, id, and targetOrigin inside statusReporter", () => {
		const html = wrapTavernHelperScriptHtml(
			{
				id: "bad</script><svg onload=alert(1)>",
				name: "Bad</script><img src=x>",
				content: "console.log('</script>');",
			},
			{ targetOrigin: "https://example.com/</script><img src=y>" },
		);

		expect(html).not.toContain("</script><img");
		expect(html).not.toContain("</script><svg");
		expect(html).toContain("\\u003c/script\\u003e\\u003cimg src=x\\u003e");
		// Exactly 4 script blocks: shim, vendor Vue, statusReporter, user script
		expect(html.match(/<\/script>/gi)?.length).toBe(4);
	});

	it("restores fenced code placeholders inside extracted styled HTML fragments", () => {
		const input = '<div class="kuro-card"><h3>Code</h3>\n```js\nconst a = 1;\n```\n</div>';
		const extracted = extractIframeBlocks(input);
		expect(extracted.blocks).toHaveLength(1);
		expect(extracted.blocks[0].html).toContain("```js\nconst a = 1;\n```");
		expect(extracted.blocks[0].html).not.toContain("\uE010FENCE_");
	});

	it("installs opaque-origin localStorage and sessionStorage shims when native access throws SecurityError", () => {
		const shim = generateIframeClientShim({
			scriptId: "shujuku-1",
			contextSnapshot: { characterId: "char-kuro" },
		});
		const posted: Array<Record<string, unknown>> = [];
		const win: Record<string, unknown> = {
			addEventListener: () => {},
			removeEventListener: () => {},
			parent: {
				postMessage: (msg: Record<string, unknown>) => posted.push(msg),
			},
			setTimeout,
			clearTimeout,
		};
		Object.defineProperty(win, "localStorage", {
			get() {
				throw new Error("SecurityError: Failed to read 'localStorage' from 'Window'");
			},
			configurable: true,
		});
		Object.defineProperty(win, "sessionStorage", {
			get() {
				throw new Error("SecurityError: Failed to read 'sessionStorage' from 'Window'");
			},
			configurable: true,
		});
		win.window = win;
		const ctx = vm.createContext(win);
		vm.runInContext(shim, ctx);

		// Should not throw SecurityError and should support Storage API + postMessage sync
		const readBack = vm.runInContext(
			`
			window.localStorage.setItem("shujuku_key", "v1");
			window.sessionStorage.setItem("sess_key", "s1");
			({
				local: window.localStorage.getItem("shujuku_key"),
				localLen: window.localStorage.length,
				session: window.sessionStorage.getItem("sess_key"),
			})
			`,
			ctx,
		);
		expect(readBack).toEqual({ local: "v1", localLen: 1, session: "s1" });
		expect(
			posted.some(
				(m) =>
					m.__piStRpc === true &&
					m.kind === "storage_sync" &&
					m.op === "set" &&
					m.key === "shujuku_key" &&
					m.value === "v1",
			),
		).toBe(true);
	});

	it("relays initializeGlobal and waitGlobalInitialized across separate iframes via host postMessage hub", async () => {
		const shim = generateIframeClientShim({ scriptId: "hub-test" });

		type MsgListener = (ev: { data: unknown }) => void;
		const createSandboxIframe = (id: string) => {
			const listeners: MsgListener[] = [];
			const win: Record<string, unknown> = {
				id,
				addEventListener: (ev: string, fn: MsgListener) => {
					if (ev === "message") listeners.push(fn);
				},
				removeEventListener: () => {},
				parent: {
					postMessage: (msg: Record<string, unknown>) => hostOnMessage(id, msg),
				},
				setTimeout,
				clearTimeout,
			};
			win.window = win;
			const ctx = vm.createContext(win);
			vm.runInContext(shim, ctx);
			return {
				id,
				ctx,
				deliver: (msg: unknown) => {
					for (const fn of listeners) fn({ data: msg });
				},
			};
		};

		const globals = new Map<string, { ownerId: string; methods: string[]; snapshot: Record<string, unknown> }>();
		const pendingCalls = new Map<string, string>();
		const frames = new Map<string, ReturnType<typeof createSandboxIframe>>();

		const hostOnMessage = (fromId: string, msg: Record<string, unknown>) => {
			if (msg?.__piStRpc !== true) return;
			if (msg.kind === "global_init" && typeof msg.name === "string") {
				const rec = {
					ownerId: fromId,
					methods: Array.isArray(msg.methods) ? (msg.methods as string[]) : [],
					snapshot: (msg.snapshot && typeof msg.snapshot === "object" ? msg.snapshot : {}) as Record<string, unknown>,
				};
				globals.set(msg.name, rec);
				for (const [id, frame] of frames.entries()) {
					if (id === fromId) continue;
					frame.deliver({
						__piStRpc: true,
						kind: "global_available",
						name: msg.name,
						methods: rec.methods,
						snapshot: rec.snapshot,
					});
				}
			} else if (msg.kind === "global_wait" && typeof msg.name === "string") {
				const existing = globals.get(msg.name);
				if (existing && existing.ownerId !== fromId) {
					frames.get(fromId)?.deliver({
						__piStRpc: true,
						kind: "global_available",
						name: msg.name,
						methods: existing.methods,
						snapshot: existing.snapshot,
					});
				}
			} else if (msg.kind === "global_call" && typeof msg.id === "string" && typeof msg.name === "string") {
				const rec = globals.get(msg.name);
				if (!rec) return;
				pendingCalls.set(msg.id, fromId);
				frames.get(rec.ownerId)?.deliver({
					__piStRpc: true,
					kind: "global_invoke",
					id: msg.id,
					name: msg.name,
					method: msg.method,
					args: msg.args,
				});
			} else if (msg.kind === "global_invoke_result" && typeof msg.id === "string") {
				const callerId = pendingCalls.get(msg.id);
				if (!callerId) return;
				pendingCalls.delete(msg.id);
				frames.get(callerId)?.deliver({
					__piStRpc: true,
					kind: "global_call_result",
					id: msg.id,
					result: msg.result,
					error: msg.error,
				});
			}
		};

		const frameA = createSandboxIframe("runner-A");
		const frameB = createSandboxIframe("widget-B");
		frames.set("runner-A", frameA);
		frames.set("widget-B", frameB);

		// Frame B waits BEFORE Frame A initializes CustomApi
		const waitPromise = vm.runInContext('window.waitGlobalInitialized("CustomApi", 2000)', frameB.ctx) as Promise<{
			version: number;
			ping: (x: string) => Promise<string>;
		}>;

		// Frame A initializes CustomApi
		vm.runInContext(
			'window.initializeGlobal("CustomApi", { version: 3, ping: function (x) { return "pong:" + x; } })',
			frameA.ctx,
		);

		const remoteApi = await waitPromise;
		expect(remoteApi.version).toBe(3);
		expect(await remoteApi.ping("hello")).toBe("pong:hello");

		// External MagVarUpdate initializing "Mvu" in Frame A supersedes fallback in Frame B
		vm.runInContext(
			'window.initializeGlobal("Mvu", { source: "MagVarUpdate", customMethod: function (n) { return n * 2; } })',
			frameA.ctx,
		);
		const mvuInB = (await vm.runInContext('window.waitGlobalInitialized("Mvu", 500)', frameB.ctx)) as {
			source: string;
			customMethod: (n: number) => Promise<number>;
		};
		expect(mvuInB.source).toBe("MagVarUpdate");
		expect(await mvuInB.customMethod(21)).toBe(42);
	});

	it("synchronously bootstraps localStorage and sessionStorage before script line 1 and protects boot writes from late hydration (P1-7)", () => {
		const wrapped = wrapTavernHelperScriptHtml({
			id: "boot-storage-1",
			name: "Boot Storage",
			content: "console.log(localStorage.getItem('theme'));",
		});
		const injected = injectInitialIframeStorage(wrapped, {
			local: { theme: "crimson", evil: "</script><img src=x>" },
			session: { activeTab: "inventory" },
		});
		expect(injected).toContain("data-pi-st-storage-bootstrap");
		expect(injected).not.toContain("</script><img");
		// Bootstrap tag must appear BEFORE the client shim
		expect(injected.indexOf("data-pi-st-storage-bootstrap")).toBeLessThan(injected.indexOf("__piStShimInstalled"));
		// Re-injecting replaces the previous bootstrap tag cleanly (idempotent on reload)
		const reinjected = injectInitialIframeStorage(injected, { local: { theme: "midnight" } });
		expect(reinjected.match(/data-pi-st-storage-bootstrap/g)?.length).toBe(1);
		expect(reinjected).toContain("midnight");
		expect(reinjected).not.toContain("crimson");

		// Execute bootstrap + client shim inside opaque-origin VM sandbox
		const shim = generateIframeClientShim({
			scriptId: "boot-storage-1",
			contextSnapshot: { characterId: "char-kuro" },
		});
		const listeners: Array<(ev: { data: unknown }) => void> = [];
		const posted: Array<Record<string, unknown>> = [];
		const win: Record<string, unknown> = {
			__piStInitialStorage: {
				local: { theme: "crimson", persisted: "keep-me" },
				session: { activeTab: "inventory" },
			},
			addEventListener: (ev: string, fn: (ev: { data: unknown }) => void) => {
				if (ev === "message") listeners.push(fn);
			},
			removeEventListener: () => {},
			parent: {
				postMessage: (msg: Record<string, unknown>) => posted.push(msg),
			},
			setTimeout,
			clearTimeout,
		};
		for (const prop of ["localStorage", "sessionStorage"]) {
			Object.defineProperty(win, prop, {
				get() {
					throw new Error(`SecurityError: opaque origin ${prop}`);
				},
				configurable: true,
			});
		}
		win.window = win;
		const ctx = vm.createContext(win);
		vm.runInContext(shim, ctx);

		// Line 1 reads persisted values synchronously before any postMessage hydration arrives
		const bootRead = vm.runInContext(
			`
			var t0 = window.localStorage.getItem("theme");
			var s0 = window.sessionStorage.getItem("activeTab");
			window.localStorage.setItem("theme", "user-updated");
			({ t0: t0, s0: s0 })
			`,
			ctx,
		);
		expect(bootRead).toEqual({ t0: "crimson", s0: "inventory" });

		// A late stale storage_hydrate must NOT clobber the key written during boot
		for (const fn of listeners) {
			fn({
				data: {
					__piStRpc: true,
					kind: "storage_hydrate",
					scope: "local",
					entries: { theme: "stale-old", lateKey: "from-hydrate" },
				},
			});
		}
		const afterHydrate = vm.runInContext(
			`({ theme: window.localStorage.getItem("theme"), lateKey: window.localStorage.getItem("lateKey") })`,
			ctx,
		);
		expect(afterHydrate).toEqual({ theme: "user-updated", lateKey: "from-hydrate" });
	});

	it("waits past 120ms for slow CDN Mvu init, falls back on global_not_found, and keeps remote Mvu.getMvuVariable sync & setMvuVariable in-place (P1-8)", async () => {
		const shim = generateIframeClientShim({ scriptId: "mvu-p1-8" });
		type MsgListener = (ev: { data: unknown }) => void;

		const frames = new Map<string, { ctx: vm.Context; deliver: (msg: unknown) => void }>();
		const pendingCalls = new Map<string, { callerId: string; ownerId: string }>();
		const globals = new Map<string, { ownerId: string; methods: string[]; snapshot: Record<string, unknown> }>();
		const remotePersisted: Array<unknown[]> = [];

		const createFrame = (id: string) => {
			const listeners: MsgListener[] = [];
			const win: Record<string, unknown> = {
				id,
				addEventListener: (ev: string, fn: MsgListener) => {
					if (ev === "message") listeners.push(fn);
				},
				removeEventListener: () => {},
				parent: {
					postMessage: (msg: Record<string, unknown>) => {
						if (msg?.__piStRpc !== true) return;
						if (msg.kind === "global_init" && typeof msg.name === "string") {
							const rec = {
								ownerId: id,
								methods: Array.isArray(msg.methods) ? (msg.methods as string[]) : [],
								snapshot: (msg.snapshot && typeof msg.snapshot === "object" ? msg.snapshot : {}) as Record<
									string,
									unknown
								>,
							};
							globals.set(msg.name, rec);
							for (const [fid, f] of frames.entries()) {
								if (fid === id) continue;
								f.deliver({
									__piStRpc: true,
									kind: "global_available",
									name: msg.name,
									methods: rec.methods,
									snapshot: rec.snapshot,
								});
							}
						} else if (msg.kind === "global_call" && typeof msg.id === "string" && typeof msg.name === "string") {
							const rec = globals.get(msg.name);
							if (!rec) return;
							pendingCalls.set(msg.id, { callerId: id, ownerId: rec.ownerId });
							frames.get(rec.ownerId)?.deliver({
								__piStRpc: true,
								kind: "global_invoke",
								id: msg.id,
								name: msg.name,
								method: msg.method,
								args: msg.args,
							});
						} else if (msg.kind === "global_invoke_result" && typeof msg.id === "string") {
							const call = pendingCalls.get(msg.id);
							if (!call || call.ownerId !== id) return;
							pendingCalls.delete(msg.id);
							frames.get(call.callerId)?.deliver({
								__piStRpc: true,
								kind: "global_call_result",
								id: msg.id,
								result: msg.result,
								error: msg.error,
							});
						}
					},
				},
				setTimeout,
				clearTimeout,
				__recordPersist: (...args: unknown[]) => remotePersisted.push(args),
			};
			win.window = win;
			const ctx = vm.createContext(win);
			vm.runInContext(shim, ctx);
			const frame = {
				ctx,
				deliver: (msg: unknown) => {
					for (const fn of listeners) fn({ data: msg });
				},
			};
			frames.set(id, frame);
			return frame;
		};

		const runner = createFrame("mvu-runner");
		const widget = createFrame("mvu-widget");

		// Start waiting for Mvu BEFORE slow CDN ESM boots (>120ms)
		const waitPromise = vm.runInContext('window.waitGlobalInitialized("Mvu", 2000)', widget.ctx) as Promise<{
			source?: string;
			getMvuVariable: (data: Record<string, unknown>, path: string, def?: unknown) => unknown;
			setMvuVariable: (data: Record<string, unknown>, path: string, val: unknown, opt?: unknown) => Promise<unknown>;
		}>;

		// Delay 180ms (past the old 120ms hardcoded fallback timer) before runner registers real Mvu
		await new Promise((resolve) => setTimeout(resolve, 180));
		vm.runInContext(
			`window.initializeGlobal("Mvu", {
				source: "RealCDNMagVarUpdate",
				getMvuVariable: function (d, p) { return d && d[p]; },
				setMvuVariable: function (d, p, v) { window.__recordPersist(p, v); return { ok: true, path: p, value: v }; }
			})`,
			runner.ctx,
		);

		const mvu = await waitPromise;
		// Must resolve to the REAL CDN Mvu, NOT the fallback shim!
		expect(mvu.source).toBe("RealCDNMagVarUpdate");

		// getMvuVariable MUST be synchronous on local mvuData (NOT a Promise!)
		const localData: Record<string, unknown> = { stat_data: { hp: 85, mana: 40 } };
		const hp = mvu.getMvuVariable(localData, "hp", 0);
		expect(hp).toBe(85);
		expect(hp).not.toBeInstanceOf(Promise);

		// setMvuVariable MUST mutate localData synchronously in-place AND forward async persistence
		const persistPromise = mvu.setMvuVariable(localData, "hp", 42);
		expect((localData.stat_data as Record<string, unknown>).hp).toBe(42);
		const persistResult = await persistPromise;
		expect(persistResult).toEqual({ ok: true, path: "hp", value: 42 });
		expect(remotePersisted).toEqual([["hp", 42]]);

		// Verify explicit global_not_found resolves a fresh frame to fallback Mvu
		const lonelyWidget = createFrame("lonely-widget");
		const fallbackPromise = vm.runInContext('window.waitGlobalInitialized("Mvu", 2000)', lonelyWidget.ctx) as Promise<{
			events?: { VARIABLE_INITIALIZED?: string };
		}>;
		lonelyWidget.deliver({ __piStRpc: true, kind: "global_not_found", name: "Mvu" });
		const fallbackMvu = await fallbackPromise;
		expect(fallbackMvu.events?.VARIABLE_INITIALIZED).toBe("mag_variable_initialized");
	});

	it("emits ResizeObserver, window resize, and host script_ui_remeasure hooks in wrapped script HTML", () => {
		const wrapped = wrapTavernHelperScriptHtml({
			id: "ui-remeasure-1",
			name: "UI Remeasure Script",
			content: `document.getElementById("extensions_settings").innerHTML = "<div style='height:260px'>HUD</div>";`,
		});
		expect(wrapped).toContain("ResizeObserver");
		expect(wrapped).toContain("ro.observe(container)");
		expect(wrapped).toContain("ro.observe(document.body)");
		expect(wrapped).toContain('window.addEventListener("resize"');
		expect(wrapped).toContain('d.kind === "script_ui_remeasure"');
		expect(wrapped).toContain("checkExtensionsSettingsUi(true)");
	});
});
