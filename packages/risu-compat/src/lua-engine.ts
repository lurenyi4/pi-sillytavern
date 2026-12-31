import { type LuaEngine, LuaFactory, LuaLibraries, LuaTimeoutError } from "wasmoon";
import { type CbsContext, evaluateCbs } from "./cbs.ts";

export type LuaEditType = "editDisplay" | "editInput" | "editOutput" | "editRequest";

export interface TriggerChatMessage {
	role: "user" | "char" | "assistant" | "system";
	data: string;
	time?: number;
}

export interface TriggerLorebookEntry {
	key: string;
	secondkey?: string;
	comment: string;
	content: string;
	insertorder: number;
	alwaysActive: boolean;
	selective: boolean;
	useRegex?: boolean;
	enabled?: boolean;
}

export interface LuaAlertRecord {
	type: "normal" | "error" | "input" | "select";
	message: string;
}

/**
 * Host runtime interface bound into the sandboxed RisuAI Lua 5.4 VM.
 */
export interface TriggerRuntimeHost {
	getChatVar(key: string): string;
	setChatVar(key: string, value: string): void;
	getState?(key: string): unknown;
	setState?(key: string, value: unknown): void;
	getGlobalVar?(key: string): string;
	setGlobalVar?(key: string, value: string): void;

	getChat(index: number): TriggerChatMessage | null;
	setChat(index: number, data: string): void;
	setChatRole(index: number, role: string): void;
	addChat(role: string, data: string): void;
	insertChat(index: number, role: string, data: string): void;
	removeChat(index: number): void;
	cutChat(start: number, end: number): void;
	getChatLength(): number;
	getFullChat(): TriggerChatMessage[];
	setFullChat(chat: TriggerChatMessage[]): void;
	getCharacterLastMessage?(): string;
	getUserLastMessage?(): string;

	getName(): string;
	setName?(name: string): void;
	getDescription(): string;
	getPersonaName(): string;
	getPersonaDescription(): string;

	getLoreBooks?(search?: string): TriggerLorebookEntry[];
	loadLoreBooks?(reserve?: number): Array<{ data: string; role: string }>;
	upsertLocalLoreBook?(
		name: string,
		content: string,
		options?: {
			alwaysActive?: boolean;
			insertOrder?: number;
			key?: string;
			secondKey?: string;
			regex?: boolean;
		},
	): void;

	getCbsContext?(): Partial<CbsContext>;
	alertNormal?(message: string): void;
	alertError?(message: string): void;
	alertInput?(message: string): string | Promise<string>;
	stopChat?(): void;
	log?(...args: unknown[]): void;
	runCommand?(command: string): void | Promise<void>;
}

export interface RisuLuaEngineOptions {
	/** Maximum execution time in milliseconds per Lua invocation (default: 5000). */
	timeoutMs?: number;
	/** Default triggerId passed to RisuAI lifecycle callbacks (default: "trigger"). */
	triggerId?: string;
}

const DEFAULT_TIMEOUT_MS = 5000;
const sharedLuaFactory = new LuaFactory();
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isForbiddenProtoKey(key: string): boolean {
	return FORBIDDEN_PROTO_KEYS.has(key);
}

/**
 * Recursively clones plain JS arrays and objects crossing the Lua <-> JS boundary
 * while stripping prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * and discarding any prototype-hijacked chains.
 */
function sanitizeLuaValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
	if (value === null || typeof value !== "object") {
		return value;
	}
	const cached = seen.get(value);
	if (cached !== undefined) {
		return cached;
	}
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		seen.set(value, out);
		for (let i = 0; i < value.length; i++) {
			out.push(sanitizeLuaValue(value[i], seen));
		}
		return out;
	}
	const out: Record<string, unknown> = {};
	seen.set(value, out);
	for (const key of Object.keys(value)) {
		if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
		out[key] = sanitizeLuaValue((value as Record<string, unknown>)[key], seen);
	}
	return out;
}

const SANDBOX_BOOTSTRAP_LUA = `
io = nil
package = nil
require = nil
dofile = nil
loadfile = nil
debug = nil
collectgarbage = nil

if os then
	os.execute = nil
	os.remove = nil
	os.rename = nil
	os.exit = nil
	os.getenv = nil
	os.tmpname = nil
	os.setlocale = nil
end

do
	local _is_timed_out = __risu_is_timed_out
	__risu_is_timed_out = nil

	local _raw_error = error
	local _raw_type = type
	local _raw_tostring = tostring
	local _raw_tonumber = tonumber
	local _raw_select = select
	local _raw_pcall = pcall
	local _raw_xpcall = xpcall
	local _raw_load = load
	local _raw_table_pack = table.pack
	local _raw_table_unpack = table.unpack
	local _raw_table_concat = table.concat
	local _raw_table_insert = table.insert
	local _raw_table_remove = table.remove
	local _raw_table_move = table.move
	local _raw_table_sort = table.sort
	local _raw_math_tointeger = math.tointeger
	local _raw_math_floor = math.floor
	local _raw_math_max = math.max

	local MAX_STRING_OUTPUT_BYTES = 1000000
	local MAX_PATTERN_SUBJECT_BYTES = 200000
	local MAX_PATTERN_BYTES = 512
	local MAX_PATTERN_QUANTIFIERS = 8
	local MAX_CONSECUTIVE_QUANTIFIERS = 3
	local MAX_PATTERN_WORK_BUDGET = 12000000
	local MAX_GSUB_CAPTURE_REFS = 16
	local MAX_TABLE_OPS_COUNT = 200000
	local MAX_UNPACK_COUNT = 65536

	local function _check_timeout()
		if _is_timed_out() then
			_raw_error("Lua script execution timeout", 0)
		end
	end

	local function _to_int_arg(val)
		if val == nil then
			return nil
		end
		local num = _raw_tonumber(val)
		if num == nil then
			return nil
		end
		return _raw_math_tointeger(num)
	end

	local function _require_int_arg(val, argIdx, fnName)
		local intVal = _to_int_arg(val)
		if intVal ~= nil then
			return intVal
		end
		local vt = _raw_type(val)
		if vt == "number" then
			_raw_error("bad argument #" .. _raw_tostring(argIdx) .. " to '" .. fnName .. "' (number has no integer representation)", 3)
		end
		_raw_error("bad argument #" .. _raw_tostring(argIdx) .. " to '" .. fnName .. "' (number expected, got " .. vt .. ")", 3)
	end

	-- Wrap pcall so LuaTimeoutError / expired execution deadlines cannot be swallowed
	pcall = function(fn, ...)
		_check_timeout()
		local results = _raw_table_pack(_raw_pcall(fn, ...))
		if not results[1] and _is_timed_out() then
			_raw_error(results[2] or "Lua script execution timeout", 0)
		end
		_check_timeout()
		return _raw_table_unpack(results, 1, results.n)
	end

	-- Wrap xpcall so neither xpcall nor a custom message handler can swallow timeouts
	xpcall = function(fn, msgh, ...)
		_check_timeout()
		local wrappedMsgh = msgh
		if _raw_type(msgh) == "function" then
			wrappedMsgh = function(err)
				if _is_timed_out() then
					return err
				end
				return msgh(err)
			end
		end
		local results = _raw_table_pack(_raw_xpcall(fn, wrappedMsgh, ...))
		if not results[1] and _is_timed_out() then
			_raw_error(results[2] or "Lua script execution timeout", 0)
		end
		_check_timeout()
		return _raw_table_unpack(results, 1, results.n)
	end

	-- Sibling sweep: wrap coroutine.resume and coroutine.close which also catch errors as (false, err)
	if coroutine then
		if coroutine.resume then
			local _raw_coroutine_resume = coroutine.resume
			coroutine.resume = function(...)
				_check_timeout()
				local results = _raw_table_pack(_raw_coroutine_resume(...))
				if not results[1] and _is_timed_out() then
					_raw_error(results[2] or "Lua script execution timeout", 0)
				end
				_check_timeout()
				return _raw_table_unpack(results, 1, results.n)
			end
		end
		if coroutine.close then
			local _raw_coroutine_close = coroutine.close
			coroutine.close = function(...)
				_check_timeout()
				local results = _raw_table_pack(_raw_coroutine_close(...))
				if not results[1] and _is_timed_out() then
					_raw_error(results[2] or "Lua script execution timeout", 0)
				end
				_check_timeout()
				return _raw_table_unpack(results, 1, results.n)
			end
		end
	end

	-- Force text-only mode "t" on load() and bound chunk size / reader output
	if _raw_load then
		load = function(chunk, chunkname, _mode, ...)
			_check_timeout()
			local chunkArg = chunk
			local ct = _raw_type(chunk)
			if ct == "string" then
				if #chunk > MAX_STRING_OUTPUT_BYTES then
					_raw_error("load chunk exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
			elseif ct == "function" then
				local totalRead = 0
				chunkArg = function()
					_check_timeout()
					local piece = chunk()
					if _raw_type(piece) == "string" then
						totalRead = totalRead + #piece
						if totalRead > MAX_STRING_OUTPUT_BYTES then
							_raw_error("load reader output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
						end
					end
					return piece
				end
			end
			if _raw_select("#", ...) >= 1 then
				return _raw_load(chunkArg, chunkname, "t", (...))
			end
			return _raw_load(chunkArg, chunkname, "t")
		end
	end

	-- Bound os.date format string length to prevent C-level expansion OOM
	if os and os.date then
		local _raw_os_date = os.date
		os.date = function(fmt, time)
			_check_timeout()
			if _raw_type(fmt) == "string" and #fmt > 1024 then
				_raw_error("os.date format exceeds maximum allowed length (1024 bytes)", 2)
			end
			if time ~= nil then
				return _raw_os_date(fmt, time)
			end
			if fmt ~= nil then
				return _raw_os_date(fmt)
			end
			return _raw_os_date()
		end
	end

	-- Bound table.concat output size and snapshot elements in a single pass to prevent __index TOCTOU
	if _raw_table_concat then
		table.concat = function(list, sep, i, j)
			_check_timeout()
			if _raw_type(list) ~= "table" then
				return _raw_table_concat(list, sep, i, j)
			end
			local s = ""
			if sep ~= nil then
				local sepType = _raw_type(sep)
				if sepType == "string" or sepType == "number" then
					s = _raw_tostring(sep)
				else
					return _raw_table_concat(list, sep, i, j)
				end
			end
			local startIdx = 1
			if i ~= nil then
				startIdx = _require_int_arg(i, 3, "concat")
			end
			local endIdx
			if j ~= nil then
				endIdx = _require_int_arg(j, 4, "concat")
			else
				endIdx = _to_int_arg(#list)
				if endIdx == nil then
					_raw_error("object length is not an integer", 2)
				end
			end
			if startIdx > endIdx then
				return ""
			end
			local buf = {}
			local bufLen = 0
			local totalBytes = 0
			local sepLen = #s
			for idx = startIdx, endIdx do
				if (idx - startIdx) % 1024 == 0 then
					_check_timeout()
				end
				local v = list[idx]
				local vt = _raw_type(v)
				if vt == "string" then
					totalBytes = totalBytes + #v
				elseif vt == "number" then
					v = _raw_tostring(v)
					totalBytes = totalBytes + #v
				else
					_raw_error("invalid value (" .. vt .. ") at index " .. _raw_tostring(idx) .. " in table for 'concat'", 2)
				end
				if idx > startIdx then
					totalBytes = totalBytes + sepLen
				end
				if totalBytes > MAX_STRING_OUTPUT_BYTES then
					_raw_error("table.concat output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
				bufLen = bufLen + 1
				if bufLen > MAX_TABLE_OPS_COUNT then
					_raw_error("table.concat element count exceeds maximum allowed limit (" .. _raw_tostring(MAX_TABLE_OPS_COUNT) .. ")", 2)
				end
				buf[bufLen] = v
			end
			return _raw_table_concat(buf, s, 1, bufLen)
		end
	end

	-- Wrap table.insert and table.remove to snapshot #list once and bound shift loops against __len C-loop freezes
	if _raw_table_insert then
		table.insert = function(list, ...)
			_check_timeout()
			if _raw_type(list) ~= "table" then
				return _raw_table_insert(list, ...)
			end
			local nargs = _raw_select("#", ...)
			if nargs < 1 or nargs > 2 then
				_raw_error("wrong number of arguments to 'insert'", 2)
			end
			local len = _to_int_arg(#list)
			if len == nil then
				_raw_error("object length is not an integer", 2)
			end
			if len > MAX_TABLE_OPS_COUNT then
				_raw_error("table.insert length exceeds maximum allowed limit (" .. _raw_tostring(MAX_TABLE_OPS_COUNT) .. ")", 2)
			end
			if nargs == 1 then
				local val = _raw_select(1, ...)
				list[len + 1] = val
				return
			end
			local pos, val = ...
			local posInt = _require_int_arg(pos, 2, "insert")
			local e = len + 1
			if posInt < 1 or posInt > e then
				_raw_error("bad argument #2 to 'insert' (position out of bounds)", 2)
			end
			local shiftCount = e - posInt
			if shiftCount > MAX_TABLE_OPS_COUNT then
				_raw_error("table.insert shift count exceeds maximum allowed limit (" .. _raw_tostring(MAX_TABLE_OPS_COUNT) .. ")", 2)
			end
			for idx = e, posInt + 1, -1 do
				if (e - idx) % 1024 == 0 then
					_check_timeout()
				end
				list[idx] = list[idx - 1]
			end
			list[posInt] = val
		end
	end

	if _raw_table_remove then
		table.remove = function(list, pos)
			_check_timeout()
			if _raw_type(list) ~= "table" then
				if pos ~= nil then
					return _raw_table_remove(list, pos)
				end
				return _raw_table_remove(list)
			end
			local len = _to_int_arg(#list)
			if len == nil then
				_raw_error("object length is not an integer", 2)
			end
			local posInt
			if pos == nil then
				posInt = len
			else
				posInt = _require_int_arg(pos, 2, "remove")
			end
			if posInt ~= len and (posInt < 1 or posInt > len + 1) then
				_raw_error("bad argument #2 to 'remove' (position out of bounds)", 2)
			end
			if len <= 0 or posInt > len then
				return nil
			end
			local shiftCount = len - posInt
			if shiftCount > MAX_TABLE_OPS_COUNT or len > MAX_TABLE_OPS_COUNT then
				_raw_error("table.remove shift count exceeds maximum allowed limit (" .. _raw_tostring(MAX_TABLE_OPS_COUNT) .. ")", 2)
			end
			local removed = list[posInt]
			for idx = posInt, len - 1 do
				if (idx - posInt) % 1024 == 0 then
					_check_timeout()
				end
				list[idx] = list[idx + 1]
			end
			list[len] = nil
			return removed
		end
	end

	-- Sibling sweep: bound table.move, table.unpack, and table.sort against huge C loops
	if _raw_table_move then
		table.move = function(a1, f, e, t, a2)
			_check_timeout()
			local fInt = _to_int_arg(f)
			local eInt = _to_int_arg(e)
			if fInt and eInt and eInt >= fInt and (eInt - fInt + 1) > MAX_TABLE_OPS_COUNT then
				_raw_error("table.move count exceeds maximum allowed limit (" .. _raw_tostring(MAX_TABLE_OPS_COUNT) .. ")", 2)
			end
			if a2 ~= nil then
				return _raw_table_move(a1, f, e, t, a2)
			end
			return _raw_table_move(a1, f, e, t)
		end
	end

	if _raw_table_unpack then
		table.unpack = function(list, i, j)
			_check_timeout()
			local startIdx = 1
			if i ~= nil then
				startIdx = _require_int_arg(i, 2, "unpack")
			end
			local endIdx
			if j ~= nil then
				endIdx = _require_int_arg(j, 3, "unpack")
			else
				endIdx = _to_int_arg(#list)
				if endIdx == nil then
					_raw_error("object length is not an integer", 2)
				end
			end
			if endIdx >= startIdx then
				local exceeds = false
				if startIdx < 0 and endIdx >= 0 then
					exceeds = (endIdx - MAX_UNPACK_COUNT) >= startIdx
				else
					exceeds = (endIdx - startIdx) >= MAX_UNPACK_COUNT
				end
				if exceeds then
					_raw_error("table.unpack range exceeds maximum allowed limit (" .. _raw_tostring(MAX_UNPACK_COUNT) .. ")", 2)
				end
			end
			return _raw_table_unpack(list, startIdx, endIdx)
		end
	end

	if _raw_table_sort then
		table.sort = function(list, comp)
			_check_timeout()
			if _raw_type(list) == "table" and #list > MAX_TABLE_OPS_COUNT then
				_raw_error("table.sort length exceeds maximum allowed limit (" .. _raw_tostring(MAX_TABLE_OPS_COUNT) .. ")", 2)
			end
			if comp ~= nil then
				if _raw_type(comp) == "function" then
					return _raw_table_sort(list, function(a, b)
						_check_timeout()
						return comp(a, b)
					end)
				end
				return _raw_table_sort(list, comp)
			end
			return _raw_table_sort(list)
		end
	end

	-- Sibling sweep: bound utf8.char argument count
	if utf8 and utf8.char then
		local _raw_utf8_char = utf8.char
		utf8.char = function(...)
			_check_timeout()
			if _raw_select("#", ...) * 4 > MAX_STRING_OUTPUT_BYTES then
				_raw_error("utf8.char output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
			end
			return _raw_utf8_char(...)
		end
	end

	-- Harden string library against C-level OOM, catastrophic backtracking, and bytecode dumping
	if string then
		string.dump = nil

		local _raw_string_byte = string.byte
		local _raw_string_char = string.char
		local _raw_string_sub = string.sub
		local _raw_string_rep = string.rep
		local _raw_string_find = string.find
		local _raw_string_match = string.match
		local _raw_string_gsub = string.gsub
		local _raw_string_gmatch = string.gmatch
		local _raw_string_format = string.format
		local _raw_string_pack = string.pack
		local _raw_string_unpack = string.unpack

		local function _coerce_string(val, argIdx, fnName)
			local t = _raw_type(val)
			if t == "string" then
				return val
			elseif t == "number" then
				return _raw_tostring(val)
			end
			_raw_error("bad argument #" .. _raw_tostring(argIdx) .. " to '" .. fnName .. "' (string expected, got " .. t .. ")", 3)
		end

		local function _validate_pattern(subject, pattern, fnName, allowAnchor)
			local subjLen = #subject
			if subjLen > MAX_PATTERN_SUBJECT_BYTES then
				_raw_error(fnName .. " subject exceeds maximum allowed length (" .. _raw_tostring(MAX_PATTERN_SUBJECT_BYTES) .. " bytes)", 3)
			end
			local len = #pattern
			if len > MAX_PATTERN_BYTES then
				_raw_error(fnName .. " pattern exceeds maximum allowed length (" .. _raw_tostring(MAX_PATTERN_BYTES) .. " bytes)", 3)
			end

			local anchored = (allowAnchor ~= false) and (_raw_string_byte(pattern, 1) == 94)
			local isCanonicalTrim = anchored and (pattern == "^%s*(.-)%s*$")
			local idx = anchored and 2 or 1
			local quantifiers = 0
			local optionalCount = 0
			local consecutive = 0
			local maxConsecutive = 0
			local classCost = 0
			local backrefs = 0
			local atomsAfterLastQuantifier = 0
			local lastQuantifierIsBalanced = false

			while idx <= len do
				local b = _raw_string_byte(pattern, idx)
				if b == 40 or b == 41 then
					-- '(' or ')': capture boundary, does not reset adjacent quantified atoms
					idx = idx + 1
				else
					local isBalanced = false
					-- Parse one pattern atom
					if b == 37 then
						-- '%' escape / class / balanced / frontier / backreference
						local nextB = _raw_string_byte(pattern, idx + 1)
						if nextB == 98 then
							-- %bxy balanced match scans O(N) linearly
							isBalanced = true
							idx = idx + 4
						elseif nextB == 102 and _raw_string_byte(pattern, idx + 2) == 91 then
							-- %f[...] frontier tests both previous and current byte against the bracket class
							local classStart = idx + 3
							idx = classStart
							if _raw_string_byte(pattern, idx) == 94 then idx = idx + 1 end
							if _raw_string_byte(pattern, idx) == 93 then idx = idx + 1 end
							while idx <= len do
								local cb = _raw_string_byte(pattern, idx)
								if cb == 37 then
									idx = idx + 2
								elseif cb == 93 then
									idx = idx + 1
									break
								else
									idx = idx + 1
								end
							end
							classCost = classCost + _raw_math_max(1, idx - classStart) * 2
						elseif nextB and nextB >= 49 and nextB <= 57 then
							-- %1-%9 capture backreference performs O(subjLen) memcmp per backtracking state
							backrefs = backrefs + 1
							idx = idx + 2
						else
							idx = idx + 2
						end
					elseif b == 91 then
						-- '[' character class scans linearly per tested character
						local classStart = idx + 1
						idx = classStart
						if _raw_string_byte(pattern, idx) == 94 then idx = idx + 1 end
						if _raw_string_byte(pattern, idx) == 93 then idx = idx + 1 end
						while idx <= len do
							local cb = _raw_string_byte(pattern, idx)
							if cb == 37 then
								idx = idx + 2
							elseif cb == 93 then
								idx = idx + 1
								break
							else
								idx = idx + 1
							end
						end
						classCost = classCost + _raw_math_max(1, idx - classStart)
					else
						idx = idx + 1
					end

					if isBalanced then
						quantifiers = quantifiers + 1
						consecutive = consecutive + 1
						if consecutive > maxConsecutive then
							maxConsecutive = consecutive
						end
						atomsAfterLastQuantifier = 0
						lastQuantifierIsBalanced = true
					else
						-- Separate backtracking-capable quantifiers (*, +, -) from ? (0-or-1, factor of 2)
						local q = _raw_string_byte(pattern, idx)
						if q == 42 or q == 43 or q == 45 then
							quantifiers = quantifiers + 1
							consecutive = consecutive + 1
							if consecutive > maxConsecutive then
								maxConsecutive = consecutive
							end
							atomsAfterLastQuantifier = 0
							lastQuantifierIsBalanced = false
							idx = idx + 1
						elseif q == 63 then
							optionalCount = optionalCount + 1
							consecutive = 0
							if quantifiers > 0 then
								atomsAfterLastQuantifier = atomsAfterLastQuantifier + 1
							end
							idx = idx + 1
						else
							consecutive = 0
							if quantifiers > 0 then
								atomsAfterLastQuantifier = atomsAfterLastQuantifier + 1
							end
						end
					end
				end
			end

			if quantifiers > MAX_PATTERN_QUANTIFIERS then
				_raw_error(fnName .. " pattern exceeds maximum quantifier count (" .. _raw_tostring(MAX_PATTERN_QUANTIFIERS) .. ")", 3)
			end
			if optionalCount > 16 then
				_raw_error(fnName .. " pattern exceeds maximum optional quantifier count (16)", 3)
			end
			if not isCanonicalTrim then
				if maxConsecutive > MAX_CONSECUTIVE_QUANTIFIERS then
					_raw_error(fnName .. " pattern has excessive consecutive quantifiers (" .. _raw_tostring(maxConsecutive) .. ")", 3)
				end
				if maxConsecutive >= 3 and subjLen > 64 then
					_raw_error(fnName .. " pattern complexity exceeds limit for subject length", 3)
				end
				if maxConsecutive >= 2 and subjLen > 512 then
					_raw_error(fnName .. " pattern complexity exceeds limit for subject length", 3)
				end
			end
			-- Combinatorial upper bound on Lua lstrlib.c states, scaled by bracket-class/frontier scan cost,
			-- '?' branching factor (2^optionalCount), and %1-%9 backreference memcmp cost
			if subjLen > 0 then
				local exponent
				if isCanonicalTrim then
					exponent = 2
				else
					local effectiveQuantifiers = quantifiers
					-- A trailing *, +, or - with no following matchable atoms never backtracks in lstrlib.c
					if quantifiers >= 1 and atomsAfterLastQuantifier == 0 and not lastQuantifierIsBalanced then
						effectiveQuantifiers = quantifiers - 1
					end
					if effectiveQuantifiers == 0 then
						exponent = 1 + backrefs
					else
						exponent = (anchored and effectiveQuantifiers or (effectiveQuantifiers + 1)) + backrefs
					end
				end
				local classMultiplier = classCost > 1 and classCost or 1
				local optionalFactor = optionalCount > 0 and (2 ^ optionalCount) or 1
				local work = optionalFactor * classMultiplier
				if work > MAX_PATTERN_WORK_BUDGET then
					_raw_error(fnName .. " pattern complexity exceeds work budget for subject length", 3)
				end
				for step = 1, exponent do
					work = (work * (subjLen + step)) / step
					if work > MAX_PATTERN_WORK_BUDGET then
						_raw_error(fnName .. " pattern complexity exceeds work budget for subject length", 3)
					end
				end
			end
		end

		if _raw_string_byte then
			string.byte = function(s, i, j)
				_check_timeout()
				local str = _coerce_string(s, 1, "byte")
				local len = #str
				local startPos = 1
				if i ~= nil then
					startPos = _require_int_arg(i, 2, "byte")
				end
				local relStart
				if startPos > 0 then
					relStart = startPos
				elseif startPos == 0 or startPos < -len then
					relStart = 1
				else
					relStart = len + startPos + 1
				end
				local endPos = startPos
				if j ~= nil then
					endPos = _require_int_arg(j, 3, "byte")
				end
				local relEnd
				if endPos > len then
					relEnd = len
				elseif endPos >= 0 then
					relEnd = endPos
				elseif endPos < -len then
					relEnd = 0
				else
					relEnd = len + endPos + 1
				end
				if relEnd >= relStart and (relEnd - relStart + 1) > MAX_UNPACK_COUNT then
					_raw_error("string.byte range exceeds maximum allowed limit (" .. _raw_tostring(MAX_UNPACK_COUNT) .. ")", 2)
				end
				if j ~= nil then
					return _raw_string_byte(str, startPos, endPos)
				elseif i ~= nil then
					return _raw_string_byte(str, startPos)
				end
				return _raw_string_byte(str)
			end
		end

		if _raw_string_char then
			string.char = function(...)
				_check_timeout()
				if _raw_select("#", ...) > MAX_STRING_OUTPUT_BYTES then
					_raw_error("string.char output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
				return _raw_string_char(...)
			end
		end

		string.rep = function(s, n, sep)
			_check_timeout()
			local str = _coerce_string(s, 1, "rep")
			local intN = _to_int_arg(n)
			if not intN then
				_raw_error("bad argument #2 to 'rep' (number has no integer representation)", 2)
			end
			local sepStr = ""
			if sep ~= nil then
				sepStr = _coerce_string(sep, 3, "rep")
			end
			if intN <= 0 then
				return ""
			end
			if #str == 0 and #sepStr == 0 then
				return ""
			end
			if intN > MAX_STRING_OUTPUT_BYTES or (#str * intN + #sepStr * (intN - 1)) > MAX_STRING_OUTPUT_BYTES then
				_raw_error("string.rep output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
			end
			if sep ~= nil then
				return _raw_string_rep(str, intN, sepStr)
			end
			return _raw_string_rep(str, intN)
		end

		string.find = function(s, pattern, init, plain)
			_check_timeout()
			local str = _coerce_string(s, 1, "find")
			local pat = _coerce_string(pattern, 2, "find")
			if plain then
				if #str > MAX_STRING_OUTPUT_BYTES then
					_raw_error("string.find subject exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
				if #pat > MAX_STRING_OUTPUT_BYTES then
					_raw_error("string.find pattern exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
				if #pat > 0 and #str >= #pat then
					local plainWork = (#str - #pat + 1) * #pat
					if plainWork > MAX_PATTERN_WORK_BUDGET then
						_raw_error("string.find plain search complexity exceeds work budget", 2)
					end
				end
				return _raw_string_find(str, pat, init, true)
			end
			_validate_pattern(str, pat, "string.find", true)
			return _raw_string_find(str, pat, init, false)
		end

		string.match = function(s, pattern, init)
			_check_timeout()
			local str = _coerce_string(s, 1, "match")
			local pat = _coerce_string(pattern, 2, "match")
			-- O(N) fast path for Lua's canonical trim idiom on any subject length up to MAX_PATTERN_SUBJECT_BYTES
			if pat == "^%s*(.-)%s*$" and (init == nil or init == 1) then
				if #str > MAX_PATTERN_SUBJECT_BYTES then
					_raw_error("string.match subject exceeds maximum allowed length (" .. _raw_tostring(MAX_PATTERN_SUBJECT_BYTES) .. " bytes)", 2)
				end
				local first = _raw_string_find(str, "%S")
				if not first then
					return ""
				end
				local last = #str
				local scanned = 0
				while last >= first do
					scanned = scanned + 1
					if scanned % 4096 == 0 then
						_check_timeout()
					end
					local b = _raw_string_byte(str, last)
					if b == 32 or (b >= 9 and b <= 13) then
						last = last - 1
					else
						break
					end
				end
				return _raw_string_sub(str, first, last)
			end
			_validate_pattern(str, pat, "string.match", true)
			return _raw_string_match(str, pat, init)
		end

		string.gsub = function(s, pattern, repl, n)
			_check_timeout()
			local str = _coerce_string(s, 1, "gsub")
			local pat = _coerce_string(pattern, 2, "gsub")
			_validate_pattern(str, pat, "string.gsub", true)

			local limitN = nil
			if n ~= nil then
				limitN = _to_int_arg(n)
				if not limitN then
					_raw_error("bad argument #4 to 'gsub' (number has no integer representation)", 2)
				end
			end

			local replType = _raw_type(repl)
			if replType == "string" or replType == "number" then
				local replStr = _raw_tostring(repl)
				if limitN ~= nil and limitN <= 0 then
					return str, 0
				end
				if #replStr > MAX_STRING_OUTPUT_BYTES then
					_raw_error("string.gsub replacement exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
				-- Guard against capture-amplification bombs (e.g. "%0%0%0...")
				local captureRefs = 0
				local rIdx = 1
				while rIdx <= #replStr do
					if _raw_string_byte(replStr, rIdx) == 37 then
						local nb = _raw_string_byte(replStr, rIdx + 1)
						if nb and nb >= 48 and nb <= 57 then
							captureRefs = captureRefs + 1
							if captureRefs > MAX_GSUB_CAPTURE_REFS then
								_raw_error("string.gsub replacement has excessive capture references", 2)
							end
						end
						rIdx = rIdx + 2
					else
						rIdx = rIdx + 1
					end
				end
				-- Non-overlapping matches imply total captured bytes <= captureRefs * #str (+ 16/match for position captures)
				local budgetForMatches = MAX_STRING_OUTPUT_BYTES - (#str * (captureRefs + 1))
				if budgetForMatches < 0 then
					_raw_error("string.gsub output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
				local perMatchBytes = #replStr + captureRefs * 16
				local maxMatches = (limitN ~= nil and limitN < (#str + 1)) and limitN or (#str + 1)
				if perMatchBytes > 0 and maxMatches * perMatchBytes > budgetForMatches then
					local maxSafe = _raw_math_floor(budgetForMatches / perMatchBytes)
					-- Probe replacement count safely if large repl could OOM on many matches
					local _, matchCount = _raw_string_gsub(str, pat, "", maxSafe + 1)
					if matchCount > maxSafe then
						_raw_error("string.gsub output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
					end
				end
				if limitN ~= nil then
					return _raw_string_gsub(str, pat, replStr, limitN)
				end
				return _raw_string_gsub(str, pat, replStr)
			elseif replType == "table" then
				if limitN ~= nil and limitN <= 0 then
					return str, 0
				end
				local totalReplBytes = #str
				local wrappedRepl = function(...)
					_check_timeout()
					local key = _raw_select(1, ...)
					local r = repl[key]
					if r == nil or r == false then
						return r
					end
					local rt = _raw_type(r)
					if rt == "string" then
						totalReplBytes = totalReplBytes + #r
					elseif rt == "number" then
						r = _raw_tostring(r)
						totalReplBytes = totalReplBytes + #r
					end
					if totalReplBytes > MAX_STRING_OUTPUT_BYTES then
						_raw_error("string.gsub output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
					end
					return r
				end
				if limitN ~= nil then
					return _raw_string_gsub(str, pat, wrappedRepl, limitN)
				end
				return _raw_string_gsub(str, pat, wrappedRepl)
			elseif replType == "function" then
				if limitN ~= nil and limitN <= 0 then
					return str, 0
				end
				local totalReplBytes = #str
				local wrappedRepl = function(...)
					_check_timeout()
					local r = repl(...)
					local rt = _raw_type(r)
					if rt == "string" then
						totalReplBytes = totalReplBytes + #r
					elseif rt == "number" then
						r = _raw_tostring(r)
						totalReplBytes = totalReplBytes + #r
					end
					if totalReplBytes > MAX_STRING_OUTPUT_BYTES then
						_raw_error("string.gsub output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
					end
					return r
				end
				if limitN ~= nil then
					return _raw_string_gsub(str, pat, wrappedRepl, limitN)
				end
				return _raw_string_gsub(str, pat, wrappedRepl)
			end

			if limitN ~= nil then
				return _raw_string_gsub(str, pat, repl, limitN)
			end
			return _raw_string_gsub(str, pat, repl)
		end

		string.gmatch = function(s, pattern, init)
			_check_timeout()
			local str = _coerce_string(s, 1, "gmatch")
			local pat = _coerce_string(pattern, 2, "gmatch")
			-- In Lua 5.4 lstrlib.c, '^' is literal in gmatch (not an anchor)
			_validate_pattern(str, pat, "string.gmatch", false)
			local iter = init ~= nil and _raw_string_gmatch(str, pat, init) or _raw_string_gmatch(str, pat)
			return function(...)
				_check_timeout()
				return iter(...)
			end
		end

		if _raw_string_format then
			string.format = function(fmt, ...)
				_check_timeout()
				local fmtStr = _coerce_string(fmt, 1, "format")
				local fmtLen = #fmtStr
				if fmtLen > MAX_STRING_OUTPUT_BYTES then
					_raw_error("string.format output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
				local numArgs = _raw_select("#", ...)
				local safeArgs = _raw_table_pack(...)
				local estimatedBytes = 0
				local argIdx = 1
				local idx = 1

				while idx <= fmtLen do
					local b = _raw_string_byte(fmtStr, idx)
					if b ~= 37 then
						estimatedBytes = estimatedBytes + 1
						idx = idx + 1
					else
						local nextB = _raw_string_byte(fmtStr, idx + 1)
						if nextB == 37 then
							estimatedBytes = estimatedBytes + 1
							idx = idx + 2
						else
							idx = idx + 1
							-- Skip flags: '-', '+', ' ', '#', '0'
							while idx <= fmtLen do
								local fb = _raw_string_byte(fmtStr, idx)
								if fb == 45 or fb == 43 or fb == 32 or fb == 35 or fb == 48 then
									idx = idx + 1
								else
									break
								end
							end
							-- Parse optional width
							local width = 0
							while idx <= fmtLen do
								local wb = _raw_string_byte(fmtStr, idx)
								if wb >= 48 and wb <= 57 then
									width = width * 10 + (wb - 48)
									if width > 65536 then
										_raw_error("string.format width exceeds maximum allowed size (65536)", 2)
									end
									idx = idx + 1
								else
									break
								end
							end
							-- Parse optional precision
							local prec = 0
							if idx <= fmtLen and _raw_string_byte(fmtStr, idx) == 46 then
								idx = idx + 1
								while idx <= fmtLen do
									local pb = _raw_string_byte(fmtStr, idx)
									if pb >= 48 and pb <= 57 then
										prec = prec * 10 + (pb - 48)
										if prec > 65536 then
											_raw_error("string.format precision exceeds maximum allowed size (65536)", 2)
										end
										idx = idx + 1
									else
										break
									end
								end
							end
							local spec = _raw_string_byte(fmtStr, idx)
							if spec then
								idx = idx + 1
								if argIdx <= numArgs then
									local val = safeArgs[argIdx]
									if spec == 115 then
										-- %s: convert once into safeArgs to prevent __tostring TOCTOU
										local strVal = _raw_tostring(val)
										safeArgs[argIdx] = strVal
										estimatedBytes = estimatedBytes + _raw_math_max(#strVal, width)
									elseif spec == 113 then
										-- %q: escaping can expand strings up to 4x plus quotes
										local qEst = _raw_type(val) == "string" and (#val * 4 + 2) or 64
										estimatedBytes = estimatedBytes + _raw_math_max(qEst, width)
									else
										estimatedBytes = estimatedBytes + _raw_math_max(512, width + prec + 64)
									end
								end
								argIdx = argIdx + 1
							end
						end
					end
					if estimatedBytes > MAX_STRING_OUTPUT_BYTES then
						_raw_error("string.format output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
					end
				end

				return _raw_string_format(fmtStr, _raw_table_unpack(safeArgs, 1, numArgs))
			end
		end

		if _raw_string_pack then
			string.pack = function(fmt, ...)
				_check_timeout()
				local fmtStr = _coerce_string(fmt, 1, "pack")
				if #fmtStr > 256 then
					_raw_error("string.pack format exceeds maximum allowed length (256 bytes)", 2)
				end
				-- Bound both fixed-width specifiers and cumulative variadic string argument lengths
				local estimatedBytes = #fmtStr * 16
				local numVal = 0
				for idx = 1, #fmtStr do
					local b = _raw_string_byte(fmtStr, idx)
					if b >= 48 and b <= 57 then
						numVal = numVal * 10 + (b - 48)
						if numVal > 65536 then
							_raw_error("string.pack format width exceeds maximum allowed size (65536 bytes)", 2)
						end
					else
						if numVal > 0 then
							estimatedBytes = estimatedBytes + numVal
							numVal = 0
						end
					end
				end
				if numVal > 0 then
					estimatedBytes = estimatedBytes + numVal
				end
				local numArgs = _raw_select("#", ...)
				for argIdx = 1, numArgs do
					local v = _raw_select(argIdx, ...)
					local vt = _raw_type(v)
					if vt == "string" then
						estimatedBytes = estimatedBytes + #v
					elseif vt == "number" then
						estimatedBytes = estimatedBytes + 16
					end
					if estimatedBytes > MAX_STRING_OUTPUT_BYTES then
						_raw_error("string.pack output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
					end
				end
				if estimatedBytes > MAX_STRING_OUTPUT_BYTES then
					_raw_error("string.pack output exceeds maximum allowed length (" .. _raw_tostring(MAX_STRING_OUTPUT_BYTES) .. " bytes)", 2)
				end
				return _raw_string_pack(fmtStr, ...)
			end
		end

		if _raw_string_unpack then
			string.unpack = function(fmt, s, pos)
				_check_timeout()
				local fmtStr = _coerce_string(fmt, 1, "unpack")
				if #fmtStr > 256 then
					_raw_error("string.unpack format exceeds maximum allowed length (256 bytes)", 2)
				end
				local str = _coerce_string(s, 2, "unpack")
				local numVal = 0
				for idx = 1, #fmtStr do
					local b = _raw_string_byte(fmtStr, idx)
					if b >= 48 and b <= 57 then
						numVal = numVal * 10 + (b - 48)
						if numVal > 65536 then
							_raw_error("string.unpack format width exceeds maximum allowed size (65536 bytes)", 2)
						end
					else
						numVal = 0
					end
				end
				if pos ~= nil then
					local posInt = _require_int_arg(pos, 3, "unpack")
					return _raw_string_unpack(fmtStr, str, posInt)
				end
				return _raw_string_unpack(fmtStr, str)
			end
		end

		-- Ensure string method syntax (s:rep, s:find, s:match, s:gsub, s:gmatch, s:format, s:dump)
		-- uses the exact hardened string table instead of a separate metatable copy.
		local strMt = getmetatable("")
		if _raw_type(strMt) == "table" then
			strMt.__index = string
		end
	end
end

__risu_edit_listeners = {
	editDisplay = {},
	editInput = {},
	editOutput = {},
	editRequest = {},
}

function listenEdit(editType, callback)
	if type(editType) ~= "string" or type(callback) ~= "function" then
		return
	end
	local list = __risu_edit_listeners[editType]
	if list then
		table.insert(list, callback)
	end
end

function async(fn)
	if type(fn) ~= "function" then
		return fn
	end
	return function(...)
		return fn(...)
	end
end

function await(val)
	if __risu_is_promise(val) then
		return val:await()
	end
	return val
end

function __risu_invoke_global(fnName, ...)
	local fn = _G[fnName]
	if type(fn) == "function" then
		return fn(...)
	end
	return nil
end

function __risu_run_edit_hooks(editType, triggerId, data)
	local list = __risu_edit_listeners[editType]
	if not list or #list == 0 then
		return data
	end
	local current = data
	for i = 1, #list do
		local cb = list[i]
		local res = cb(triggerId, current)
		if res ~= nil then
			current = res
		end
	end
	return current
end
`;

function normalizeRoleToLua(role: string): "user" | "char" | "system" {
	if (role === "assistant" || role === "char" || role === "model") return "char";
	if (role === "system") return "system";
	return "user";
}

function toLuaChatObject(msg: TriggerChatMessage | null): { role: string; data: string; time?: number } | undefined {
	if (!msg) return undefined;
	return {
		role: normalizeRoleToLua(msg.role),
		data: msg.data,
		...(msg.time !== undefined ? { time: msg.time } : {}),
	};
}

function fromLuaChatTable(raw: unknown): TriggerChatMessage[] {
	if (!raw || typeof raw !== "object") return [];
	const items: unknown[] = Array.isArray(raw)
		? raw
		: Object.keys(raw as Record<string, unknown>)
				.sort((a, b) => Number(a) - Number(b))
				.map((k) => (raw as Record<string, unknown>)[k]);

	const result: TriggerChatMessage[] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const rawRole = typeof rec.role === "string" ? rec.role : "user";
		const role: TriggerChatMessage["role"] =
			rawRole === "char" || rawRole === "assistant" || rawRole === "model"
				? "char"
				: rawRole === "system"
					? "system"
					: "user";
		const data = typeof rec.data === "string" ? rec.data : typeof rec.content === "string" ? rec.content : "";
		const time = typeof rec.time === "number" ? rec.time : undefined;
		result.push({ role, data, ...(time !== undefined ? { time } : {}) });
	}
	return result;
}

function toCbsVariableRecord(source: Record<string, unknown>): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	for (const [k, v] of Object.entries(source)) {
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
			out[k] = v;
		} else if (v !== null && v !== undefined) {
			out[k] = JSON.stringify(v);
		}
	}
	return out;
}

function closeLuaEngine(engine: LuaEngine | null): void {
	if (!engine) return;
	try {
		if (!engine.global.isClosed()) {
			engine.global.close();
		}
	} catch {
		// Ignore double-close errors
	}
}

/**
 * Sandboxed `wasmoon` Lua 5.4 runtime implementing the RisuAI Trigger Lua API.
 */
export class RisuLuaEngine {
	private engine: LuaEngine | null = null;
	private disposed = false;
	private currentHost: TriggerRuntimeHost | null = null;
	private execChain: Promise<void> = Promise.resolve();
	private activeOps = 0;
	private activeDeadlineMs: number | null = null;
	private readonly timeoutMs: number;
	private readonly triggerId: string;
	private readonly logs: string[] = [];
	private readonly alerts: LuaAlertRecord[] = [];
	private stopped = false;

	constructor(options: RisuLuaEngineOptions = {}) {
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.triggerId = options.triggerId ?? "trigger";
	}

	private closeEngineNow(): void {
		const engine = this.engine;
		this.engine = null;
		this.currentHost = null;
		closeLuaEngine(engine);
	}

	private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
		const run = async (): Promise<T> => {
			this.activeOps += 1;
			try {
				return await fn();
			} finally {
				this.activeOps -= 1;
				if (this.disposed && this.activeOps === 0) {
					this.closeEngineNow();
				}
			}
		};
		const next = this.execChain.then(run, run);
		this.execChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	getLogs(): string[] {
		return [...this.logs];
	}

	getAlerts(): LuaAlertRecord[] {
		return [...this.alerts];
	}

	wasStopped(): boolean {
		return this.stopped;
	}

	resetRunState(): void {
		this.logs.length = 0;
		this.alerts.length = 0;
		this.stopped = false;
	}

	/**
	 * Initializes the sandboxed Lua 5.4 WASM VM and binds RisuAI API globals.
	 */
	async init(host: TriggerRuntimeHost): Promise<void> {
		return this.runExclusive(() => this.initUnlocked(host));
	}

	private async initUnlocked(host: TriggerRuntimeHost): Promise<void> {
		if (this.disposed) {
			throw new Error("RisuLuaEngine has been disposed");
		}
		this.currentHost = host;
		if (this.engine) {
			return;
		}

		const engine = await sharedLuaFactory.createEngine({
			openStandardLibs: false,
			enableProxy: false,
			functionTimeout: this.timeoutMs,
		});

		try {
			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}

			// Load only safe Lua 5.4 standard libraries (explicitly excluding io, package, debug)
			engine.global.loadLibrary(LuaLibraries.Base);
			engine.global.loadLibrary(LuaLibraries.Coroutine);
			engine.global.loadLibrary(LuaLibraries.Table);
			engine.global.loadLibrary(LuaLibraries.String);
			engine.global.loadLibrary(LuaLibraries.UTF8);
			engine.global.loadLibrary(LuaLibraries.Math);
			engine.global.loadLibrary(LuaLibraries.OS);

			this.bindHostApi(engine);
			await this.executeInThreadOn(engine, SANDBOX_BOOTSTRAP_LUA);

			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}

			this.engine = engine;
		} catch (error) {
			closeLuaEngine(engine);
			throw error;
		}
	}

	/**
	 * Updates the active host reference (e.g., when switching to a read-only display host).
	 */
	setHost(host: TriggerRuntimeHost): void {
		this.currentHost = host;
	}

	/**
	 * Loads and executes a Lua script chunk inside the sandbox with timeout protection.
	 */
	async loadScript(code: string, host?: TriggerRuntimeHost): Promise<unknown> {
		return this.runExclusive(async () => {
			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}
			if (host) {
				await this.initUnlocked(host);
			} else if (!this.engine) {
				throw new Error("RisuLuaEngine must be initialized with a host before loadScript()");
			}
			return this.executeInThread(code);
		});
	}

	/**
	 * Calls a global Lua lifecycle function (e.g. `onStart`, `onInput`, `onOutput`, `onButtonClick`).
	 */
	async callLifecycle(
		fnName: "onStart" | "onInput" | "onOutput" | "onButtonClick",
		host: TriggerRuntimeHost,
		...extraArgs: unknown[]
	): Promise<unknown> {
		return this.runExclusive(() => this.callLifecycleUnlocked(fnName, host, ...extraArgs));
	}

	/**
	 * Atomically resets run state, invokes a lifecycle function (if provided), and snapshots logs/alerts/stopped
	 * under the per-engine mutex so concurrent trigger executions cannot clobber each other's run state.
	 */
	async runLifecycleWithState(
		fnName: "onStart" | "onInput" | "onOutput" | "onButtonClick" | undefined,
		host: TriggerRuntimeHost,
		...extraArgs: unknown[]
	): Promise<{ result: unknown; logs: string[]; alerts: LuaAlertRecord[]; stopped: boolean }> {
		return this.runExclusive(async () => {
			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}
			this.resetRunState();
			const result = fnName ? await this.callLifecycleUnlocked(fnName, host, ...extraArgs) : undefined;
			return {
				result,
				logs: [...this.logs],
				alerts: [...this.alerts],
				stopped: this.stopped,
			};
		});
	}

	private async callLifecycleUnlocked(
		fnName: "onStart" | "onInput" | "onOutput" | "onButtonClick",
		host: TriggerRuntimeHost,
		...extraArgs: unknown[]
	): Promise<unknown> {
		await this.initUnlocked(host);
		const engine = this.engine!;
		engine.global.set("__risu_call_fn", fnName);
		engine.global.set("__risu_call_args", [this.triggerId, ...extraArgs]);
		try {
			return await this.executeInThread("return __risu_invoke_global(__risu_call_fn, table.unpack(__risu_call_args))");
		} finally {
			engine.global.set("__risu_call_fn", undefined);
			engine.global.set("__risu_call_args", undefined);
		}
	}

	/**
	 * Runs all `listenEdit(editType, callback)` handlers registered by the loaded Lua script.
	 */
	async runEditHooks<T = string>(editType: LuaEditType, data: T, host: TriggerRuntimeHost): Promise<T> {
		return this.runExclusive(async () => {
			await this.initUnlocked(host);
			const engine = this.engine!;
			engine.global.set("__risu_edit_type", editType);
			engine.global.set("__risu_edit_id", this.triggerId);
			engine.global.set("__risu_edit_data", data);
			try {
				const res = await this.executeInThread(
					"return __risu_run_edit_hooks(__risu_edit_type, __risu_edit_id, __risu_edit_data)",
				);
				return (res === undefined || res === null ? data : res) as T;
			} finally {
				engine.global.set("__risu_edit_type", undefined);
				engine.global.set("__risu_edit_id", undefined);
				engine.global.set("__risu_edit_data", undefined);
			}
		});
	}

	/**
	 * Evaluates an arbitrary Lua expression or snippet inside the sandbox (useful for testing/inspection).
	 */
	async eval(code: string, host?: TriggerRuntimeHost): Promise<unknown> {
		return this.runExclusive(async () => {
			if (this.disposed) {
				throw new Error("RisuLuaEngine has been disposed");
			}
			if (host) {
				await this.initUnlocked(host);
			} else if (!this.engine) {
				throw new Error("RisuLuaEngine is not initialized");
			}
			return this.executeInThread(code);
		});
	}

	/**
	 * Closes the underlying `wasmoon` WASM Lua VM and releases all native memory.
	 * If an exclusive Lua operation is currently in flight, marks the engine disposed immediately
	 * and defers closing the WASM VM until the active operation finishes cleanly.
	 */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.activeOps === 0) {
			this.closeEngineNow();
		}
	}

	private async executeInThread(code: string): Promise<unknown> {
		const engine = this.engine;
		if (!engine || this.disposed) {
			throw new Error("RisuLuaEngine is not initialized or already disposed");
		}
		return this.executeInThreadOn(engine, code);
	}

	private async executeInThreadOn(engine: LuaEngine, code: string): Promise<unknown> {
		const thread = engine.global.newThread();
		const prevDeadline = this.activeDeadlineMs;
		this.activeDeadlineMs = Date.now() + this.timeoutMs;
		try {
			thread.loadString(code);
			const result = await thread.run(0, { timeout: this.timeoutMs });
			return sanitizeLuaValue(result[0]);
		} catch (error) {
			if (error instanceof LuaTimeoutError || (error instanceof Error && /timeout|timed out/i.test(error.message))) {
				throw new Error(`Lua script execution timed out after ${this.timeoutMs}ms`);
			}
			throw error;
		} finally {
			this.activeDeadlineMs = prevDeadline;
			try {
				thread.close();
			} catch {
				// Ignore thread cleanup errors
			}
		}
	}

	private getHost(): TriggerRuntimeHost {
		if (!this.currentHost) {
			throw new Error("No TriggerRuntimeHost bound to RisuLuaEngine");
		}
		return this.currentHost;
	}

	private bindHostApi(engine: LuaEngine): void {
		const g = engine.global;

		// Internal helper for sandbox timeout enforcement (captured as upvalue & removed from _G in SANDBOX_BOOTSTRAP_LUA)
		g.set("__risu_is_timed_out", (): boolean => {
			return this.activeDeadlineMs !== null && Date.now() >= this.activeDeadlineMs;
		});

		// Internal helper for await()
		g.set("__risu_is_promise", (val: unknown): boolean => {
			return (
				val !== null &&
				(typeof val === "object" || typeof val === "function") &&
				typeof (val as PromiseLike<unknown>).then === "function"
			);
		});

		// JSON helper table
		g.set("json", {
			encode: (val: unknown): string => JSON.stringify(sanitizeLuaValue(val)),
			decode: (str: string): unknown => sanitizeLuaValue(JSON.parse(str)),
		});

		// ---- Variables & State ----
		g.set("getChatVar", (_triggerId: string, key: string): string => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return "";
			return this.getHost().getChatVar(key) ?? "";
		});

		g.set("setChatVar", (_triggerId: string, key: string, value: unknown): void => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return;
			this.getHost().setChatVar(key, value === undefined || value === null ? "" : String(value));
		});

		g.set("getState", (_triggerId: string, key: string): unknown => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return undefined;
			const host = this.getHost();
			if (host.getState) {
				const v = host.getState(key);
				return v === null ? undefined : sanitizeLuaValue(v);
			}
			const raw = host.getChatVar(key);
			if (!raw) return undefined;
			try {
				const parsed = JSON.parse(raw) as unknown;
				return parsed === null ? undefined : sanitizeLuaValue(parsed);
			} catch {
				return raw;
			}
		});

		g.set("setState", (_triggerId: string, key: string, value: unknown): void => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return;
			const safeValue = sanitizeLuaValue(value);
			const host = this.getHost();
			if (host.setState) {
				host.setState(key, safeValue);
				return;
			}
			host.setChatVar(key, JSON.stringify(safeValue ?? null));
		});

		g.set("getGlobalVar", (_triggerId: string, key: string): string => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return "";
			return this.getHost().getGlobalVar?.(key) ?? "";
		});

		g.set("setGlobalVar", (_triggerId: string, key: string, value: unknown): void => {
			if (typeof key !== "string" || isForbiddenProtoKey(key)) return;
			this.getHost().setGlobalVar?.(key, value === undefined || value === null ? "" : String(value));
		});

		// ---- Chat Inspection & Mutation ----
		g.set("getChat", (_triggerId: string, index: number) => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			return toLuaChatObject(this.getHost().getChat(idx));
		});

		g.set("setChat", (_triggerId: string, index: number, data: unknown): void => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			this.getHost().setChat(idx, data === undefined || data === null ? "" : String(data));
		});

		g.set("setChatRole", (_triggerId: string, index: number, role: string): void => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			this.getHost().setChatRole(idx, typeof role === "string" ? role : "char");
		});

		g.set("addChat", (_triggerId: string, role: string, data: unknown): void => {
			this.getHost().addChat(
				typeof role === "string" ? role : "char",
				data === undefined || data === null ? "" : String(data),
			);
		});

		g.set("insertChat", (_triggerId: string, index: number, role: string, data: unknown): void => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			this.getHost().insertChat(
				idx,
				typeof role === "string" ? role : "char",
				data === undefined || data === null ? "" : String(data),
			);
		});

		g.set("removeChat", (_triggerId: string, index: number): void => {
			const idx = typeof index === "number" ? Math.trunc(index) : 0;
			this.getHost().removeChat(idx);
		});

		g.set("cutChat", (_triggerId: string, start: number, end: number): void => {
			const s = typeof start === "number" ? Math.trunc(start) : 0;
			const e = typeof end === "number" ? Math.trunc(end) : this.getHost().getChatLength();
			this.getHost().cutChat(s, e);
		});

		g.set("getChatLength", (_triggerId: string): number => {
			return this.getHost().getChatLength();
		});

		g.set("getFullChat", (_triggerId: string) => {
			return this.getHost()
				.getFullChat()
				.map((m) => toLuaChatObject(m)!);
		});

		g.set("setFullChat", (_triggerId: string, chatTable: unknown): void => {
			this.getHost().setFullChat(fromLuaChatTable(chatTable));
		});

		g.set("getCharacterLastMessage", (_triggerId: string): string => {
			const host = this.getHost();
			if (host.getCharacterLastMessage) {
				return host.getCharacterLastMessage();
			}
			const messages = host.getFullChat();
			for (let i = messages.length - 1; i >= 0; i--) {
				if (messages[i].role === "char" || messages[i].role === "assistant") {
					return messages[i].data;
				}
			}
			return "";
		});

		g.set("getUserLastMessage", (_triggerId: string): string => {
			const host = this.getHost();
			if (host.getUserLastMessage) {
				return host.getUserLastMessage();
			}
			const messages = host.getFullChat();
			for (let i = messages.length - 1; i >= 0; i--) {
				if (messages[i].role === "user") {
					return messages[i].data;
				}
			}
			return "";
		});

		// ---- Character / Persona / Lorebook ----
		g.set("getName", (_triggerId: string): string => this.getHost().getName());

		g.set("setName", (_triggerId: string, name: string): void => {
			if (typeof name === "string") {
				this.getHost().setName?.(name);
			}
		});

		g.set("getDescription", (_triggerId: string): string => this.getHost().getDescription());

		g.set("getPersonaName", (_triggerId: string): string => this.getHost().getPersonaName());

		g.set("getPersonaDescription", (_triggerId: string): string => this.getHost().getPersonaDescription());

		g.set("getLoreBooks", (_triggerId: string, search?: string): TriggerLorebookEntry[] => {
			return this.getHost().getLoreBooks?.(typeof search === "string" ? search : undefined) ?? [];
		});

		g.set("loadLoreBooks", (_triggerId: string, reserve?: number) => {
			return this.getHost().loadLoreBooks?.(typeof reserve === "number" ? reserve : undefined) ?? [];
		});

		g.set(
			"upsertLocalLoreBook",
			(
				_triggerId: string,
				name: string,
				content: string,
				options?: {
					alwaysActive?: boolean;
					insertOrder?: number;
					key?: string;
					secondKey?: string;
					regex?: boolean;
				},
			): void => {
				if (typeof name !== "string") return;
				const safeOptions =
					options && typeof options === "object"
						? {
								...(typeof options.alwaysActive === "boolean" ? { alwaysActive: options.alwaysActive } : {}),
								...(typeof options.insertOrder === "number" ? { insertOrder: options.insertOrder } : {}),
								...(typeof options.key === "string" ? { key: options.key } : {}),
								...(typeof options.secondKey === "string" ? { secondKey: options.secondKey } : {}),
								...(typeof options.regex === "boolean" ? { regex: options.regex } : {}),
							}
						: undefined;
				this.getHost().upsertLocalLoreBook?.(name, typeof content === "string" ? content : "", safeOptions);
			},
		);

		// ---- CBS & Utilities ----
		g.set("cbs", (text: string): string => {
			if (typeof text !== "string") return "";
			const host = this.getHost();
			const extraCtx = host.getCbsContext?.() ?? {};
			const fullChat = host.getFullChat();
			const lastMsg = fullChat.length > 0 ? fullChat[fullChat.length - 1].data : "";
			const res = evaluateCbs(text, {
				char: host.getName(),
				user: host.getPersonaName(),
				persona: host.getPersonaDescription(),
				description: host.getDescription(),
				lastMessage: lastMsg,
				...extraCtx,
			});
			// Sync any {{setvar::...}} changes back into host
			for (const [k, v] of Object.entries(res.variables)) {
				if (host.getChatVar(k) !== v) {
					host.setChatVar(k, v);
				}
			}
			return res.text;
		});

		g.set("log", (...args: unknown[]): void => {
			const safeArgs = args.map((a) => sanitizeLuaValue(a));
			const formatted = safeArgs
				.map((a) => (typeof a === "string" ? a : a === undefined ? "nil" : JSON.stringify(a)))
				.join(" ");
			this.logs.push(formatted);
			this.getHost().log?.(...safeArgs);
		});

		g.set("print", (...args: unknown[]): void => {
			const safeArgs = args.map((a) => sanitizeLuaValue(a));
			const formatted = safeArgs
				.map((a) => (typeof a === "string" ? a : a === undefined ? "nil" : JSON.stringify(a)))
				.join("\t");
			this.logs.push(formatted);
			this.getHost().log?.(...safeArgs);
		});

		g.set("alertNormal", (_triggerId: string, msg: unknown): void => {
			const text = msg === undefined || msg === null ? "" : String(msg);
			this.alerts.push({ type: "normal", message: text });
			this.getHost().alertNormal?.(text);
		});

		g.set("alertError", (_triggerId: string, msg: unknown): void => {
			const text = msg === undefined || msg === null ? "" : String(msg);
			this.alerts.push({ type: "error", message: text });
			this.getHost().alertError?.(text);
		});

		g.set("alertInput", (_triggerId: string, msg: unknown): string | Promise<string> => {
			const text = msg === undefined || msg === null ? "" : String(msg);
			this.alerts.push({ type: "input", message: text });
			const host = this.getHost();
			if (host.alertInput) {
				return host.alertInput(text);
			}
			return "";
		});

		g.set("stopChat", (_triggerId: string): void => {
			this.stopped = true;
			this.getHost().stopChat?.();
		});
	}
}

export interface InMemoryTriggerHostOptions {
	name?: string;
	description?: string;
	personaName?: string;
	personaDescription?: string;
	chat?: TriggerChatMessage[];
	chatVars?: Record<string, string>;
	state?: Record<string, unknown>;
	globalVars?: Record<string, string>;
	lorebooks?: TriggerLorebookEntry[];
	onAlertInput?: (message: string) => string | Promise<string>;
}

/**
 * Self-contained in-memory `TriggerRuntimeHost` useful for tests and standalone trigger execution.
 */
export class InMemoryTriggerHost implements TriggerRuntimeHost {
	name: string;
	description: string;
	personaName: string;
	personaDescription: string;
	chat: TriggerChatMessage[];
	chatVars: Record<string, string>;
	state: Record<string, unknown>;
	globalVars: Record<string, string>;
	lorebooks: TriggerLorebookEntry[];
	readonly logs: unknown[][] = [];
	readonly alerts: LuaAlertRecord[] = [];
	readonly commands: string[] = [];
	stopped = false;
	private readonly onAlertInput?: (message: string) => string | Promise<string>;

	constructor(options: InMemoryTriggerHostOptions = {}) {
		this.name = options.name ?? "Character";
		this.description = options.description ?? "";
		this.personaName = options.personaName ?? "User";
		this.personaDescription = options.personaDescription ?? "";
		this.chat = options.chat ? options.chat.map((m) => ({ ...m })) : [];
		this.chatVars = { ...(options.chatVars ?? {}) };
		this.state = { ...(options.state ?? {}) };
		this.globalVars = { ...(options.globalVars ?? {}) };
		this.lorebooks = options.lorebooks ? options.lorebooks.map((e) => ({ ...e })) : [];
		this.onAlertInput = options.onAlertInput;
	}

	private resolveIndex(index: number): number {
		if (index < 0) {
			return this.chat.length + index;
		}
		return index;
	}

	getChatVar(key: string): string {
		if (isForbiddenProtoKey(key) || !Object.hasOwn(this.chatVars, key)) return "";
		return this.chatVars[key] ?? "";
	}

	setChatVar(key: string, value: string): void {
		if (isForbiddenProtoKey(key)) return;
		this.chatVars[key] = value;
	}

	getState(key: string): unknown {
		if (isForbiddenProtoKey(key)) return undefined;
		if (Object.hasOwn(this.state, key)) {
			return structuredClone(this.state[key]);
		}
		const raw = Object.hasOwn(this.chatVars, key) ? this.chatVars[key] : undefined;
		if (!raw) return undefined;
		try {
			return JSON.parse(raw) as unknown;
		} catch {
			return raw;
		}
	}

	setState(key: string, value: unknown): void {
		if (isForbiddenProtoKey(key)) return;
		this.state[key] = structuredClone(value);
		this.chatVars[key] = JSON.stringify(value ?? null);
	}

	getGlobalVar(key: string): string {
		if (isForbiddenProtoKey(key) || !Object.hasOwn(this.globalVars, key)) return "";
		return this.globalVars[key] ?? "";
	}

	setGlobalVar(key: string, value: string): void {
		if (isForbiddenProtoKey(key)) return;
		this.globalVars[key] = value;
	}

	getChat(index: number): TriggerChatMessage | null {
		const resolved = this.resolveIndex(index);
		if (resolved < 0 || resolved >= this.chat.length) return null;
		return { ...this.chat[resolved] };
	}

	setChat(index: number, data: string): void {
		const resolved = this.resolveIndex(index);
		if (resolved >= 0 && resolved < this.chat.length) {
			this.chat[resolved] = { ...this.chat[resolved], data };
		}
	}

	setChatRole(index: number, role: string): void {
		const resolved = this.resolveIndex(index);
		if (resolved >= 0 && resolved < this.chat.length) {
			const normalized: TriggerChatMessage["role"] =
				role === "char" || role === "assistant" ? "char" : role === "system" ? "system" : "user";
			this.chat[resolved] = { ...this.chat[resolved], role: normalized };
		}
	}

	addChat(role: string, data: string): void {
		const normalized: TriggerChatMessage["role"] =
			role === "char" || role === "assistant" ? "char" : role === "system" ? "system" : "user";
		this.chat.push({ role: normalized, data, time: Date.now() });
	}

	insertChat(index: number, role: string, data: string): void {
		const normalized: TriggerChatMessage["role"] =
			role === "char" || role === "assistant" ? "char" : role === "system" ? "system" : "user";
		const resolved = index < 0 ? Math.max(0, this.chat.length + index) : Math.min(this.chat.length, index);
		this.chat.splice(resolved, 0, { role: normalized, data, time: Date.now() });
	}

	removeChat(index: number): void {
		const resolved = this.resolveIndex(index);
		if (resolved >= 0 && resolved < this.chat.length) {
			this.chat.splice(resolved, 1);
		}
	}

	cutChat(start: number, end: number): void {
		const s = Math.max(0, start < 0 ? this.chat.length + start : start);
		const e = Math.min(this.chat.length, end < 0 ? this.chat.length + end : end);
		this.chat = this.chat.slice(s, e);
	}

	getChatLength(): number {
		return this.chat.length;
	}

	getFullChat(): TriggerChatMessage[] {
		return this.chat.map((m) => ({ ...m }));
	}

	setFullChat(chat: TriggerChatMessage[]): void {
		this.chat = chat.map((m) => ({ ...m }));
	}

	getName(): string {
		return this.name;
	}

	setName(name: string): void {
		this.name = name;
	}

	getDescription(): string {
		return this.description;
	}

	getPersonaName(): string {
		return this.personaName;
	}

	getPersonaDescription(): string {
		return this.personaDescription;
	}

	getLoreBooks(search?: string): TriggerLorebookEntry[] {
		if (!search) return this.lorebooks.map((e) => ({ ...e }));
		const q = search.toLowerCase();
		return this.lorebooks
			.filter(
				(e) =>
					e.comment.toLowerCase().includes(q) || e.key.toLowerCase().includes(q) || e.content.toLowerCase().includes(q),
			)
			.map((e) => ({ ...e }));
	}

	loadLoreBooks(_reserve?: number): Array<{ data: string; role: string }> {
		const historyText = this.chat.map((m) => m.data.toLowerCase()).join("\n");
		return this.lorebooks
			.filter((e) => {
				if (e.enabled === false) return false;
				if (e.alwaysActive) return true;
				const keys = e.key
					.split(",")
					.map((k) => k.trim().toLowerCase())
					.filter(Boolean);
				return keys.some((k) => historyText.includes(k));
			})
			.sort((a, b) => a.insertorder - b.insertorder)
			.map((e) => ({ data: e.content, role: "system" }));
	}

	upsertLocalLoreBook(
		name: string,
		content: string,
		options?: {
			alwaysActive?: boolean;
			insertOrder?: number;
			key?: string;
			secondKey?: string;
			regex?: boolean;
		},
	): void {
		const existing = this.lorebooks.find((e) => e.comment === name);
		if (existing) {
			existing.content = content;
			if (options?.alwaysActive !== undefined) existing.alwaysActive = options.alwaysActive;
			if (options?.insertOrder !== undefined) existing.insertorder = options.insertOrder;
			if (options?.key !== undefined) existing.key = options.key;
			if (options?.secondKey !== undefined) existing.secondkey = options.secondKey;
			if (options?.regex !== undefined) existing.useRegex = options.regex;
			return;
		}
		this.lorebooks.push({
			comment: name,
			content,
			key: options?.key ?? name,
			secondkey: options?.secondKey ?? "",
			insertorder: options?.insertOrder ?? 100,
			alwaysActive: options?.alwaysActive ?? false,
			selective: Boolean(options?.secondKey),
			useRegex: options?.regex ?? false,
			enabled: true,
		});
	}

	getCbsContext(): Partial<CbsContext> {
		return {
			variables: toCbsVariableRecord(this.chatVars),
			globalVariables: toCbsVariableRecord(this.globalVars),
		};
	}

	alertNormal(message: string): void {
		this.alerts.push({ type: "normal", message });
	}

	alertError(message: string): void {
		this.alerts.push({ type: "error", message });
	}

	alertInput(message: string): string | Promise<string> {
		this.alerts.push({ type: "input", message });
		return this.onAlertInput ? this.onAlertInput(message) : "";
	}

	stopChat(): void {
		this.stopped = true;
	}

	log(...args: unknown[]): void {
		this.logs.push(args);
	}

	runCommand(command: string): void {
		this.commands.push(command);
	}
}
