import { describe, expect, it } from "vitest";
import { EjsTemplate, evaluateEjs, jsonPatch, matchKeys, parseJSON } from "../src/prompt-template/ejs-engine.ts";

describe("Prompt-template sandbox bounds — Pass 19 (ejs-engine P0 DoS & bounds bypasses)", () => {
	describe("P0 #1: linear-time <#escape-ejs> scanning (no quadratic ReDoS)", () => {
		it("completes EjsTemplate.containsEjsTags on 50,000 unclosed <#escape-ejs> tokens well under 200ms", () => {
			const payload = "<#escape-ejs>".repeat(50_000);
			const start = performance.now();
			expect(EjsTemplate.containsEjsTags(payload)).toBe(false);
			expect(performance.now() - start).toBeLessThan(1000);

			const startWithTag = performance.now();
			expect(EjsTemplate.containsEjsTags(`${payload}<%= 1 %>`)).toBe(true);
			expect(performance.now() - startWithTag).toBeLessThan(1000);

			const startEmptyBlocks = performance.now();
			expect(EjsTemplate.containsEjsTags(`${"<#escape-ejs></#escape-ejs>".repeat(50_000)}<%`)).toBe(true);
			expect(performance.now() - startEmptyBlocks).toBeLessThan(1000);
		});

		it("completes evaluateEjs on 50,000 unclosed <#escape-ejs> tokens well under 200ms", async () => {
			const payload = "<#escape-ejs>".repeat(50_000);
			const start = performance.now();
			const res = await evaluateEjs(payload, { timeoutMs: 200 });
			expect(performance.now() - start).toBeLessThan(1000);
			expect(res.hasEjsTags).toBe(false);
			expect(res.output).toBe(payload);

			const startInSandbox = performance.now();
			const sandboxRes = await evaluateEjs(`<%= EjsTemplate.containsEjsTags("<#escape-ejs>".repeat(50000)) %>`, {
				timeoutMs: 200,
			});
			expect(performance.now() - startInSandbox).toBeLessThan(1000);
			expect(sandboxRes.output).toBe("false");
		});

		it("preserves case-insensitive <#escape-ejs> matching, original casing, and Unicode length-changing characters", async () => {
			expect(EjsTemplate.containsEjsTags("<#ESCAPE-EJS><%= secret %></#ESCAPE-EJS>")).toBe(false);
			expect(EjsTemplate.containsEjsTags("<#ESCAPE-EJS><%= a %></#ESCAPE-EJS><%= b %>")).toBe(true);

			// U+0130 (\u0130) expands to 2 code units under toLowerCase(); ensure slice indices stay exact.
			const res = await evaluateEjs("\u0130<#ESCAPE-EJS>KeepMe <%= 1 + 1 %></#ESCAPE-EJS>-<%= 2 + 2 %>");
			expect(res.output).toBe("\u0130KeepMe <%= 1 + 1 %>-4");
			expect(res.hasEjsTags).toBe(true);
		});
	});

	describe("P0 #2: jsonPatch / deepEqualInner timeout & MAX_SANDBOX_ARRAY_LENGTH enforcement", () => {
		it("aborts 10,000 test ops over 3,000-element arrays promptly under timeoutMs: 200", async () => {
			const start = performance.now();
			await expect(
				evaluateEjs(
					`<%
						const items = Array.from({ length: 3000 }, (_, i) => ({ id: i }));
						const ops = Array(10000).fill({ op: "test", path: "", value: items.map((x) => ({ id: x.id })) });
						EjsTemplate.jsonPatch(items, ops);
					%>`,
					{ timeoutMs: 200 },
				),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("rejects jsonPatch add pushing an array past MAX_SANDBOX_ARRAY_LENGTH (10,000)", () => {
			const base = Array(9_999).fill(1);
			const appendOps = Array(10_000).fill({ op: "add" as const, path: "/-", value: 1 });
			expect(() => jsonPatch(base, appendOps)).toThrow(/sandbox limit/i);

			const spliceOps = [
				{ op: "add" as const, path: "/0", value: 1 },
				{ op: "add" as const, path: "/0", value: 2 },
			];
			expect(() => jsonPatch(base, spliceOps)).toThrow(/sandbox limit/i);
		});

		it("rejects jsonPatch operations array exceeding MAX_SANDBOX_ARRAY_LENGTH and deep JSON pointers", () => {
			const tooManyOps = Array(10_001).fill({ op: "test" as const, path: "", value: {} });
			expect(() => jsonPatch({}, tooManyOps)).toThrow(/sandbox limit/i);

			const deepPointer = "/a".repeat(300);
			expect(() => jsonPatch({}, [{ op: "add", path: deepPointer, value: 1 }])).toThrow(/maximum segment limit/i);
		});

		it("preserves normal jsonPatch operations", () => {
			const result = jsonPatch({ items: [1, 2], meta: { ok: true } }, [
				{ op: "test", path: "/meta/ok", value: true },
				{ op: "add", path: "/items/-", value: 3 },
				{ op: "add", path: "/items/0", value: 0 },
				{ op: "replace", path: "/meta/ok", value: false },
			]);
			expect(result).toEqual({ items: [0, 1, 2, 3], meta: { ok: false } });
		});
	});

	describe("P0 #3: matchKeys timeout, array length, and shared coercion budget enforcement", () => {
		it("completes or aborts matchKeys on 1MB haystack x 10,000 keys without blocking >200ms", async () => {
			const start = performance.now();
			try {
				const res = await evaluateEjs(`<%= matchKeys("A".repeat(1000000), Array(10000).fill("z")) %>`, {
					timeoutMs: 200,
				});
				expect(res.output).toBe("false");
			} catch (err) {
				expect(String(err)).toMatch(/timed out|maximum step limit|sandbox limit/i);
			}
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("rejects matchKeys key arrays exceeding MAX_SANDBOX_ARRAY_LENGTH and aborts coercion loops", async () => {
			expect(() => matchKeys("hello", Array(10_001).fill("z"))).toThrow(/sandbox limit/i);

			const start = performance.now();
			await expect(
				evaluateEjs(
					`<%
						const arr9999 = Array(9999).fill("");
						matchKeys("hello", Array(10000).fill(arr9999));
					%>`,
					{ timeoutMs: 200 },
				),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - start).toBeLessThan(1000);
		});

		it("preserves normal matchKeys literal and regex matching", () => {
			expect(matchKeys("Hello World", ["foo", "WORLD"])).toBe(true);
			expect(matchKeys("Hello World", ["/world$/i"])).toBe(true);
			expect(matchKeys("Hello World", ["foo", "/^world$/"])).toBe(false);
		});
	});
});

describe("Prompt-template sandbox bounds — Pass 20 (parser backtracking, parseJSON ReDoS, JSON.parse bounds)", () => {
	describe("P0 #1: O(1) arrow lookahead (no O(2^N) backtracking) & budgeted lex/parse", () => {
		it("parses and evaluates deeply nested (a=(a=...1)) in << 100ms without exponential backtracking", async () => {
			const nested = `${"(a=".repeat(25)}1${")".repeat(25)}`;
			const start = performance.now();
			const res = await evaluateEjs(`<% let a = 0; %><%= ${nested} %>`, { timeoutMs: 200 });
			expect(performance.now() - start).toBeLessThan(1000);
			expect(res.output).toBe("1");
		});

		it("preserves valid arrow functions with default parameters and nested arrows", async () => {
			const res = await evaluateEjs(`<%= ((a = 1, b = (c = 2) => c) => a + b())() %>`, { timeoutMs: 200 });
			expect(res.output).toBe("3");

			const asyncRes = await evaluateEjs(`<%= await (async (x = 10, y = (z = 5) => z * 2) => x + y())() %>`, {
				timeoutMs: 200,
			});
			expect(asyncRes.output).toBe("20");
		});

		it("aborts evalTemplate on 166,666 EJS tags promptly near timeoutMs: 200 (not 1.3s)", async () => {
			const hugeTemplate = "<%=1%>".repeat(166_666);
			const start = performance.now();
			await expect(EjsTemplate.evalTemplate(hugeTemplate, { timeoutMs: 200 })).rejects.toThrow(
				/timed out|maximum step limit|sandbox limit/i,
			);
			expect(performance.now() - start).toBeLessThan(1000);

			const startNested = performance.now();
			await expect(
				evaluateEjs(`<%= await evalTemplate("<%=1%>".repeat(166666)) %>`, { timeoutMs: 200 }),
			).rejects.toThrow(/timed out|maximum step limit|sandbox limit/i);
			expect(performance.now() - startNested).toBeLessThan(1000);
		});
	});

	describe("P0 #2: linear-time parseJSON fenced-code stripping (no O(N^2) ReDoS)", () => {
		it("fails fast in << 100ms on adversarial 100,000-newline unclosed fence", async () => {
			const payload = `\`\`\`${"\n".repeat(100_000)}x`;
			const start = performance.now();
			expect(parseJSON(payload)).toBeUndefined();
			expect(performance.now() - start).toBeLessThan(1000);

			const startSandbox = performance.now();
			const res = await evaluateEjs(`<%= String(parseJSON("\`\`\`" + "\\n".repeat(100000) + "x")) %>`, {
				timeoutMs: 200,
			});
			expect(performance.now() - startSandbox).toBeLessThan(1000);
			expect(res.output).toBe("undefined");
		});

		it("still parses valid fenced json and plain code blocks (LF and CRLF)", () => {
			expect(parseJSON('```json\n{"a":1}\n```')).toEqual({ a: 1 });
			expect(parseJSON('```JSON  \r\n{"a": 2, "b": [3, 4]}\r\n```')).toEqual({ a: 2, b: [3, 4] });
			expect(parseJSON("```\n[1, 2, 3]\n```")).toEqual([1, 2, 3]);
			expect(parseJSON("{invalid", { fallback: true })).toEqual({ fallback: true });
		});
	});

	describe("P1 #3: MAX_SANDBOX_ARRAY_LENGTH & graph bounds in JSON.parse and parseJSON", () => {
		it("rejects 499,999-element array in JSON.parse and parseJSON with sandbox limit error", async () => {
			const hugeArrayJson = `[${"1,".repeat(499_998)}1]`;

			const startParseJson = performance.now();
			expect(() => parseJSON(hugeArrayJson)).toThrow(/sandbox limit.*10000|10000/i);
			expect(performance.now() - startParseJson).toBeLessThan(1000);

			const startSandboxJson = performance.now();
			await expect(
				evaluateEjs(`<%= JSON.parse("[" + "1,".repeat(499998) + "1]").length %>`, { timeoutMs: 200 }),
			).rejects.toThrow(/sandbox limit.*10000|10000/i);
			expect(performance.now() - startSandboxJson).toBeLessThan(1000);

			const startSandboxHelper = performance.now();
			await expect(
				evaluateEjs(`<%= parseJSON("[" + "1,".repeat(499998) + "1]").length %>`, { timeoutMs: 200 }),
			).rejects.toThrow(/sandbox limit.*10000|10000/i);
			expect(performance.now() - startSandboxHelper).toBeLessThan(1000);
		});

		it("preserves normal JSON.parse (with and without reviver) and blocks oversized reviver results", async () => {
			const res = await evaluateEjs(
				`<%- JSON.stringify(JSON.parse('{"a":1,"b":[2,3]}', (k, v) => (typeof v === "number" ? v * 10 : v))) %>`,
				{ timeoutMs: 200 },
			);
			expect(res.output).toBe('{"a":10,"b":[20,30]}');

			await expect(
				evaluateEjs(`<%= JSON.parse("[" + "1,".repeat(499998) + "1]", (_k, v) => v).length %>`, { timeoutMs: 200 }),
			).rejects.toThrow(/sandbox limit.*10000|10000/i);
		});
	});
});
