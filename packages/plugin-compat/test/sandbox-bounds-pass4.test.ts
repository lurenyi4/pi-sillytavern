import { createScopedVariables } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { evaluateEjs, evaluateTemplateExpression } from "../src/prompt-template/ejs-engine.ts";
import { lodashLite } from "../src/prompt-template/lodash-lite.ts";

const BUILD_DAG_SCRIPTLET = `
	let dag = ["x".repeat(1024)];
	for (let i = 0; i < 12; i++) dag = [dag, dag];
`;

describe("Sandbox Memory Bounds — Pass 4 EJS Proxy, Host Helpers, and lodash-lite Hardening", () => {
	describe("wrapScopedValue Proxy preserves native prototype bounds and mutation tracking", () => {
		it("blocks Array.prototype.join string OOM through mutable-scope Proxy", async () => {
			const variables = createScopedVariables({
				chat: { arr: ["a", "b", "c"], nested: { items: ["x", "y", "z"] } },
			});
			await expect(evaluateEjs(`<%- variables.arr.join("c".repeat(700000)) %>`, { variables })).rejects.toThrow(
				/sandbox limit/i,
			);

			await expect(
				evaluateEjs(`<%- variables.nested.items.join("c".repeat(700000)) %>`, { variables }),
			).rejects.toThrow(/sandbox limit/i);
		});

		it("blocks Array.prototype.concat and push array OOM through mutable-scope Proxy", async () => {
			const variables = createScopedVariables({
				chat: { arr: new Array(6000).fill(1) },
			});
			await expect(evaluateEjs(`<% variables.arr.concat(variables.arr); %>`, { variables })).rejects.toThrow(
				/sandbox limit/i,
			);

			await expect(evaluateEjs(`<% variables.arr.push(...variables.arr); %>`, { variables })).rejects.toThrow(
				/sandbox limit/i,
			);
		});

		it("preserves accurate mutatedScopes tracking on Proxy array mutations", async () => {
			const variables = createScopedVariables({
				chat: { arr: ["a", "b"] },
			});
			const res = await evaluateEjs(`<% variables.arr.push("c"); %><%- variables.arr.join(",") %>`, { variables });
			expect(res.output).toBe("a,b,c");
			expect(res.mutatedScopes).toContain("chat");
			expect(res.usedDynamicFeatures).toBe(true);
			expect(variables.chat.arr).toEqual(["a", "b", "c"]);
		});

		it("guards builtin RegExp and URLSearchParams methods on mutable-scope Proxy", async () => {
			const variables = createScopedVariables({
				chat: {
					re: /abc/,
					params: new URLSearchParams("a=1"),
				},
			});
			await expect(evaluateEjs(`<% ${BUILD_DAG_SCRIPTLET} variables.re.test(dag); %>`, { variables })).rejects.toThrow(
				/sandbox limit/i,
			);

			await expect(
				evaluateEjs(`<% variables.params.append("k", "x".repeat(1000000)); %>`, { variables }),
			).rejects.toThrow(/sandbox limit/i);

			const ok = await evaluateEjs(`<% variables.params.append("b", "2"); %><%- variables.params.toString() %>`, {
				variables,
			});
			expect(ok.output).toBe("a=1&b=2");
			expect(ok.mutatedScopes).toContain("chat");
		});
	});

	describe("EJS host helpers use bounded safeToString / safeToNumber and cap escapeHtml", () => {
		it("blocks escapeHtml expansion beyond MAX_SANDBOX_STRING_LENGTH", async () => {
			await expect(evaluateEjs(`<%= "&".repeat(500000) %>`)).rejects.toThrow(/sandbox limit/i);
			await expect(evaluateEjs(`<%= '"'.repeat(200000) %>`)).rejects.toThrow(/sandbox limit/i);
		});

		it("preserves normal HTML escaping in <%= ... %>", async () => {
			const res = await evaluateEjs(`<%= "<script>&\\"'</script>" %>`);
			expect(res.output).toBe("&lt;script&gt;&amp;&quot;&#39;&lt;/script&gt;");
		});

		it("blocks DAG array coercions across __escape, __raw, define, matchKeys, incvar, decvar, getwi, injectPrompt, evalTemplate", async () => {
			const payloads = [
				`<% ${BUILD_DAG_SCRIPTLET} %><%= dag %>`,
				`<% ${BUILD_DAG_SCRIPTLET} %><%- dag %>`,
				`<% ${BUILD_DAG_SCRIPTLET} define(dag, 1); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} matchKeys(dag, "x"); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} matchKeys("x", [dag]); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} incvar("hp", dag); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} decvar("hp", dag); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} getwi(dag, "entry"); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} getwi("*", dag); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} injectPrompt(dag); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} await evalTemplate(dag); %>`,
				`<% ${BUILD_DAG_SCRIPTLET} EjsTemplate.containsEjsTags(dag); %>`,
			];
			for (const tpl of payloads) {
				await expect(evaluateEjs(tpl)).rejects.toThrow(/sandbox limit/i);
			}
		});
	});

	describe("lodash-lite (_) enforces array size, cycle/DAG node budget, and safe coercions", () => {
		it("blocks sparse array allocation beyond MAX_SANDBOX_ARRAY_LENGTH in _.set", async () => {
			await expect(evaluateTemplateExpression(`_.set({}, "a.50000", 1)`)).rejects.toThrow(/sandbox limit/i);
			await expect(evaluateTemplateExpression(`_.set([], "50000", 1)`)).rejects.toThrow(/sandbox limit/i);
			await expect(evaluateTemplateExpression(`_.set([], "length", 50000)`)).rejects.toThrow(/sandbox limit/i);
			expect(lodashLite.set({} as Record<string, unknown>, "a.2", "ok")).toEqual({ a: [undefined, undefined, "ok"] });
		});

		it("blocks cyclic objects in _.cloneDeep and _.merge without stack overflow", async () => {
			await expect(evaluateEjs(`<% const o = {}; o.self = o; _.cloneDeep(o); %>`)).rejects.toThrow(
				/Circular reference/i,
			);

			await expect(evaluateEjs(`<% const o = {}; o.self = o; _.merge({}, o); %>`)).rejects.toThrow(
				/Circular reference/i,
			);
		});

		it("blocks exponential DAG object graphs in _.cloneDeep and _.merge", async () => {
			await expect(
				evaluateEjs(`<% let d = [1, 2]; for (let i = 0; i < 18; i++) d = [d, d]; _.cloneDeep(d); %>`),
			).rejects.toThrow(/sandbox object graph limit/i);

			await expect(
				evaluateEjs(`<% let d = { x: 1 }; for (let i = 0; i < 18; i++) d = { a: d, b: d }; _.merge({}, d); %>`),
			).rejects.toThrow(/sandbox object graph limit/i);
		});

		it("blocks DAG array coercions in _.clamp and _.parsePath (_.get / _.set)", async () => {
			await expect(evaluateEjs(`<% ${BUILD_DAG_SCRIPTLET} _.clamp(dag, 0, 10); %>`)).rejects.toThrow(/sandbox limit/i);

			await expect(evaluateEjs(`<% ${BUILD_DAG_SCRIPTLET} _.get({}, dag); %>`)).rejects.toThrow(/sandbox limit/i);

			await expect(evaluateEjs(`<% ${BUILD_DAG_SCRIPTLET} _.get({}, [dag]); %>`)).rejects.toThrow(/sandbox limit/i);
		});

		it("preserves normal _.cloneDeep, _.merge, and _.clamp behavior", () => {
			const shared = { hp: 10 };
			const cloned = lodashLite.cloneDeep({ a: shared, b: shared });
			expect(cloned).toEqual({ a: { hp: 10 }, b: { hp: 10 } });
			expect(cloned.a).not.toBe(cloned.b);

			const merged = lodashLite.merge({ a: { x: 1 } } as Record<string, unknown>, { a: { y: 2 } });
			expect(merged).toEqual({ a: { x: 1, y: 2 } });
			expect(lodashLite.clamp(15, 0, 10)).toBe(10);
		});
	});
});
