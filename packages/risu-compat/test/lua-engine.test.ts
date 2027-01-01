import { describe, expect, it } from "vitest";
import { InMemoryTriggerHost, RisuLuaEngine } from "../src/index.ts";

describe("RisuLuaEngine (wasmoon Lua 5.4 sandbox)", () => {
	it("executes onStart, onInput, onOutput, and onButtonClick with variables, state, and chat APIs", async () => {
		const host = new InMemoryTriggerHost({
			name: "Lyra",
			description: "Chief Archivist",
			personaName: "Traveler",
			personaDescription: "Curious explorer",
			chat: [
				{ role: "char", data: "Welcome to the archive." },
				{ role: "user", data: "Tell me about the stars." },
			],
			lorebooks: [
				{
					key: "stars, nebula",
					comment: "Star Atlas",
					content: "The Star Atlas catalogs 10,000 worlds.",
					insertorder: 10,
					alwaysActive: false,
					selective: false,
				},
			],
		});

		const engine = new RisuLuaEngine({ timeoutMs: 2000, triggerId: "test-lua" });
		try {
			await engine.loadScript(
				`
				function onStart(id)
					setChatVar(id, "turns", "0")
					setState(id, "stats", { hp = 100, inventory = { "lantern", "map" } })
					setGlobalVar(id, "world_seed", "alpha-7")
				end

				function onInput(id)
					local lastUser = getUserLastMessage(id)
					setChatVar(id, "last_user_seen", lastUser)
					local lastMsg = getChat(id, -1)
					setChatVar(id, "last_role", lastMsg.role)
				end

				function onOutput(id)
					local count = tonumber(getChatVar(id, "turns")) or 0
					setChatVar(id, "turns", tostring(count + 1))

					local stats = getState(id, "stats")
					stats.hp = stats.hp - 15
					setState(id, "stats", stats)

					local greeting = cbs("{{char}} greets {{user}} with turns={{getvar::turns}}")
					setChatVar(id, "cbs_out", greeting)

					local books = getLoreBooks(id, "stars")
					setChatVar(id, "lore_count", tostring(#books))
					upsertLocalLoreBook(id, "Dynamic Note", "Discovered secret corridor.", { key = "corridor", alwaysActive = true })

					log("onOutput completed", count + 1)
				end

				function onButtonClick(id, data)
					addChat(id, "char", "Manual button triggered: " .. tostring(data))
					alertNormal(id, "Triggered " .. tostring(data))
				end
				`,
				host,
			);

			await engine.callLifecycle("onStart", host);
			expect(host.getChatVar("turns")).toBe("0");
			expect(host.getState("stats")).toEqual({ hp: 100, inventory: ["lantern", "map"] });
			expect(host.getGlobalVar("world_seed")).toBe("alpha-7");

			await engine.callLifecycle("onInput", host);
			expect(host.getChatVar("last_user_seen")).toBe("Tell me about the stars.");
			expect(host.getChatVar("last_role")).toBe("user");

			await engine.callLifecycle("onOutput", host);
			expect(host.getChatVar("turns")).toBe("1");
			expect(host.getState("stats")).toEqual({ hp: 85, inventory: ["lantern", "map"] });
			expect(host.getChatVar("cbs_out")).toBe("Lyra greets Traveler with turns=1");
			expect(host.getChatVar("lore_count")).toBe("1");
			expect(host.getLoreBooks("Dynamic Note")).toHaveLength(1);
			expect(engine.getLogs()).toContain("onOutput completed 1");

			await engine.callLifecycle("onButtonClick", host, "inspect-panel");
			expect(host.getChat(-1)?.data).toBe("Manual button triggered: inspect-panel");
			expect(host.alerts).toContainEqual({ type: "normal", message: "Triggered inspect-panel" });
		} finally {
			engine.dispose();
		}
	});

	it("supports chat mutation APIs (setChat, setChatRole, insertChat, removeChat, cutChat, getFullChat, setFullChat)", async () => {
		const host = new InMemoryTriggerHost({
			chat: [
				{ role: "char", data: "msg0" },
				{ role: "user", data: "msg1" },
				{ role: "char", data: "msg2" },
			],
		});

		const engine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			await engine.loadScript(
				`
				function onOutput(id)
					setChat(id, 1, "msg1-edited")
					setChatRole(id, 1, "char")
					insertChat(id, 0, "system", "prelude")
					local full = getFullChat(id)
					setChatVar(id, "len_after_insert", tostring(#full))
					removeChat(id, 0)
					cutChat(id, 0, 2)
					setChatVar(id, "final_len", tostring(getChatLength(id)))
				end
				`,
				host,
			);

			await engine.callLifecycle("onOutput", host);
			expect(host.getChatVar("len_after_insert")).toBe("4");
			expect(host.getChatVar("final_len")).toBe("2");
			expect(host.getFullChat().map((m) => `${m.role}:${m.data}`)).toEqual(["char:msg0", "char:msg1-edited"]);

			// Test setFullChat
			await engine.eval(
				`setFullChat("t", { { role = "user", data = "fresh-1" }, { role = "char", data = "fresh-2" } })`,
				host,
			);
			expect(host.getFullChat().map((m) => `${m.role}:${m.data}`)).toEqual(["user:fresh-1", "char:fresh-2"]);
		} finally {
			engine.dispose();
		}
	});

	it("supports listenEdit hooks (editDisplay, editInput, editOutput, editRequest) and async/await", async () => {
		const host = new InMemoryTriggerHost({
			name: "Aria",
			chatVars: { badge: "VIP" },
			onAlertInput: async (prompt) => `answered:${prompt}`,
		});

		const engine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			await engine.loadScript(
				`
				listenEdit("editDisplay", function(id, text)
					return "[" .. getChatVar(id, "badge") .. "] " .. text
				end)

				listenEdit("editInput", function(id, text)
					return text .. " (checked)"
				end)

				listenEdit("editOutput", function(id, text)
					return string.gsub(text, "foo", "bar")
				end)

				onButtonClick = async(function(id, data)
					local reply = await(alertInput(id, data))
					setChatVar(id, "async_reply", reply)
				end)
				`,
				host,
			);

			expect(await engine.runEditHooks("editDisplay", "Hello world", host)).toBe("[VIP] Hello world");
			expect(await engine.runEditHooks("editInput", "Hi there", host)).toBe("Hi there (checked)");
			expect(await engine.runEditHooks("editOutput", "say foo now", host)).toBe("say bar now");

			await engine.callLifecycle("onButtonClick", host, "ask-name");
			expect(host.getChatVar("async_reply")).toBe("answered:ask-name");
		} finally {
			engine.dispose();
		}
	});

	it("blocks dangerous Lua globals in the sandbox while preserving safe stdlib", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			await engine.init(host);
			const audit = (await engine.eval(
				`
				return {
					io_nil = (io == nil),
					package_nil = (package == nil),
					require_nil = (require == nil),
					dofile_nil = (dofile == nil),
					loadfile_nil = (loadfile == nil),
					debug_nil = (debug == nil),
					os_execute_nil = (os.execute == nil),
					os_remove_nil = (os.remove == nil),
					os_rename_nil = (os.rename == nil),
					os_exit_nil = (os.exit == nil),
					os_getenv_nil = (os.getenv == nil),
					os_tmpname_nil = (os.tmpname == nil),
					safe_time = (type(os.time()) == "number"),
					safe_math = (math.floor(3.9) == 3),
					safe_string = (string.upper("ok") == "OK"),
					safe_json = (json.decode(json.encode({ a = 42 })).a == 42),
				}
				`,
				host,
			)) as Record<string, boolean>;

			expect(audit.io_nil).toBe(true);
			expect(audit.package_nil).toBe(true);
			expect(audit.require_nil).toBe(true);
			expect(audit.dofile_nil).toBe(true);
			expect(audit.loadfile_nil).toBe(true);
			expect(audit.debug_nil).toBe(true);
			expect(audit.os_execute_nil).toBe(true);
			expect(audit.os_remove_nil).toBe(true);
			expect(audit.os_rename_nil).toBe(true);
			expect(audit.os_exit_nil).toBe(true);
			expect(audit.os_getenv_nil).toBe(true);
			expect(audit.os_tmpname_nil).toBe(true);
			expect(audit.safe_time).toBe(true);
			expect(audit.safe_math).toBe(true);
			expect(audit.safe_string).toBe(true);
			expect(audit.safe_json).toBe(true);
		} finally {
			engine.dispose();
		}
	});

	it("aborts infinite loops via timeout protection without hanging or leaking", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 120 });
		try {
			await expect(engine.loadScript("while true do end", host)).rejects.toThrow(/timed out/i);
		} finally {
			engine.dispose();
		}
		expect(engine.isDisposed).toBe(true);
	});

	it("prevents Object.prototype and Array.prototype pollution from Lua while preserving host APIs", async () => {
		const host = new InMemoryTriggerHost({
			chat: [{ role: "user", data: "hello" }],
			state: { obj: { hp: 100 } },
			lorebooks: [
				{
					key: "hello",
					comment: "Greeting",
					content: "Lore entry",
					insertorder: 1,
					alwaysActive: true,
					selective: false,
				},
			],
		});

		const engine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			await engine.init(host);

			// Attempt every JS proxy prototype-pollution vector inside pcall so the script completes
			const exploitAudit = (await engine.eval(
				`
				local results = {}
				local vectors = {
					json_proto = function() json.__proto__.polluted = 1 end,
					json_decode_proto = function() json.decode("{}").__proto__.polluted = 1 end,
					get_chat_proto = function() getChat("t", 0).__proto__.polluted = 1 end,
					get_full_chat_proto = function() getFullChat("t").__proto__.__proto__.polluted = 1 end,
					get_lorebooks_proto = function() getLoreBooks("t").__proto__.__proto__.polluted = 1 end,
					load_lorebooks_proto = function() loadLoreBooks("t").__proto__.__proto__.polluted = 1 end,
					get_state_proto = function() getState("t", "obj").__proto__.polluted = 1 end,
				}
				for name, fn in pairs(vectors) do
					local ok = pcall(fn)
					results[name] = ok
				end

				-- Also attempt passing forbidden prototype keys from Lua tables back into JS
				setState("t", "payload", {
					["__proto__"] = { polluted = 1 },
					constructor = { polluted = 1 },
					prototype = { polluted = 1 },
					safe = "ok",
				})
				setState("t", "__proto__", { polluted = 1 })
				setChatVar("t", "__proto__", "polluted")

				local encoded = json.encode({
					["__proto__"] = { polluted = 1 },
					constructor = { polluted = 1 },
					a = 42,
				})
				local decoded = json.decode('{"__proto__":{"polluted":1},"b":99}')

				return {
					vectors = results,
					encoded = encoded,
					decoded_b = decoded.b,
					chat_data = getChat("t", 0).data,
					full_chat_len = #getFullChat("t"),
					lore_len = #getLoreBooks("t"),
					loaded_lore_len = #loadLoreBooks("t"),
					state_hp = getState("t", "obj").hp,
				}
				`,
				host,
			)) as {
				vectors: Record<string, boolean>;
				encoded: string;
				decoded_b: number;
				chat_data: string;
				full_chat_len: number;
				lore_len: number;
				loaded_lore_len: number;
				state_hp: number;
			};

			// Every exploit vector must fail (because __proto__ is nil on pure Lua tables)
			for (const ok of Object.values(exploitAudit.vectors)) {
				expect(ok).toBe(false);
			}

			// Global prototypes must remain completely unpolluted
			expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
			expect(Object.hasOwn(Array.prototype, "polluted")).toBe(false);
			expect(({} as Record<string, unknown>).polluted).toBeUndefined();
			expect(([] as unknown as Record<string, unknown>).polluted).toBeUndefined();

			// Forbidden keys stripped on Lua -> JS state and JSON boundaries
			const savedPayload = host.getState("payload") as Record<string, unknown>;
			expect(savedPayload).toEqual({ safe: "ok" });
			expect(Object.getPrototypeOf(savedPayload)).toBe(Object.prototype);
			expect(Object.hasOwn(savedPayload, "__proto__")).toBe(false);
			expect(Object.hasOwn(savedPayload, "constructor")).toBe(false);
			expect(Object.hasOwn(savedPayload, "prototype")).toBe(false);
			expect(exploitAudit.encoded).toBe('{"a":42}');

			// Normal host APIs remain fully functional
			expect(exploitAudit.decoded_b).toBe(99);
			expect(exploitAudit.chat_data).toBe("hello");
			expect(exploitAudit.full_chat_len).toBe(1);
			expect(exploitAudit.lore_len).toBe(1);
			expect(exploitAudit.loaded_lore_len).toBe(1);
			expect(exploitAudit.state_hp).toBe(100);
		} finally {
			delete (Object.prototype as Record<string, unknown>).polluted;
			delete (Array.prototype as unknown as Record<string, unknown>).polluted;
			engine.dispose();
		}
	});

	it("prevents pcall, xpcall, and coroutine.resume from swallowing Lua execution timeouts", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 120 });
		try {
			await engine.init(host);

			// Verify internal timeout probe is not exposed on _G and normal pcall/xpcall/coroutine still work
			const normalCheck = (await engine.eval(
				`
				local ok1, a, b, c = pcall(function() return 1, nil, 3 end)
				local ok2, err2 = pcall(function() error("regular_err") end)
				local ok3, err3 = xpcall(function() error("xp_err") end, function(e) return "handled:" .. tostring(e) end)
				local co = coroutine.create(function() error("co_err") end)
				local ok4, err4 = coroutine.resume(co)
				return {
					hidden = __risu_is_timed_out == nil,
					ok1 = ok1, a = a, b_is_nil = (b == nil), c = c,
					ok2 = ok2, err2 = tostring(err2),
					ok3 = ok3, err3 = tostring(err3),
					ok4 = ok4, err4 = tostring(err4),
				}
				`,
				host,
			)) as Record<string, unknown>;

			expect(normalCheck.hidden).toBe(true);
			expect(normalCheck.ok1).toBe(true);
			expect(normalCheck.a).toBe(1);
			expect(normalCheck.b_is_nil).toBe(true);
			expect(normalCheck.c).toBe(3);
			expect(normalCheck.ok2).toBe(false);
			expect(String(normalCheck.err2)).toContain("regular_err");
			expect(normalCheck.ok3).toBe(false);
			expect(String(normalCheck.err3)).toContain("handled:");
			expect(normalCheck.ok4).toBe(false);
			expect(String(normalCheck.err4)).toContain("co_err");

			const timeoutBypassVectors = [
				{ label: "pcall loop", code: "while true do pcall(function() while true do end end) end" },
				{
					label: "nested pcall",
					code: "while true do pcall(function() pcall(function() while true do end end) end) end",
				},
				{
					label: "xpcall loop",
					code: "while true do xpcall(function() while true do end end, function(e) return e end) end",
				},
				{
					label: "xpcall spinning msgh",
					code: "xpcall(function() while true do end end, function() while true do end end)",
				},
				{
					label: "coroutine.resume loop",
					code: "while true do local co = coroutine.create(function() while true do end end); coroutine.resume(co) end",
				},
			];

			for (const vector of timeoutBypassVectors) {
				const start = performance.now();
				await expect(engine.eval(vector.code, host), vector.label).rejects.toThrow(/timed out/i);
				const elapsed = performance.now() - start;
				expect(elapsed, `${vector.label} took ${elapsed.toFixed(1)}ms`).toBeLessThan(1500);
			}
		} finally {
			engine.dispose();
		}
	});

	it("blocks C-level string backtracking, OOM bombs, string.dump, and bytecode load while preserving legitimate string APIs", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			await engine.init(host);

			const dosVectors = [
				{
					label: "string.find backtracking",
					code: `return ("a"):rep(28):find("a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b")`,
				},
				{
					label: "string.match backtracking",
					code: `return ("a"):rep(28):match("a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b")`,
				},
				{
					label: "string.gsub backtracking",
					code: `return ("a"):rep(28):gsub("a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b", "x")`,
				},
				{
					label: "string.gmatch backtracking",
					code: `for _ in ("a"):rep(28):gmatch("a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b") do end`,
				},
				{
					label: "string.rep OOM",
					code: `return string.rep("a", 500000000)`,
				},
				{
					label: "method :rep OOM",
					code: `return ("a"):rep(500000000)`,
				},
				{
					label: "string.gsub string repl OOM",
					code: `return ("a"):rep(10000):gsub("a", ("b"):rep(10000))`,
				},
				{
					label: "table.concat OOM",
					code: `local t = {}; local s = ("a"):rep(100000); for i = 1, 20 do t[i] = s end; return table.concat(t)`,
				},
				{
					label: "string.pack OOM",
					code: `return string.pack("c500000000", "a")`,
				},
			];

			for (const vector of dosVectors) {
				const start = performance.now();
				await expect(engine.eval(vector.code, host), vector.label).rejects.toThrow();
				const elapsed = performance.now() - start;
				expect(elapsed, `${vector.label} took ${elapsed.toFixed(1)}ms`).toBeLessThan(200);
			}

			// Verify string.dump is removed, load() rejects binary bytecode, and legitimate string APIs work
			const legit = (await engine.eval(
				`
				local binFn, binErr = load("\\27Lua\\84\\0", "bin", "bt")
				local txtFn = load("return 40 + 2", "txt", "bt")
				local k, v = ("  hello = world  "):match("^%s*(%w+)%s*=%s*(.-)%s*$")
				local plainStart, plainEnd = ("a*a*a*a*a*a*a*a*a*a*b"):find("a*a*a*a*a*a*a*a*a*a*b", 1, true)
				local repStr = ("ab"):rep(3, "-")
				local gsubStr = ("foo bar"):gsub("%w+", string.upper)
				local words = {}
				for w in ("one two three"):gmatch("%w+") do
					table.insert(words, w)
				end
				return {
					dump_is_nil = (string.dump == nil),
					mt_dump_is_nil = (getmetatable("").__index.dump == nil),
					mt_matches_string = (getmetatable("").__index == string),
					bin_rejected = (binFn == nil and type(binErr) == "string"),
					txt_result = txtFn(),
					k = k,
					v = v,
					plainStart = plainStart,
					plainEnd = plainEnd,
					repStr = repStr,
					gsubStr = gsubStr,
					joined = table.concat(words, ","),
				}
				`,
				host,
			)) as Record<string, unknown>;

			expect(legit.dump_is_nil).toBe(true);
			expect(legit.mt_dump_is_nil).toBe(true);
			expect(legit.mt_matches_string).toBe(true);
			expect(legit.bin_rejected).toBe(true);
			expect(legit.txt_result).toBe(42);
			expect(legit.k).toBe("hello");
			expect(legit.v).toBe("world");
			expect(legit.plainStart).toBe(1);
			expect(legit.plainEnd).toBe(21);
			expect(legit.repStr).toBe("ab-ab-ab");
			expect(legit.gsubStr).toBe("FOO BAR");
			expect(legit.joined).toBe("one,two,three");
		} finally {
			engine.dispose();
		}
	});

	it("blocks CR R6 Lua ReDoS, gsub table/string-n/capture-ref, table.concat TOCTOU, string.format, string.pack, and stdlib sibling DoS", async () => {
		const engine = new RisuLuaEngine({ timeoutMs: 100 });
		const host = new InMemoryTriggerHost();
		try {
			const r6Vectors: Array<{ label: string; code: string }> = [
				// 1. O(N^(k+1)) ReDoS in _validate_pattern (consecutive, separated, 2-quantifier, gmatch ^ non-anchor, %b)
				{
					label: "ReDoS consecutive 3 quantifiers N=300",
					code: `return string.find(("a"):rep(300), ".*.*.*x")`,
				},
				{
					label: "ReDoS consecutive 3 quantifiers N=1000",
					code: `return string.find(("a"):rep(1000), ".*.*.*x")`,
				},
				{
					label: "ReDoS separated 3 quantifiers N=300",
					code: `return string.find(("a"):rep(300), ".*a.*b.*x")`,
				},
				{
					label: "ReDoS 2 quantifiers N=1000",
					code: `return string.match(("a"):rep(1000), ".*.*x")`,
				},
				{
					label: "ReDoS gmatch ^ is not an anchor",
					code: `for m in string.gmatch(("a"):rep(50000), "^.*x") do end`,
				},
				{
					label: "ReDoS unanchored %b()",
					code: `return string.find(("("):rep(50000), "%b()")`,
				},
				// 2. string.gsub table repl, string-coerced n, and capture-ref expansion bypass
				{
					label: "string.gsub table repl OOM",
					code: `local big = ("x"):rep(100000); return ("a"):rep(20):gsub("a", { a = big })`,
				},
				{
					label: "string.gsub string-coerced n bypass",
					code: `return ("a"):rep(5000):gsub("a", ("b"):rep(10000), "200")`,
				},
				{
					label: "string.gsub capture-ref expansion bypass",
					code: `return ("a"):rep(100000):gsub("^(.*)$", ("%0"):rep(16))`,
				},
				// 4. string.format C OOM + %q expansion
				{
					label: "string.format %s OOM",
					code: `local s = ("a"):rep(100000); return string.format(("%s"):rep(20), s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s)`,
				},
				{
					label: "string.format %q 4x expansion OOM",
					code: `return string.format("%q", ("\\0"):rep(300000))`,
				},
				// 5. string.pack variadic string OOM + stdlib siblings
				{
					label: "string.pack variadic string OOM",
					code: `local s = ("a"):rep(100000); return string.pack(("s"):rep(20), s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s,s)`,
				},
				{
					label: "table.move huge C loop DoS",
					code: `return table.move({}, 1, 1000000000, 1, {})`,
				},
				{
					label: "table.unpack huge range DoS",
					code: `return table.unpack({}, 1, 500000)`,
				},
				{
					label: "os.date huge format expansion",
					code: `return os.date(("%c"):rep(2000))`,
				},
				{
					label: "load reader output OOM",
					code: `local chunk = ("a=1\\n"):rep(50000); return assert(load(function() return chunk end))`,
				},
			];

			for (const vector of r6Vectors) {
				const start = performance.now();
				await expect(engine.eval(vector.code, host), vector.label).rejects.toThrow();
				const elapsed = performance.now() - start;
				expect(elapsed, `${vector.label} took ${elapsed.toFixed(1)}ms`).toBeLessThan(200);
			}

			// 3 & 4b. Verify single-pass snapshot prevents __index TOCTOU in table.concat and __tostring TOCTOU in string.format
			const toctouRes = (await engine.eval(
				`
				local concatCalls = 0
				local big = ("x"):rep(200000)
				local t = setmetatable({}, {
					__len = function() return 10 end,
					__index = function(_, k)
						concatCalls = concatCalls + 1
						if concatCalls <= 10 then return "" end
						return big
					end,
				})
				local concatOut = table.concat(t)

				local tostringCalls = 0
				local obj = setmetatable({}, {
					__tostring = function()
						tostringCalls = tostringCalls + 1
						if tostringCalls == 1 then return "ok" end
						return big
					end,
				})
				local fmtOut = string.format("%s", obj)
				return {
					concatLen = #concatOut,
					concatCalls = concatCalls,
					fmtOut = fmtOut,
					tostringCalls = tostringCalls,
				}
				`,
				host,
			)) as Record<string, unknown>;

			expect(toctouRes.concatLen).toBe(0);
			expect(toctouRes.concatCalls).toBe(10);
			expect(toctouRes.fmtOut).toBe("ok");
			expect(toctouRes.tostringCalls).toBe(1);

			// Verify legitimate table gsub, string.format, string.pack, table.move, and os.date still work
			const legit = (await engine.eval(
				`
				local tblGsub = ("hello world keep"):gsub("%w+", { hello = "HI", world = 42, keep = false })
				local capTblGsub = ("a=1 b=2"):gsub("(%w+)=(%d+)", { a = "ALPHA" })
				local fmtStr = string.format("%s:%04d:%q", "val", 7, "hi")
				local packed = string.pack("s1I2", "abc", 513)
				local dst = table.move({ 10, 20, 30 }, 1, 3, 1, {})
				local dt = os.date("%Y", 0)
				return {
					tblGsub = tblGsub,
					capTblGsub = capTblGsub,
					fmtStr = fmtStr,
					packedLen = #packed,
					dstSum = dst[1] + dst[2] + dst[3],
					dtLen = #dt,
				}
				`,
				host,
			)) as Record<string, unknown>;

			expect(legit.tblGsub).toBe("HI 42 keep");
			expect(legit.capTblGsub).toBe("ALPHA b=2");
			expect(legit.fmtStr).toBe('val:0007:"hi"');
			expect(legit.packedLen).toBe(6);
			expect(legit.dstSum).toBe(60);
			expect(legit.dtLen).toBe(4);
		} finally {
			engine.dispose();
		}
	});

	it("preserves legitimate multi-KB RisuAI Lua patterns and table/string error semantics while blocking all CR R7 DoS/TOCTOU/OOM PoCs", async () => {
		const engine = new RisuLuaEngine({ timeoutMs: 100 });
		const host = new InMemoryTriggerHost();
		try {
			// 1. Legitimate multi-KB Lua patterns must succeed cleanly on 4 KB+ chat messages
			const legitPatterns = (await engine.eval(
				`
				local msg4k = "   " .. ("hello *world* key=42 "):rep(200) .. "   "
				local trimmed = msg4k:match("^%s*(.-)%s*$")
				local words = 0
				for _ in msg4k:gmatch("%w+") do
					words = words + 1
				end
				local spaces = 0
				for _ in msg4k:gmatch("%s+") do
					spaces = spaces + 1
				end
				local italic = msg4k:match("%*(.-)%*")
				local kvKey, kvVal = msg4k:match("(%w+)=(%d+)")
				local signedNum = ("   -42   "):match("^%s*([+-]?%d+)%s*$")

				-- Legitimate table.insert / table.remove / string.byte / string.unpack
				local arr = { "a", "c" }
				table.insert(arr, 2, "b")
				table.insert(arr, "d")
				local rem = table.remove(arr, 2)
				local b1, b2 = string.byte("AB", 1, 2)
				local packed = string.pack("I2b", 513, -5)
				local u1, u2 = string.unpack("I2b", packed)

				return {
					msgLen = #msg4k,
					trimStart = trimmed:sub(1, 5),
					trimEnd = trimmed:sub(-2),
					words = words,
					spaces = spaces,
					italic = italic,
					kvKey = kvKey,
					kvVal = kvVal,
					signedNum = signedNum,
					arrJoined = table.concat(arr, ","),
					rem = rem,
					b1 = b1,
					b2 = b2,
					u1 = u1,
					u2 = u2,
				}
				`,
				host,
			)) as Record<string, unknown>;

			expect(Number(legitPatterns.msgLen)).toBeGreaterThan(4096);
			expect(legitPatterns.trimStart).toBe("hello");
			expect(legitPatterns.trimEnd).toBe("42");
			expect(legitPatterns.words).toBe(800);
			expect(legitPatterns.spaces).toBe(601);
			expect(legitPatterns.italic).toBe("world");
			expect(legitPatterns.kvKey).toBe("key");
			expect(legitPatterns.kvVal).toBe("42");
			expect(legitPatterns.signedNum).toBe("-42");
			expect(legitPatterns.arrJoined).toBe("a,c,d");
			expect(legitPatterns.rem).toBe("b");
			expect(legitPatterns.b1).toBe(65);
			expect(legitPatterns.b2).toBe(66);
			expect(legitPatterns.u1).toBe(513);
			expect(legitPatterns.u2).toBe(-5);

			// 2. Invalid non-nil i/j arguments to table.concat and table.unpack must raise bad argument errors
			const invalidArgCases: Array<{ label: string; code: string }> = [
				{ label: 'table.concat i="bad"', code: `return table.concat({"a", "b"}, ",", "bad")` },
				{ label: "table.concat i=1.5", code: `return table.concat({"a", "b"}, ",", 1.5)` },
				{ label: 'table.concat j="bad"', code: `return table.concat({"a", "b"}, ",", 1, "bad")` },
				{ label: "table.concat j=1.5", code: `return table.concat({"a", "b"}, ",", 1, 1.5)` },
				{ label: 'table.unpack i="bad"', code: `return table.unpack({"a", "b"}, "bad")` },
				{ label: "table.unpack i=1.5", code: `return table.unpack({"a", "b"}, 1.5)` },
				{ label: 'table.unpack j="bad"', code: `return table.unpack({"a", "b"}, 1, "bad")` },
				{ label: "table.unpack j=1.5", code: `return table.unpack({"a", "b"}, 1, 1.5)` },
			];
			for (const tc of invalidArgCases) {
				await expect(engine.eval(tc.code, host), tc.label).rejects.toThrow(/bad argument/i);
			}

			// 3. table.unpack stateful __len TOCTOU must call __len only once and pass snapshotted endIdx
			const unpackToctou = (await engine.eval(
				`
				local calls = 0
				local t = setmetatable({ "only" }, {
					__len = function()
						calls = calls + 1
						if calls == 1 then return 1 end
						return 900000
					end,
				})
				local vals = { table.unpack(t) }
				return { calls = calls, count = #vals, first = vals[1] }
				`,
				host,
			)) as Record<string, unknown>;
			expect(unpackToctou.calls).toBe(1);
			expect(unpackToctou.count).toBe(1);
			expect(unpackToctou.first).toBe("only");

			// 4. All Seat B DoS / OOM / C-freeze PoCs must abort cleanly in < 200ms
			const r7Vectors: Array<{ label: string; code: string }> = [
				{
					label: "bracket-class quantifier C freeze",
					code: `return string.find(string.rep("a", 1998), "[" .. string.rep("b", 495) .. "a]*c")`,
				},
				{
					label: "0-quantifier 200k subject + 500-byte bracket class",
					code: `return string.find(string.rep("a", 200000), "[" .. string.rep("b", 495) .. "c]")`,
				},
				{
					label: "frontier %f[...] large class scan",
					code: `return string.find(string.rep("a", 100000), "%f[" .. string.rep("b", 490) .. "c]")`,
				},
				{
					label: "capture backreference %1 memcmp DoS",
					code: `return string.find(string.rep("a", 1998), "(a*)%1b")`,
				},
				{
					label: "string.find plain search O(N*M) freeze",
					code: `return string.find(string.rep("a", 500000), string.rep("a", 250000) .. "b", 1, true)`,
				},
				{
					label: "table.insert __len C-loop freeze",
					code: `local t = setmetatable({}, { __len = function() return 50000000 end }); table.insert(t, 1, "x")`,
				},
				{
					label: "table.remove __len C-loop freeze",
					code: `local t = setmetatable({}, { __len = function() return 50000000 end }); return table.remove(t, 1)`,
				},
				{
					label: "table.unpack signed-int overflow range",
					code: `return table.unpack({}, math.mininteger, math.maxinteger)`,
				},
				{
					label: "string.byte 900k multi-return stack allocation",
					code: `return string.byte(string.rep("a", 900000), 1, 900000)`,
				},
				{
					label: "string.unpack 900k multi-return stack allocation",
					code: `return string.unpack(string.rep("b", 900000), string.rep("a", 900000))`,
				},
			];

			for (const vector of r7Vectors) {
				const start = performance.now();
				await expect(engine.eval(vector.code, host), vector.label).rejects.toThrow();
				const elapsed = performance.now() - start;
				expect(elapsed, `${vector.label} took ${elapsed.toFixed(1)}ms`).toBeLessThan(200);
			}
		} finally {
			engine.dispose();
		}
	});

	it("blocks CR R8 table.sort __len TOCTOU, callable-table comp bypass, and table.move overflow", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 120 });
		try {
			// Stateful __len TOCTOU: returns 1 on first call, 50_000_000 on second call.
			// Because table.sort snapshots #list once and sorts a plain local copy, #list is only called once.
			const lenCalls = await engine.eval(
				`
				local calls = 0
				local t = setmetatable({ 42 }, {
					__len = function()
						calls = calls + 1
						return calls == 1 and 1 or 50000000
					end
				})
				table.sort(t)
				return calls
			`,
				host,
			);
			expect(lenCalls).toBe(1);

			// Legitimate table.sort with plain comparator and callable-table comparator still works
			const sorted = await engine.eval(
				`
				local t = { 3, 1, 4, 1, 5, 9 }
				local desc = setmetatable({}, {
					__call = function(_, a, b) return a > b end
				})
				table.sort(t, desc)
				return table.concat(t, ",")
			`,
				host,
			);
			expect(sorted).toBe("9,5,4,3,1,1");

			// Callable-table comparator with infinite loop must still respect timeout
			const compStart = performance.now();
			await expect(
				engine.eval(
					`
					local t = { 3, 1, 2 }
					local hangComp = setmetatable({}, {
						__call = function()
							while true do end
						end
					})
					table.sort(t, hangComp)
				`,
					host,
				),
			).rejects.toThrow(/timed out/i);
			expect(performance.now() - compStart).toBeLessThan(1000);

			// Sibling: table.move signed-integer overflow range
			const moveStart = performance.now();
			await expect(engine.eval(`return table.move({}, math.mininteger, math.maxinteger, 1)`, host)).rejects.toThrow(
				/maximum allowed limit/i,
			);
			expect(performance.now() - moveStart).toBeLessThan(200);
		} finally {
			engine.dispose();
		}
	});

	it("blocks CR R8 __gc finalizers and bounds __close teardown on engine.dispose()", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 200 });
		try {
			// setmetatable must reject __gc metamethods
			await expect(
				engine.eval(
					`
					local t = setmetatable({}, {
						__gc = function()
							while true do end
						end
					})
					return t
				`,
					host,
				),
			).rejects.toThrow(/__gc/i);

			// setmetatable rejects non-table metatables cleanly
			await expect(engine.eval(`return setmetatable({}, 123)`, host)).rejects.toThrow(/nil or table expected/i);

			// Sibling: suspended coroutine with a <close> to-be-closed infinite-loop metamethod
			await engine.loadScript(
				`
				__hung_close_co = coroutine.create(function()
					local guard <close> = setmetatable({}, {
						__close = function()
							while true do end
						end
					})
					coroutine.yield("suspended")
				end)
				coroutine.resume(__hung_close_co)
			`,
				host,
			);
		} finally {
			const disposeStart = performance.now();
			engine.dispose();
			expect(performance.now() - disposeStart).toBeLessThan(300);
		}
	});

	it("bounds CR R8 utf8.codepoint multi-return stack allocation and utf8.* siblings", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 500 });
		try {
			// Legitimate utf8 operations remain intact
			const normal = await engine.eval(
				`
				local a, b, c = utf8.codepoint("abc", 1, 3)
				local n = utf8.len("你好")
				local off = utf8.offset("你好", 2)
				local sum = 0
				for _, cp in utf8.codes("AB") do
					sum = sum + cp
				end
				return a .. "," .. b .. "," .. c .. "|" .. n .. "|" .. off .. "|" .. sum
			`,
				host,
			);
			expect(normal).toBe("97,98,99|2|4|131");

			// Verify utf8 is the real Lua 5.4 utf8 library (not wasmoon's buggy luaopen_string copy)
			const noStringLeak = await engine.eval(
				`return (utf8.rep == nil) and (utf8.dump == nil) and (utf8.gsub == nil) and (type(utf8.codepoint) == "function")`,
				host,
			);
			expect(noStringLeak).toBe(true);

			// Adversarial multi-return stack allocation via utf8.codepoint must be rejected immediately
			const start = performance.now();
			await expect(engine.eval(`return utf8.codepoint(string.rep("a", 900000), 1, 900000)`, host)).rejects.toThrow(
				/maximum allowed limit/i,
			);
			expect(performance.now() - start).toBeLessThan(200);
		} finally {
			engine.dispose();
		}
	});

	it("prevents CR R8 exponential DAG JSON serialization blowups across all JS host bindings", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 500 });
		try {
			// Legitimate small shared-reference non-cyclic table still serializes normally
			const smallShared = await engine.eval(
				`
				local leaf = { v = 1 }
				return json.encode({ a = leaf, b = leaf })
			`,
				host,
			);
			expect(JSON.parse(smallShared as string)).toEqual({ a: { v: 1 }, b: { v: 1 } });

			const dagVectors = [
				{
					label: "json.encode 30-level DAG",
					code: `local t = {"x"}; for i = 1, 30 do t = {t, t} end; return json.encode(t)`,
				},
				{
					label: "setState 30-level DAG",
					code: `local t = {"x"}; for i = 1, 30 do t = {t, t} end; setState("id", "dag", t)`,
				},
				{
					label: "log 30-level DAG",
					code: `local t = {"x"}; for i = 1, 30 do t = {t, t} end; log(t)`,
				},
				{
					label: "print 30-level DAG",
					code: `local t = {"x"}; for i = 1, 30 do t = {t, t} end; print(t)`,
				},
				{
					label: "setChatVar 30-level array DAG",
					code: `local t = {"x"}; for i = 1, 30 do t = {t, t} end; setChatVar("id", "dag", t)`,
				},
				{
					label: "json.encode cyclic table",
					code: `local a = {}; a.self = a; return json.encode(a)`,
				},
			];

			for (const vector of dagVectors) {
				const start = performance.now();
				await expect(engine.eval(vector.code, host), vector.label).rejects.toThrow();
				const elapsed = performance.now() - start;
				expect(elapsed, `${vector.label} took ${elapsed.toFixed(1)}ms`).toBeLessThan(200);
			}

			// Direct InMemoryTriggerHost.setState DAG guard
			let jsDag: unknown = ["x"];
			for (let i = 0; i < 30; i++) {
				jsDag = [jsDag, jsDag];
			}
			const hostStart = performance.now();
			expect(() => host.setState("dag", jsDag)).toThrow(/maximum (node budget|allowed length)/i);
			expect(performance.now() - hostStart).toBeLessThan(200);
		} finally {
			engine.dispose();
		}
	});

	it("preserves cross-invocation coroutine hook validity without WASM UAF and enforces timeout on resumed coroutines", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 150 });
		try {
			// Create two coroutines during loadScript: one legitimate (>10,000 instructions across yields)
			// and one infinite loop, then resume them in later callLifecycle and eval invocations.
			await engine.loadScript(
				`
				__worker_co = coroutine.create(function()
					local acc = 0
					for i = 1, 15000 do
						acc = acc + 1
						if i == 7500 then
							coroutine.yield(acc)
						end
					end
					return acc
				end)

				__inf_co = coroutine.create(function()
					while true do end
				end)

				function onOutput(triggerId)
					local ok, val = coroutine.resume(__worker_co)
					if not ok then error(val) end
					return val
				end
			`,
				host,
			);

			// First cross-invocation resume via callLifecycle (>7,500 iterations -> triggers instruction hook many times)
			const first = await engine.callLifecycle("onOutput", host);
			expect(first).toBe(7500);

			// Second cross-invocation resume via eval (>7,500 more iterations -> completes without WASM UAF)
			const second = await engine.eval(
				`
				local ok, val = coroutine.resume(__worker_co)
				if not ok then error(val) end
				return val
			`,
				host,
			);
			expect(second).toBe(15000);

			// Resuming the infinite-loop coroutine created in loadScript must still abort on timeout
			const timeoutStart = performance.now();
			await expect(engine.eval(`return coroutine.resume(__inf_co)`, host)).rejects.toThrow(/timed out/i);
			expect(performance.now() - timeoutStart).toBeLessThan(1000);
		} finally {
			engine.dispose();
		}
	});

	it("blocks CR R9 deep-table Lua -> JS marshaling across all host bindings, return, error, and yield paths without WASM OOB or dispose hangs", async () => {
		const deepPrefix = `local t = {}; for i = 1, 2000 do t = { t } end; `;
		const deep500Prefix = `local t = {}; for i = 1, 500 do t = { t } end; `;

		// 1. All host binding argument positions & previously unwrapped bindings reject deep tables cleanly
		const hostBindingVectors = [
			{ label: "setState(deep, k, v)", code: `${deepPrefix}setState(t, "k", "v")` },
			{ label: "setChatVar(deep, k, v)", code: `${deepPrefix}setChatVar(t, "k", "v")` },
			{ label: "getChatVar(deep, k)", code: `${deepPrefix}return getChatVar(t, "k")` },
			{ label: "cbs(deep)", code: `${deepPrefix}return cbs(t)` },
			{ label: "json.decode(deep)", code: `${deepPrefix}return json.decode(t)` },
			{ label: "stopChat(deep)", code: `${deepPrefix}stopChat(t)` },
			{
				label: "upsertLocalLoreBook(id, name, content, deep)",
				code: `${deepPrefix}upsertLocalLoreBook("id", "n", "c", t)`,
			},
		];

		for (const vector of hostBindingVectors) {
			const host = new InMemoryTriggerHost();
			const engine = new RisuLuaEngine({ timeoutMs: 200 });
			try {
				await expect(engine.eval(vector.code, host), vector.label).rejects.toThrow(/maximum nesting depth/i);
			} finally {
				const disposeStart = performance.now();
				engine.dispose();
				expect(performance.now() - disposeStart, `${vector.label} dispose`).toBeLessThan(300);
			}
		}

		// __risu_is_promise / await on a deep table never crosses into JS table marshaling
		{
			const host = new InMemoryTriggerHost();
			const engine = new RisuLuaEngine({ timeoutMs: 200 });
			try {
				const isProm = await engine.eval(`${deepPrefix}return __risu_is_promise(t)`, host);
				expect(isProm).toBe(false);
				const awaitedType = await engine.eval(`${deepPrefix}local r = await(t); return type(r)`, host);
				expect(awaitedType).toBe("table");
			} finally {
				const disposeStart = performance.now();
				engine.dispose();
				expect(performance.now() - disposeStart).toBeLessThan(300);
			}
		}

		// 2. Direct return of deep table (depth 2000), circular table, and exponential DAG
		const returnVectors = [
			{ label: "return deep (depth 2000)", code: `${deepPrefix}return t`, pattern: /maximum nesting depth/i },
			{ label: "return circular table", code: `local a = {}; a.self = a; return a`, pattern: /circular/i },
			{
				label: "return 30-level DAG",
				code: `local t = {"x"}; for i = 1, 30 do t = { t, t } end; return t`,
				pattern: /maximum node budget/i,
			},
		];

		for (const vector of returnVectors) {
			const host = new InMemoryTriggerHost();
			const engine = new RisuLuaEngine({ timeoutMs: 200 });
			try {
				await expect(engine.eval(vector.code, host), vector.label).rejects.toThrow(vector.pattern);
			} finally {
				const disposeStart = performance.now();
				engine.dispose();
				expect(performance.now() - disposeStart, `${vector.label} dispose`).toBeLessThan(300);
			}
		}

		// 3. error(deep) at depth 500 & 2000 (and table with hostile __tostring)
		const errorVectors = [
			{ label: "error(deep 500)", code: `${deep500Prefix}error(t)` },
			{ label: "error(deep 2000)", code: `${deepPrefix}error(t)` },
			{
				label: "error(table with infinite __tostring)",
				code: `local t = setmetatable({}, { __tostring = function() while true do end end }); error(t)`,
			},
		];

		for (const vector of errorVectors) {
			const host = new InMemoryTriggerHost();
			const engine = new RisuLuaEngine({ timeoutMs: 200 });
			try {
				await expect(engine.eval(vector.code, host), vector.label).rejects.toThrow(/Lua error: <table>/i);
			} finally {
				const disposeStart = performance.now();
				engine.dispose();
				expect(performance.now() - disposeStart, `${vector.label} dispose`).toBeLessThan(300);
			}
		}

		// 4. coroutine.yield(deep) at depth 500 & 2000
		const yieldVectors = [
			{ label: "coroutine.yield(deep 500)", code: `${deep500Prefix}coroutine.yield(t); return "ok"` },
			{ label: "coroutine.yield(deep 2000)", code: `${deepPrefix}coroutine.yield(t); return "ok"` },
		];

		for (const vector of yieldVectors) {
			const host = new InMemoryTriggerHost();
			const engine = new RisuLuaEngine({ timeoutMs: 200 });
			try {
				const res = await engine.eval(vector.code, host);
				expect(res, vector.label).toBe("ok");
			} finally {
				const disposeStart = performance.now();
				engine.dispose();
				expect(performance.now() - disposeStart, `${vector.label} dispose`).toBeLessThan(300);
			}
		}
	});

	it("enforces CR R9 nesting depth cap in sanitizeLuaValue for json.decode and getState (JS -> Lua push)", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 200 });
		try {
			// Deeply nested JSON array (depth 500) via json.decode must reject cleanly without WASM OOB
			await expect(
				engine.eval(`local s = string.rep("[", 500) .. string.rep("]", 500); return json.decode(s)`, host),
			).rejects.toThrow(/maximum nesting depth/i);

			// Deeply nested host state via getState must also reject cleanly before JS -> Lua push
			let deepObj: unknown = "leaf";
			for (let i = 0; i < 500; i++) {
				deepObj = [deepObj];
			}
			host.state.deepKey = deepObj;
			await expect(engine.eval(`return getState("id", "deepKey")`, host)).rejects.toThrow(/maximum nesting depth/i);

			// Legitimate moderate nesting (depth 10) still decodes and round-trips cleanly
			const ok = await engine.eval(
				`local s = string.rep("[", 10) .. "42" .. string.rep("]", 10); local v = json.decode(s); return v[1][1][1][1][1][1][1][1][1][1]`,
				host,
			);
			expect(ok).toBe(42);
		} finally {
			const disposeStart = performance.now();
			engine.dispose();
			expect(performance.now() - disposeStart).toBeLessThan(300);
		}
	});

	it("blocks CR R10 P0-1 table-key __tostring TOCTOU bypass and unprotected WASM abort() panic", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 300 });
		try {
			// 1. Throwing __tostring on a table key returned to JS must NOT trigger WASM abort()
			await expect(
				engine.eval(
					`
					local k = setmetatable({}, { __tostring = function() error("boom from __tostring") end })
					local t = {}
					t[k] = 1
					return t
				`,
					host,
				),
			).rejects.toThrow(/table key must be a string or number/i);

			// 2. Mutating __tostring on a table key returned to JS must never execute
			await expect(
				engine.eval(
					`
					local t = {}
					local k = setmetatable({}, {
						__tostring = function()
							local d = {}
							for i = 1, 5000 do d = { d } end
							t.boom = d
							return "k"
						end
					})
					t[k] = 1
					return t
				`,
					host,
				),
			).rejects.toThrow(/table key must be a string or number/i);

			// 3. Same mutating __tostring passed into host bindings (json.encode, setState) must reject cleanly
			await expect(
				engine.eval(
					`
					local t = {}
					local k = setmetatable({}, {
						__tostring = function()
							local d = {}
							for i = 1, 5000 do d = { d } end
							t.boom = d
							return "k"
						end
					})
					t[k] = 1
					return json.encode(t)
				`,
					host,
				),
			).rejects.toThrow(/table keys must be strings or numbers/i);

			await expect(
				engine.eval(
					`
					local t = {}
					local k = setmetatable({}, {
						__tostring = function()
							local d = {}
							for i = 1, 5000 do d = { d } end
							t.boom = d
							return "k"
						end
					})
					t[k] = 1
					setState("id", "k", t)
				`,
					host,
				),
			).rejects.toThrow(/table keys must be strings or numbers/i);

			// 4. Boolean keys are also cleanly rejected without metamethods
			await expect(engine.eval(`return { [true] = 1 }`, host)).rejects.toThrow(/table key must be a string or number/i);
			await expect(engine.eval(`return json.encode({ [true] = 1 })`, host)).rejects.toThrow(
				/table keys must be strings or numbers/i,
			);
		} finally {
			engine.dispose();
		}
	});

	it("prevents CR R10 P0-2 LUA_MINSTACK overflow in JS -> Lua pushes up to MAX_HOST_VALUE_DEPTH (31 levels)", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 500 });
		try {
			// 1. json.decode at depth 31 must succeed cleanly without WASM OOB or hang
			const decodedDepth31 = await engine.eval(
				`
				local s = string.rep("[", 31) .. "99" .. string.rep("]", 31)
				local v = json.decode(s)
				local cur = v
				for i = 1, 31 do
					cur = cur[1]
				end
				return cur
			`,
				host,
			);
			expect(decodedDepth31).toBe(99);

			// 2. getState with depth-25 nested array must succeed cleanly
			let depth25: unknown = "ok25";
			for (let i = 0; i < 25; i++) {
				depth25 = [depth25];
			}
			host.state.nested25 = depth25;
			const stateVal = await engine.eval(
				`
				local cur = getState("id", "nested25")
				for i = 1, 25 do
					cur = cur[1]
				end
				return cur
			`,
				host,
			);
			expect(stateVal).toBe("ok25");

			// 3. runEditHooks and callLifecycle with depth-31 nested array must succeed cleanly
			let depth31: unknown = "leaf31";
			for (let i = 0; i < 31; i++) {
				depth31 = [depth31];
			}
			await engine.loadScript(
				`
				listenEdit("editDisplay", function(id, data)
					local cur = data
					for i = 1, 31 do
						cur = cur[1]
					end
					return cur
				end)
				function onOutput(id, payload)
					local cur = payload
					for i = 1, 31 do
						cur = cur[1]
					end
					return cur
				end
			`,
				host,
			);
			const editRes = await engine.runEditHooks<unknown>("editDisplay", depth31, host);
			expect(editRes).toBe("leaf31");
			const lifecycleRes = await engine.callLifecycle("onOutput", host, depth31);
			expect(lifecycleRes).toBe("leaf31");

			// 4. Sibling: JSON null decodes to Lua nil (never js_null userdata)
			const nullCheck = await engine.eval(
				`
				local n = json.decode("null")
				local obj = json.decode('{"a":null,"b":7}')
				return (n == nil) and (obj.a == nil) and (obj.b == 7)
			`,
				host,
			);
			expect(nullCheck).toBe(true);
		} finally {
			engine.dispose();
		}
	});

	it("blocks CR R10 P0-3 raw js_error userdata exposure on pcall(hostFn)", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 300 });
		try {
			const res = await engine.eval(
				`
				local ok, err = pcall(json.decode, "{bad")
				local errType = type(err)
				local deep = {}
				for i = 1, 5000 do deep = { deep } end
				-- Accessing err[deep] on a plain Lua string never calls JS ErrorTypeExtension __index
				local idxOk, idxVal = pcall(function() return err[deep] end)
				return {
					ok = ok,
					errType = errType,
					hasMessage = type(err) == "string" and #err > 0,
					idxOk = idxOk,
					idxValType = type(idxVal),
				}
			`,
				host,
			);
			expect(res).toEqual({
				ok: false,
				errType: "string",
				hasMessage: true,
				idxOk: true,
				idxValType: "nil",
			});
		} finally {
			engine.dispose();
		}
	});

	it("blocks CR R10 P0-4 raw js_promise userdata methods, extra-arg overflow, and coroutine yield leak, keeping sharedLuaFactory healthy", async () => {
		const host = new InMemoryTriggerHost({
			onAlertInput: async (msg) => `reply:${msg}`,
		});
		const engine = new RisuLuaEngine({ timeoutMs: 300 });
		try {
			// 1. alertInput returns a sealed Lua table wrapper (never raw js_promise userdata)
			//    and p:await(deep2000) ignores extra args cleanly without stack overflow or WASM poisoning
			const res = await engine.eval(
				`
				local p = alertInput("id", "q1")
				local pType = type(p)
				local mt = getmetatable(p)
				local hasNext = p.next ~= nil
				local hasCatch = p.catch ~= nil
				local hasFinally = p.finally ~= nil
				local isProm = __risu_is_promise(p)
				local deep = {}
				for i = 1, 2000 do deep = { deep } end
				local awaited = p:await(deep)
				local awaitedHelper = await(alertInput("id", "q2"))
				return {
					pType = pType,
					mt = mt,
					hasNext = hasNext,
					hasCatch = hasCatch,
					hasFinally = hasFinally,
					isProm = isProm,
					awaited = awaited,
					awaitedHelper = awaitedHelper,
				}
			`,
				host,
			);
			expect(res).toEqual({
				pType: "table",
				mt: "locked",
				hasNext: false,
				hasCatch: false,
				hasFinally: false,
				isProm: true,
				awaited: "reply:q1",
				awaitedHelper: "reply:q2",
			});

			// 2. Sibling: calling p:await() inside a user coroutine must NOT leak raw js_promise userdata
			const coroRes = await engine.eval(
				`
				local co = coroutine.create(function()
					local p = alertInput("id", "q3")
					return p:await()
				end)
				local ok, yielded = coroutine.resume(co)
				return {
					ok = ok,
					yieldedType = type(yielded),
					mt = getmetatable(yielded),
					hasNext = type(yielded) == "table" and yielded.next ~= nil or false,
					hasCatch = type(yielded) == "table" and yielded.catch ~= nil or false,
					hasFinally = type(yielded) == "table" and yielded.finally ~= nil or false,
				}
			`,
				host,
			);
			expect(coroRes).toEqual({
				ok: true,
				yieldedType: "table",
				mt: "locked",
				hasNext: false,
				hasCatch: false,
				hasFinally: false,
			});
		} finally {
			engine.dispose();
		}

		// 3. Verify sharedLuaFactory is completely unpoisoned: a fresh RisuLuaEngine executes cleanly
		const freshHost = new InMemoryTriggerHost();
		const freshEngine = new RisuLuaEngine({ timeoutMs: 300 });
		try {
			const sum = await freshEngine.eval(`return 1 + 1`, freshHost);
			expect(sum).toBe(2);
		} finally {
			freshEngine.dispose();
		}
	});

	it("bounds WASM Lua heap allocations on string doubling and unbounded table growth without poisoning sharedLuaFactory", async () => {
		const host = new InMemoryTriggerHost();

		// 1. 25-iteration string doubling loop (would allocate 512 MiB without setMemoryMax)
		const strEngine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			const start = Date.now();
			await expect(
				strEngine.eval(
					`
					local s = "0123456789abcdef"
					for i = 1, 25 do
						s = s .. s
					end
					return #s
					`,
					host,
				),
			).rejects.toThrow(/not enough memory|ErrorMem/i);
			expect(Date.now() - start).toBeLessThan(500);
		} finally {
			strEngine.dispose();
		}

		// 2. Unbounded table-growth loop aborts quickly with memory-limit error
		const tblEngine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			const start = Date.now();
			await expect(
				tblEngine.eval(
					`
					local t = {}
					for i = 1, 2000000 do
						t[i] = "0123456789abcdef0123456789abcdef"
					end
					return #t
					`,
					host,
				),
			).rejects.toThrow(/not enough memory|ErrorMem/i);
			expect(Date.now() - start).toBeLessThan(500);
		} finally {
			tblEngine.dispose();
		}

		// 3. Configurable maxMemoryBytes enforces a tighter custom ceiling after bootstrap
		const customEngine = new RisuLuaEngine({ timeoutMs: 2000, maxMemoryBytes: 2 * 1024 * 1024 });
		try {
			const start = Date.now();
			await expect(
				customEngine.eval(
					`
					local s = "0123456789abcdef"
					for i = 1, 18 do
						s = s .. s
					end
					return #s
					`,
					host,
				),
			).rejects.toThrow(/not enough memory|ErrorMem/i);
			expect(Date.now() - start).toBeLessThan(500);
		} finally {
			customEngine.dispose();
		}

		// 4. After ErrorMem + dispose(), a fresh RisuLuaEngine executes cleanly
		const freshHost = new InMemoryTriggerHost();
		const freshEngine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			const sum = await freshEngine.eval(`return 1 + 1`, freshHost);
			expect(sum).toBe(2);
		} finally {
			freshEngine.dispose();
		}
	});

	it("never invokes lua_atpanic/abort() on host C API calls at memory ceiling (runEditHooks, callLifecycle, 100-frame traceback, syntax error)", async () => {
		const host = new InMemoryTriggerHost();

		// 1. Fill Lua heap via pcall during loadScript() up to the 32 MiB default ceiling,
		// then invoke runEditHooks and callLifecycle with ~10-15 KB string arguments.
		const reuseEngine = new RisuLuaEngine({ timeoutMs: 3000 });
		try {
			await reuseEngine.loadScript(
				`
				_G.hogs = {}
				local idx = 1
				pcall(function()
					local chunk = string.rep("X", 4096)
					while true do
						_G.hogs[idx] = chunk .. tostring(idx)
						idx = idx + 1
					end
				end)
				pcall(function()
					local small = string.rep("Y", 256)
					while true do
						_G.hogs[idx] = small .. tostring(idx)
						idx = idx + 1
					end
				end)
				listenEdit("editOutput", function(_id, data)
					return data
				end)
				function onOutput(_id, extra)
					return extra
				end
				`,
				host,
			);

			try {
				const edited = await reuseEngine.runEditHooks("editOutput", "A".repeat(10_000), host);
				expect(typeof edited).toBe("string");
			} catch (err) {
				expect(err).toBeInstanceOf(Error);
				expect(err).not.toBeInstanceOf(WebAssembly.RuntimeError);
				expect((err as Error).message).not.toMatch(/Aborted|abort\(\)/i);
				expect((err as Error).message).toMatch(/memory|ErrorMem/i);
			}

			try {
				const called = await reuseEngine.callLifecycle("onOutput", host, "Extra arg ".repeat(1500));
				expect(called === undefined || typeof called === "string").toBe(true);
			} catch (err) {
				expect(err).toBeInstanceOf(Error);
				expect(err).not.toBeInstanceOf(WebAssembly.RuntimeError);
				expect((err as Error).message).not.toMatch(/Aborted|abort\(\)/i);
				expect((err as Error).message).toMatch(/memory|ErrorMem/i);
			}

			// Syntax error at memory ceiling must also reject cleanly without abort()
			try {
				await reuseEngine.eval("function (@@@", host);
				expect.unreachable("Expected syntax or memory error");
			} catch (err) {
				expect(err).toBeInstanceOf(Error);
				expect(err).not.toBeInstanceOf(WebAssembly.RuntimeError);
				expect((err as Error).message).not.toMatch(/Aborted|abort\(\)/i);
			}
		} finally {
			reuseEngine.dispose();
		}

		// 2. Throwing error("boom") from a 100-frame call stack at memory ceiling must not abort() in luaL_traceback
		const traceEngine = new RisuLuaEngine({ timeoutMs: 3000, maxMemoryBytes: 2 * 1024 * 1024 });
		try {
			let caught: unknown;
			try {
				await traceEngine.eval(
					`
					_G.hogs = {}
					local idx = 1
					pcall(function()
						local chunk = string.rep("Z", 1024)
						while true do
							_G.hogs[idx] = chunk .. tostring(idx)
							idx = idx + 1
						end
					end)
					pcall(function()
						local tiny = string.rep("W", 64)
						while true do
							_G.hogs[idx] = tiny .. tostring(idx)
							idx = idx + 1
						end
					end)
					local function deep(n)
						if n <= 0 then
							error("boom")
						end
						return (deep(n - 1))
					end
					deep(100)
					`,
					host,
				);
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(Error);
			expect(caught).not.toBeInstanceOf(WebAssembly.RuntimeError);
			expect((caught as Error).message).not.toMatch(/Aborted|abort\(\)/i);
			expect((caught as Error).message).toMatch(/boom|not enough memory|ErrorMem/i);
		} finally {
			traceEngine.dispose();
		}

		// 3. Verify sharedLuaFactory remains completely unpoisoned
		const freshEngine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			expect(await freshEngine.eval("return 1 + 1", host)).toBe(2);
		} finally {
			freshEngine.dispose();
		}
	});

	it("clamps small and fractional maxMemoryBytes (0.5, 1024) to a safe bounded floor without aborting or disabling the cap", async () => {
		const host = new InMemoryTriggerHost();

		for (const configuredMax of [0.5, 1024]) {
			const engine = new RisuLuaEngine({ timeoutMs: 2000, maxMemoryBytes: configuredMax });
			try {
				// Basic evaluation must succeed cleanly without aborting in newThread()
				expect(await engine.eval("return 1", host)).toBe(1);

				// Memory cap must remain actively enforced (allocating ~4 MiB must fail cleanly, never succeed)
				let caught: unknown;
				try {
					await engine.eval(
						`
						local s = "0123456789abcdef"
						for i = 1, 18 do
							s = s .. s
						end
						return #s
						`,
						host,
					);
				} catch (err) {
					caught = err;
				}
				expect(caught).toBeInstanceOf(Error);
				expect(caught).not.toBeInstanceOf(WebAssembly.RuntimeError);
				expect((caught as Error).message).not.toMatch(/Aborted|abort\(\)/i);
				expect((caught as Error).message).toMatch(/not enough memory|ErrorMem|memory limit/i);
			} finally {
				engine.dispose();
			}
		}

		// Fresh engine executes cleanly afterward
		const freshEngine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			expect(await freshEngine.eval("return 1 + 1", host)).toBe(2);
		} finally {
			freshEngine.dispose();
		}
	});

	it("blocks CR R21 P0-1 _G.__newindex hijacking and protects runEditHooks/callLifecycle from unprotected metamethod execution", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 300, maxMemoryBytes: 2 * 1024 * 1024 });
		try {
			// 1. _G metatable is locked and cannot be inspected or replaced
			expect(await engine.eval(`return getmetatable(_G)`, host)).toBe("locked");

			// 2. Attempting to install an error-throwing _G.__newindex must be rejected cleanly
			await expect(
				engine.eval(`setmetatable(_G, { __newindex = function() error("unprotected abort boom") end })`, host),
			).rejects.toThrow(/modifying _G metatable is not allowed/i);

			// 3. Attempting to install an infinite-loop / memory-allocating _G.__newindex must be rejected cleanly
			await expect(
				engine.eval(`setmetatable(_G, { __newindex = function() while true do end end })`, host),
			).rejects.toThrow(/modifying _G metatable is not allowed/i);

			// 4. Attempting to clear _G metatable with nil must also be rejected
			await expect(engine.eval(`setmetatable(_G, nil)`, host)).rejects.toThrow(
				/modifying _G metatable is not allowed/i,
			);

			// 5. Register normal hooks and verify runEditHooks / callLifecycle succeed cleanly
			await engine.loadScript(
				`
				listenEdit("editOutput", function(_id, data)
					return data .. ":ok"
				end)
				function onOutput(_id, payload)
					return payload .. ":called"
				end
				`,
				host,
			);

			expect(await engine.runEditHooks("editOutput", "hello", host)).toBe("hello:ok");
			expect(await engine.callLifecycle("onOutput", host, "world")).toBe("world:called");
		} finally {
			engine.dispose();
		}
	});

	it("blocks CR R21 P0-2 >16 MiB host payloads cleanly before Lua allocation without triggering lua_atpanic/abort()", async () => {
		const host = new InMemoryTriggerHost();
		const payload17MiB = "A".repeat(17 * 1024 * 1024);
		const payload17MiBAlt = "B".repeat(17 * 1024 * 1024);

		// 1. Tight 2 MiB engine rejects 17 MiB payloads to runEditHooks and callLifecycle cleanly
		const tightEngine = new RisuLuaEngine({ timeoutMs: 2000, maxMemoryBytes: 2 * 1024 * 1024 });
		try {
			for (const runOp of [
				() => tightEngine.runEditHooks("editOutput", payload17MiB, host),
				() => tightEngine.callLifecycle("onOutput", host, payload17MiBAlt),
			]) {
				let caught: unknown;
				try {
					await runOp();
				} catch (err) {
					caught = err;
				}
				expect(caught).toBeInstanceOf(Error);
				expect(caught).not.toBeInstanceOf(WebAssembly.RuntimeError);
				expect((caught as Error).message).not.toMatch(/Aborted|abort\(\)/i);
				expect((caught as Error).message).toMatch(/Lua memory limit exceeded/i);
			}
			// Engine remains healthy after pre-rejection
			expect(await tightEngine.eval("return 1 + 1", host)).toBe(2);
		} finally {
			tightEngine.dispose();
		}

		// 2. Default 32 MiB engine also rejects >16 MiB (MAX_HOST_CALL_HEADROOM_BYTES) payloads cleanly
		const defaultEngine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			let caught: unknown;
			try {
				await defaultEngine.runEditHooks("editOutput", payload17MiB, host);
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(Error);
			expect(caught).not.toBeInstanceOf(WebAssembly.RuntimeError);
			expect((caught as Error).message).not.toMatch(/Aborted|abort\(\)/i);
			expect((caught as Error).message).toMatch(/Lua memory limit exceeded/i);
			expect(await defaultEngine.eval("return 2 + 2", host)).toBe(4);
		} finally {
			defaultEngine.dispose();
		}

		// 3. sharedLuaFactory remains completely unpoisoned
		const freshEngine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			expect(await freshEngine.eval("return 1 + 1", host)).toBe(2);
		} finally {
			freshEngine.dispose();
		}
	});

	it("prevents CR R21 P1 permanent engine wedging after rejected host payloads and reclaims transient Lua garbage", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 2000, maxMemoryBytes: 2 * 1024 * 1024 });
		try {
			await engine.loadScript(
				`
				listenEdit("editOutput", function(_id, data)
					return #data
				end)
				function onOutput(_id, data)
					return #data
				end
				`,
				host,
			);

			// 1. Pushing a 5 MiB string to runEditHooks & callLifecycle on a 2 MiB engine rejects cleanly
			//    and never wedges subsequent eval("return 1 + 1", host) calls.
			const payload5MiB = "X".repeat(5 * 1024 * 1024);
			await expect(engine.runEditHooks("editOutput", payload5MiB, host)).rejects.toThrow(/Lua memory limit exceeded/i);
			expect(await engine.eval("return 1 + 1", host)).toBe(2);

			await expect(engine.callLifecycle("onOutput", host, payload5MiB)).rejects.toThrow(/Lua memory limit exceeded/i);
			expect(await engine.eval("return 1 + 1", host)).toBe(2);

			// 2. Repeated medium payloads (500 KiB each, 6 iterations = 3 MiB cumulative > 2 MiB limit)
			//    are reclaimed via GC in finally so the engine never accumulates dead payloads or wedges.
			const payload500KiB = "M".repeat(500 * 1024);
			for (let i = 0; i < 6; i++) {
				expect(await engine.runEditHooks<unknown>("editOutput", payload500KiB, host)).toBe(500 * 1024);
				expect(await engine.callLifecycle("onOutput", host, payload500KiB)).toBe(500 * 1024);
			}

			// 3. Reclaimable Lua garbage near the 2 MiB ceiling is collected before host payload checks
			//    so legitimate payloads do not suffer false rejections.
			await engine.eval(
				`
				local tmp = {}
				for i = 1, 300 do
					tmp[i] = string.rep("G", 4096) .. tostring(i)
				end
				tmp = nil
				`,
				host,
			);
			expect(await engine.runEditHooks<unknown>("editOutput", payload500KiB, host)).toBe(500 * 1024);
			expect(await engine.eval("return 1 + 1", host)).toBe(2);
		} finally {
			engine.dispose();
		}
	});

	it("fails closed in estimateJsPayloadBytes on step cap and shares sanitizeLuaValue budget across variadic callLifecycle args (CR R22 P0)", async () => {
		const host = new InMemoryTriggerHost();
		const engine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			await engine.loadScript(
				`
				listenEdit("editOutput", function(_id, data)
					return data
				end)
				function onOutput(_id, first, second)
					return first
				end
				`,
				host,
			);

			const assertCleanRejection = async (runOp: () => Promise<unknown>, expectedPattern: RegExp) => {
				let caught: unknown;
				try {
					await runOp();
				} catch (err) {
					caught = err;
				}
				expect(caught).toBeInstanceOf(Error);
				expect(caught).not.toBeInstanceOf(WebAssembly.RuntimeError);
				expect((caught as Error).message).not.toMatch(/Aborted|abort\(\)/i);
				expect((caught as Error).message).toMatch(expectedPattern);
			};

			// 1. runEditHooks: 35 MiB string at index 0 hidden behind 99,998 trailing elements
			//    must fail closed in estimateJsPayloadBytes instead of bypassing assertHostPayloadFits.
			const editBypassPayload: unknown[] = ["A".repeat(35 * 1024 * 1024), ...Array(99_998).fill(1)];
			await assertCleanRejection(
				() => engine.runEditHooks("editOutput", editBypassPayload, host),
				/Lua memory limit exceeded|maximum allowed complexity/i,
			);
			expect(await engine.eval("return 1 + 1", host)).toBe(2);

			// 2. callLifecycle: 33 MiB string + 99,997-element trailing array must fail closed cleanly.
			const lifecycleStr = "A".repeat(33 * 1024 * 1024);
			await assertCleanRejection(
				() => engine.callLifecycle("onOutput", host, lifecycleStr, new Array(99_997).fill(0)),
				/Lua memory limit exceeded|maximum allowed complexity/i,
			);
			expect(await engine.eval("return 1 + 1", host)).toBe(2);

			// 3. callLifecycle: payload within sanitizeLuaArgs budget (99,999 total entries) that still
			//    hits estimateJsPayloadBytes step cap must fail closed with Lua memory limit exceeded.
			await assertCleanRejection(
				() => engine.callLifecycle("onOutput", host, lifecycleStr, new Array(99_995).fill(0)),
				/Lua memory limit exceeded/i,
			);
			expect(await engine.eval("return 1 + 1", host)).toBe(2);

			// 4. callLifecycle: multiple variadic arguments share one MAX_SANITIZE_ENTRIES budget
			//    (60,000 + 60,000 > 100,000 must be rejected cleanly).
			await assertCleanRejection(
				() => engine.callLifecycle("onOutput", host, new Array(60_000).fill(1), new Array(60_000).fill(2)),
				/maximum allowed complexity/i,
			);
			expect(await engine.eval("return 1 + 1", host)).toBe(2);
		} finally {
			engine.dispose();
		}

		// 5. sharedLuaFactory remains completely unpoisoned
		const freshEngine = new RisuLuaEngine({ timeoutMs: 2000 });
		try {
			expect(await freshEngine.eval("return 1 + 1", host)).toBe(2);
		} finally {
			freshEngine.dispose();
		}
	});
});
