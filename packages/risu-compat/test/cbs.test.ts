import { evaluateCbs } from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("CBS (Curly Braced Syntax) Macro Engine", () => {
	it("evaluates identity, card macros, comments, and formatting utilities", () => {
		const res = evaluateCbs(
			"{{// hidden comment}}Hello {{user}}, I am {{char}} ({{persona}}).{{br}}Scenario: {{scenario}}   {{trim}}   !",
			{
				char: "Lyra",
				user: "Traveler",
				persona: "Bard",
				scenario: "Starlit Inn",
			},
		);

		expect(res.text).toBe("Hello Traveler, I am Lyra (Bard).\nScenario: Starlit Inn!");
		expect(res.isCacheSafe).toBe(true);
		expect(res.usedVolatileMacros).toEqual([]);
	});

	it("evaluates nested conditionals (#if, #if_pure, else) and logic operators with short-circuiting", () => {
		const template = [
			"{{setvar::hp::15}}",
			"{{setvar::state::alive}}",
			"{{#if {{and::{{greater::{{getvar::hp}}::10}}::{{not_equal::{{getvar::state}}::dead}}}}}}",
			"  Healthy {{char}}!",
			"{{:else}}",
			"  {{setvar::hp::0}}Fallen",
			"{{/if}}",
			"|{{#if_pure {{equal::1::1}}}}  spaced  {{/if}}",
		].join("");

		const res = evaluateCbs(template, { char: "Aria" });
		expect(res.text).toBe("Healthy Aria!|  spaced  ");
		// False branch's {{setvar::hp::0}} must NOT have executed
		expect(res.variables.hp).toBe("15");
		expect(res.usedVolatileMacros).toContain("setvar");
		expect(res.usedVolatileMacros).toContain("getvar");
	});

	it("handles variables (setvar, getvar, addvar, getglobalvar, settempvar, tempvar)", () => {
		const res = evaluateCbs(
			"{{setvar::gold::100}}{{addvar::gold::25}}{{settempvar::tmp::ok}}Gold={{getvar::gold}}, Global={{getglobalvar::world}}, Temp={{tempvar::tmp}}",
			{
				globalVariables: { world: "Aethel" },
			},
		);
		expect(res.text).toBe("Gold=125, Global=Aethel, Temp=ok");
		expect(res.variables.gold).toBe("125");
		expect(res.tempVariables.tmp).toBe("ok");
	});

	it("evaluates deterministic {{pick}} stably without marking volatile", () => {
		const a = evaluateCbs("{{pick::red::green::blue}}", { seed: "session-42" });
		const b = evaluateCbs("{{pick::red::green::blue}}", { seed: "session-42" });
		expect(a.text).toBe(b.text);
		expect(["red", "green", "blue"]).toContain(a.text);
		expect(a.isCacheSafe).toBe(true);
		expect(a.usedVolatileMacros).toEqual([]);
	});

	it("flags volatile macros and stabilizes output in deterministicMode", () => {
		const template = "Date={{isodate}} Time={{time}} Rand={{random::a::b::c}} Roll={{roll::2d6+1}}";
		const run1 = evaluateCbs(template, {
			deterministicMode: true,
			seed: "cache-tier-0",
		});
		const run2 = evaluateCbs(template, {
			deterministicMode: true,
			seed: "cache-tier-0",
		});

		expect(run1.text).toBe(run2.text);
		expect(run1.isCacheSafe).toBe(false);
		expect(run1.usedVolatileMacros).toEqual(["isodate", "time", "random", "roll"]);
		expect(run1.text).not.toContain("1970-01-01");
		expect(run1.text).toContain("Date={{isodate}} Time={{time}}");
	});

	it("evaluates #each loops with {{slot}} and itemVar, plus #when conditionals", () => {
		const tpl = [
			"{{#each {{array::apple::banana::cherry}} fruit}}[{{slot}}/{{tempvar::fruit}}]{{/each}}",
			"|",
			"{{#when::{{getvar::mood}}::is::happy}}Smiling{{:else}}Stoic{{/when}}",
			"|",
			"{{#when::5::>::3}}FiveGtThree{{/when}}",
		].join("");
		const res = evaluateCbs(tpl, { variables: { mood: "happy" } });
		expect(res.text).toBe("[apple/apple][banana/banana][cherry/cherry]|Smiling|FiveGtThree");
	});

	it("evaluates safe math expressions via {{calc::...}} and {{? ...}} without eval()", () => {
		const res = evaluateCbs(
			"A={{calc::2 + 3 * 4}}, B={{? (10 - 4) ^ 2 / 4}}, C={{? hp + bonus * 2}}, D={{calc::10 % 3}}, E={{? 5 > 3 && 2 <= 2}}",
			{ variables: { hp: 20, bonus: 5 } },
		);
		expect(res.text).toBe("A=14, B=9, C=30, D=1, E=1");
		expect(res.usedVolatileMacros).toContain("getvar");
	});

	it("evaluates array, dict, and string macros", () => {
		const res = evaluateCbs(
			[
				"arr={{array_element::{{array_push::{{makearray::a::b}}::c}}::2}}",
				"len={{array_length::{{array::x::y::z}}}}",
				"dict={{dict_element::{{makedict::hp=100::mp=50}}::mp}}",
				"sw={{startswith::hello world::hello}}",
				"ew={{endswith::hello world::world}}",
				"ct={{contains::hello world::lo wo}}",
				"rp={{replace::foo-bar-foo::foo::baz}}",
				"sj={{join::{{split::a,b,c::,}}::|}}",
				"lu={{lower::AbC}}/{{upper::aBc}}/{{length::hello}}",
			].join("; "),
		);
		expect(res.text).toBe("arr=c; len=3; dict=50; sw=1; ew=1; ct=1; rp=baz-bar-baz; sj=a|b|c; lu=abc/ABC/5");
		expect(res.isCacheSafe).toBe(true);
	});

	it("evaluates context/index macros, media macros, and deterministic interactive button macros", () => {
		const res = evaluateCbs(
			'idx={{chat_index}}/{{first_msg_index}} pos={{position::hud}} raw={{raw::hero}} asset={{asset::missing}} img={{img::hero}} btn={{button::Attack "Now"::atk_1}}',
			{
				chatIndex: 7,
				firstMsgIndex: 1,
				positions: { hud: "TOP" },
				resolveAsset: (name) => (name === "hero" ? "/assets/hero.png" : undefined),
			},
		);
		expect(res.text).toContain("idx=7/1 pos=TOP");
		expect(res.text).toContain("raw=/assets/hero.png");
		expect(res.text).toContain("asset=[asset:missing]");
		expect(res.text).toContain('<img src="/assets/hero.png" alt="hero" class="risu-asset-img" />');
		expect(res.text).toContain(
			'<button type="button" class="risu-trigger-btn" data-risu-trigger="atk_1">Attack &quot;Now&quot;</button>',
		);
		expect(res.usedVolatileMacros).toEqual(["chat_index", "first_msg_index"]);

		// Media & button macros alone must remain Tier 0 cache-safe
		const staticMedia = evaluateCbs("{{img::hero}}{{button::Go::go_1}}", {
			deterministicMode: true,
			resolveAsset: () => "/assets/hero.png",
		});
		expect(staticMedia.isCacheSafe).toBe(true);
		expect(staticMedia.usedVolatileMacros).toEqual([]);
	});

	it("evaluates #when compound boolean operators (and/or/not/chained), 4-part var checks, and keep whitespace preservation", () => {
		const ctx = {
			variables: { hp: "25", mp: "10", state: "alive", mode: "combat", and: "yes" },
			tempVariables: { flag: "ready", score: "8" },
		};

		// 1. Compound `and` / `or` / chained conditions + precedence (`and` binds tighter than `or`)
		const compound = evaluateCbs(
			[
				"{{#when::a::is::a::and::b::is::b}}AND_OK{{:else}}AND_FAIL{{/when}}",
				"{{#when::a::is::a::and::b::is::c}}BAD{{:else}}AND_FALSE_OK{{/when}}",
				"{{#when::1::is::2::or::3::is::3}}OR_OK{{:else}}OR_FAIL{{/when}}",
				"{{#when::1::is::1::and::2::is::2::and::3::is::4}}CHAIN_BAD{{:else}}CHAIN_OK{{/when}}",
				"{{#when::1::is::2::and::3::is::4::or::5::is::5}}PREC_OK{{:else}}PREC_FAIL{{/when}}",
				"{{#when::a::is::a::and::not::b::is::c}}NOT_OK{{:else}}NOT_FAIL{{/when}}",
			].join("|"),
			ctx,
		);
		expect(compound.text).toBe("AND_OK|AND_FALSE_OK|OR_OK|CHAIN_OK|PREC_OK|NOT_OK");

		// 2. 4-part var / tempvar comparisons & compound combinations
		const varChecks = evaluateCbs(
			[
				"{{#when::var::hp::is::25}}V_IS{{/when}}",
				"{{#when::var::hp::>::20::and::var::state::isnot::dead}}V_COMPOUND{{/when}}",
				"{{#when::var::hp::<=::10::or::var::mp::>=::10}}V_OR{{/when}}",
				"{{#when::var::and::is::yes}}V_NAMED_AND{{/when}}",
				"{{#when::tvar::flag::is::ready::and::tempvar::score::>::5}}TVAR_OK{{/when}}",
				"{{#when::var::hp::is::999}}NO{{:else}}V_ELSE{{/when}}",
			].join("|"),
			ctx,
		);
		expect(varChecks.text).toBe("V_IS|V_COMPOUND|V_OR|V_NAMED_AND|TVAR_OK|V_ELSE");
		expect(varChecks.usedVolatileMacros).toContain("getvar");

		// 3. `keep` modifier preserves leading/trailing whitespace & newlines vs default trim
		const whitespace = evaluateCbs(
			[
				"[{{#when::1::is::1}}  trimmed  {{/when}}]",
				"[{{#when::keep::1::is::1}}  kept  {{/when}}]",
				"[{{#when::keep::var::hp::>::100}}no{{:else}}\n  kept-else  \n{{/when}}]",
				"[{{#when::not::keep::1::is::2}}  kept-not  {{/when}}]",
			].join("|"),
			ctx,
		);
		expect(whitespace.text).toBe("[trimmed]|[  kept  ]|[\n  kept-else  \n]|[  kept-not  ]");

		// 4. Clause-aware parser handles comparison values matching keywords (`not`, `and`, `or`, `var`) before boolean combiners
		const keywordValues = evaluateCbs(
			[
				"{{#when::{{getvar::a}}::is::not::and::{{getvar::b}}::is::yes}}WRONG{{:else}}FALSE_OK{{/when}}",
				"{{#when::var::a::is::not::and::var::b::is::yes}}WRONG{{:else}}VAR_FALSE_OK{{/when}}",
				"{{#when::a::vis::not::and::b::vis::yes}}WRONG{{:else}}VIS_FALSE_OK{{/when}}",
				"{{#when::{{getvar::a}}::is::not::and::{{getvar::b}}::is::no}}TRUE_OK{{:else}}WRONG{{/when}}",
				"{{#when::not::is::not::and::no::is::yes}}WRONG{{:else}}LIT_FALSE_OK{{/when}}",
			].join("|"),
			{ variables: { a: "not", b: "no" } },
		);
		expect(keywordValues.text).toBe("FALSE_OK|VAR_FALSE_OK|VIS_FALSE_OK|TRUE_OK|LIT_FALSE_OK");

		// 5. `keep` as LHS of a binary comparison (including after `not`) is NOT stripped as a whitespace modifier
		const keepAsLhs = evaluateCbs(
			[
				"{{#when::keep::is::other}}BAD{{:else}}KEEP_NEQ_OK{{/when}}",
				"{{#when::keep::is::keep}}KEEP_EQ_OK{{:else}}BAD{{/when}}",
				"{{#when::not::keep::is::other}}NOT_KEEP_NEQ_OK{{:else}}BAD{{/when}}",
				"{{#when::{{getvar::word}}::is::other}}BAD{{:else}}VAR_KEEP_OK{{/when}}",
				"{{#when::not::{{getvar::word}}::is::other}}NOT_VAR_KEEP_OK{{:else}}BAD{{/when}}",
				"[{{#when::keep::keep::is::keep}}  kept-lhs  {{/when}}]",
			].join("|"),
			{ variables: { word: "keep" } },
		);
		expect(keepAsLhs.text).toBe("KEEP_NEQ_OK|KEEP_EQ_OK|NOT_KEEP_NEQ_OK|VAR_KEEP_OK|NOT_VAR_KEEP_OK|[  kept-lhs  ]");
	});

	it("handles #when edge cases: fail-safe invalid operators, quoted literals with whitespace/keywords, keep edge cases, and nested/CRLF blocks", () => {
		const ctx = {
			variables: { hp: "25", padded: "  hi  ", kw: "and" },
		};

		// 1. Invalid/unknown operators and malformed clauses MUST fail safely to false (never fallback to isTruthy(left))
		const invalidOps = evaluateCbs(
			[
				"{{#when::hello::bogusop::world}}BAD{{:else}}INVALID_OP_OK{{/when}}",
				"{{#when::var::hp::bogusop::999}}BAD{{:else}}INVALID_VAR_OP_OK{{/when}}",
				"{{#when::var::hp::is}}BAD{{:else}}MISSING_RHS_OK{{/when}}",
				"{{#when::1::is::1::garbage}}BAD{{:else}}TRAILING_GARBAGE_OK{{/when}}",
				"{{#when::and::1::is::1}}BAD{{:else}}LEADING_AND_OK{{/when}}",
				"{{#when::1::is::1::and}}BAD{{:else}}TRAILING_AND_OK{{/when}}",
				"{{#when::1::is::2::or::and::3::is::3}}BAD{{:else}}CONSECUTIVE_OP_OK{{/when}}",
			].join("|"),
			ctx,
		);
		expect(invalidOps.text).toBe(
			"INVALID_OP_OK|INVALID_VAR_OP_OK|MISSING_RHS_OK|TRAILING_GARBAGE_OK|LEADING_AND_OK|TRAILING_AND_OK|CONSECUTIVE_OP_OK",
		);

		// 2. Quoted literals preserve internal whitespace and shield keywords from operator interpretation
		const quoted = evaluateCbs(
			[
				'{{#when::"  hi  "::is::"{{getvar::padded}}"}}QUOTED_WS_OK{{:else}}BAD{{/when}}',
				'{{#when::"  "::is::""}}BAD{{:else}}QUOTED_NONEMPTY_OK{{/when}}',
				'{{#when::"and"::is::{{getvar::kw}}}}QUOTED_KW_OK{{:else}}BAD{{/when}}',
				'{{#when::"not"::is::"not"}}QUOTED_NOT_OK{{:else}}BAD{{/when}}',
				"{{#when::'a b'::is::'a b'}}SINGLE_QUOTE_OK{{:else}}BAD{{/when}}",
			].join("|"),
			ctx,
		);
		expect(quoted.text).toBe("QUOTED_WS_OK|QUOTED_NONEMPTY_OK|QUOTED_KW_OK|QUOTED_NOT_OK|SINGLE_QUOTE_OK");

		// 3. `keep` edge cases: standalone `keep`, `not::keep`, `not::not::keep`, and `keep` on secondary clause
		const keepEdges = evaluateCbs(
			[
				"[{{#when::keep}}  lit-keep  {{/when}}]",
				"[{{#when::not::keep}}BAD{{:else}}  not-lit-keep  {{/when}}]",
				"[{{#when::not::not::keep::1::is::1}}  double-not-keep  {{/when}}]",
				"[{{#when::1::is::1::and::keep::2::is::2}}  second-keep  {{/when}}]",
			].join("|"),
			ctx,
		);
		expect(keepEdges.text).toBe("[lit-keep]|[not-lit-keep]|[  double-not-keep  ]|[  second-keep  ]");

		// 4. Nested #when blocks (including CRLF headers and nested #when inside condition)
		const nested = evaluateCbs(
			[
				"{{#when::1::is::1}}{{#when\r\n::2::is::2}}CRLF_NESTED_OK{{/when}}{{/when}}",
				"{{#when::{{#when::1::is::1}}yes{{/when}}::is::yes}}COND_NESTED_OK{{/when}}",
				"{{#when::not::var::hp::>::100::and::not::not::var::hp::is::25}}CHAINED_NOT_OK{{/when}}",
			].join("|"),
			ctx,
		);
		expect(nested.text).toBe("CRLF_NESTED_OK|COND_NESTED_OK|CHAINED_NOT_OK");
	});

	it("guards CBS variable and position lookups against Object.prototype properties", () => {
		const res = evaluateCbs(
			[
				"{{#when::var::toString}}LEAK{{:else}}SAFE_WHEN_VAR{{/when}}",
				"{{#when::tempvar::constructor}}LEAK{{:else}}SAFE_WHEN_TEMP{{/when}}",
				"[{{getvar::toString}}]",
				"[{{getglobalvar::constructor}}]",
				"[{{gettempvar::valueOf}}]",
				"[{{position::toString}}]",
				"{{addvar::toString::1}}{{getvar::toString}}",
			].join("|"),
			{ positions: { main: "ok" } },
		);
		expect(res.text).toBe("SAFE_WHEN_VAR|SAFE_WHEN_TEMP|[]|[]|[]|[]|1");
	});

	it("fails closed on nested {{#each}} iteration bombs and unbounded output growth", () => {
		const ten = "a,b,c,d,e,f,g,h,i,j";
		const nestedBomb = [
			`{{#each ${ten}}}`,
			`{{#each ${ten}}}`,
			`{{#each ${ten}}}`,
			`{{#each ${ten}}}`,
			`{{#each ${ten}}}x{{/each}}`,
			`{{/each}}`,
			`{{/each}}`,
			`{{/each}}`,
			`{{/each}}`,
		].join("");
		expect(() => evaluateCbs(nestedBomb)).toThrow(/maximum iteration limit/i);

		const bigChunk = "x".repeat(50_000);
		const outputBomb = `{{#each 1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21}}${bigChunk}{{/each}}`;
		expect(() => evaluateCbs(outputBomb)).toThrow(/maximum output length/i);

		const replaceBomb = `{{replace::${"a".repeat(2000)}::a::${"b".repeat(1000)}}}`;
		expect(() => evaluateCbs(replaceBomb)).toThrow(/maximum output length/i);
	});

	it("handles {{trim}} sentinel stripping in linear time without ReDoS and preserves exact trimming semantics", () => {
		// Exact semantics: single, leading, trailing, consecutive {{trim}} with whitespace between them, and non-ASCII NBSP preserved
		expect(evaluateCbs("a   {{trim}}   b").text).toBe("ab");
		expect(evaluateCbs("  \t\r\n{{trim}}\t\r\n  x").text).toBe("x");
		expect(evaluateCbs("x  \t\r\n{{trim}}  \t\r\n").text).toBe("x");
		expect(evaluateCbs("a  {{trim}}   \t\n  {{trim}}  b").text).toBe("ab");
		expect(evaluateCbs("a  {{trim}}{{trim}}  b").text).toBe("ab");
		expect(evaluateCbs("  keep-left  {{trim}}  mid  {{trim}}  keep-right  ").text).toBe("  keep-leftmidkeep-right  ");
		expect(evaluateCbs("a\u00A0 {{trim}} \u00A0b").text).toBe("a\u00A0\u00A0b");

		// ReDoS regression: 200k spaces after {{trim}}x must complete well under 200ms
		const spaces = " ".repeat(200_000);
		const start = performance.now();
		const res = evaluateCbs(`{{trim}}x${spaces}y`);
		const elapsed = performance.now() - start;
		expect(res.text).toBe(`x${spaces}y`);
		expect(elapsed).toBeLessThan(200);
	});

	it("handles repeated unclosed block tags (#if, #if_pure, #when, #each) in linear time without O(N^2) DoS", () => {
		// Nested unclosed outer + closed inner must still evaluate the inner block
		expect(evaluateCbs("{{#if a}}{{#if 1}}hello{{/if}}").text).toBe("{{#if a}}hello");
		expect(evaluateCbs("{{#each a,b}}{{#if 1}}ok{{/if}}").text).toBe("{{#each a,b}}ok");

		const cases: Array<{ label: string; input: string; expected: string }> = [
			{
				label: "unclosed #if x 20k",
				input: "{{#if a}}".repeat(20_000),
				expected: "{{#if a}}".repeat(20_000),
			},
			{
				label: "unclosed #if x 20k + single closing tag",
				input: `${"{{#if a}}".repeat(20_000)}ok{{/if}}`,
				expected: `${"{{#if a}}".repeat(19_999)}ok`,
			},
			{
				label: "unclosed #if_pure x 20k",
				input: "{{#if_pure a}}".repeat(20_000),
				expected: "{{#if_pure a}}".repeat(20_000),
			},
			{
				label: "unclosed #when x 20k",
				input: "{{#when::1::is::1}}".repeat(20_000),
				expected: "{{#when::1::is::1}}".repeat(20_000),
			},
			{
				label: "unclosed #each x 20k",
				input: "{{#each a,b}}".repeat(20_000),
				expected: "{{#each a,b}}".repeat(20_000),
			},
		];

		for (const tc of cases) {
			const start = performance.now();
			const res = evaluateCbs(tc.input);
			const elapsed = performance.now() - start;
			expect(res.text, tc.label).toBe(tc.expected);
			expect(elapsed, `${tc.label} took ${elapsed.toFixed(1)}ms`).toBeLessThan(200);
		}
	});

	it("fails closed on {{#each}} zero-output CPU bombs via cumulative scanned-character work budget", () => {
		const items = Array.from({ length: 10_000 }, () => "1").join(",");
		const bigComment = `{{// ${"x".repeat(200_000)}}}`;
		const commentBomb = `{{#each ${items}}}${bigComment}{{/each}}`;

		const start1 = performance.now();
		expect(() => evaluateCbs(commentBomb)).toThrow(/maximum work budget/i);
		expect(performance.now() - start1).toBeLessThan(200);

		// Sibling: small loop body repeatedly reading a large variable into a zero-output settempvar
		const varBomb = `{{#each ${items}}}{{settempvar::tmp::{{getvar::big}}}}{{/each}}`;
		const start2 = performance.now();
		expect(() => evaluateCbs(varBomb, { variables: { big: "x".repeat(200_000) } })).toThrow(
			/maximum (?:work budget|output length)/i,
		);
		expect(performance.now() - start2).toBeLessThan(200);
	});

	it("bounds {{roll::1000d6}} in deterministicMode and charges variable reads in {{#when}}, math, and {{addvar}}", () => {
		const items = Array.from({ length: 1_000 }, () => "1").join(",");
		const bigVal = "x".repeat(200_000);

		// 6. {{roll::1000d6}} inside {{#each}} in deterministicMode must trip work budget fast
		const rollBomb = `{{#each ${items}}}{{settempvar::r::{{roll::1000d6}}}}{{/each}}`;
		const startRoll = performance.now();
		expect(() => evaluateCbs(rollBomb, { deterministicMode: true, seed: "s" })).toThrow(/maximum work budget/i);
		expect(performance.now() - startRoll).toBeLessThan(200);

		// 7a. {{#when::var::big::is::nope}} zero-output loop reading 200KB variable
		const whenVarBomb = `{{#each ${items}}}{{#when::var::big::is::nope}}y{{/when}}{{/each}}`;
		const startWhenVar = performance.now();
		expect(() => evaluateCbs(whenVarBomb, { variables: { big: bigVal } })).toThrow(/maximum work budget/i);
		expect(performance.now() - startWhenVar).toBeLessThan(200);

		// 7b. {{#when::tvar::big::is::nope}} zero-output loop reading 200KB temp variable
		const whenTvarBomb = `{{#each ${items}}}{{#when::tvar::big::is::nope}}y{{/when}}{{/each}}`;
		const startWhenTvar = performance.now();
		expect(() => evaluateCbs(whenTvarBomb, { tempVariables: { big: bigVal } })).toThrow(/maximum work budget/i);
		expect(performance.now() - startWhenTvar).toBeLessThan(200);

		// 7c. {{? big + 1}} / {{calc::big + 1}} resolveMathVar reading 200KB variable
		const mathVarBomb = `{{#each ${items}}}{{settempvar::m::{{? big + 1}}}}{{/each}}`;
		const startMathVar = performance.now();
		expect(() => evaluateCbs(mathVarBomb, { variables: { big: bigVal } })).toThrow(/maximum work budget/i);
		expect(performance.now() - startMathVar).toBeLessThan(200);

		// 7d. Sibling: {{addvar::...}} charges read length of target variable
		const manyVars: Record<string, string> = {};
		const addvarExprs: string[] = [];
		for (let i = 0; i < 30; i++) {
			manyVars[`v${i}`] = bigVal;
			addvarExprs.push(`{{addvar::v${i}::1}}`);
		}
		const startAddvar = performance.now();
		expect(() => evaluateCbs(addvarExprs.join(""), { variables: manyVars })).toThrow(/maximum work budget/i);
		expect(performance.now() - startAddvar).toBeLessThan(200);

		// Verify normal {{roll}}, {{#when}}, and math still work accurately
		const ok = evaluateCbs("{{roll::3d6}}|{{#when::var::hp::>::5}}ok{{/when}}|{{? hp + 2}}", {
			seed: "test-seed",
			variables: { hp: "10" },
		});
		expect(ok.text).toMatch(/^\d+\|ok\|12$/);
		const detRoll = evaluateCbs("{{roll::3d6}}", { deterministicMode: true, seed: "test-seed" });
		expect(detRoll.text).toMatch(/^\d+$/);
	});

	it("bounds {{roll}} deterministicMode SHA-256 input length and rejects absurdly long roll expressions", () => {
		// Seat B P0 PoC: 1000d<900k digits> in deterministicMode previously hashed ~900MB via SHA-256
		const hugeRoll = `{{roll::1000d${"9".repeat(900_000)}}}`;
		const startHuge = performance.now();
		expect(() => evaluateCbs(hugeRoll, { deterministicMode: true })).toThrow(/maximum work budget/i);
		expect(performance.now() - startHuge).toBeLessThan(200);

		// Sibling: large deterministic seed multiplied by 1000 dice
		const startSeed = performance.now();
		expect(() => evaluateCbs("{{roll::1000d6}}", { deterministicMode: true, seed: "s".repeat(100_000) })).toThrow(
			/maximum work budget/i,
		);
		expect(performance.now() - startSeed).toBeLessThan(200);

		// Absurdly long single-die expression returns "0" cleanly without hashing
		const longSingle = evaluateCbs(`{{roll::1d${"9".repeat(1000)}}}`, { deterministicMode: true });
		expect(longSingle.text).toBe("0");
	});

	it("bounds evaluateSafeMath recursion depth and token count without throwing RangeError", () => {
		// Deeply nested parentheses (5000 levels) in both {{calc::...}} and {{?...}}
		const nestedParens = `${"(".repeat(5000)}1${")".repeat(5000)}`;
		expect(evaluateCbs(`{{calc::${nestedParens}}}`).text).toBe("0");
		expect(evaluateCbs(`{{? ${nestedParens}}}`).text).toBe("0");

		// Deeply chained unary operators (5000 levels)
		expect(evaluateCbs(`{{calc::${"-".repeat(5000)}1}}`).text).toBe("0");
		expect(evaluateCbs(`{{calc::${"+".repeat(5000)}1}}`).text).toBe("0");
		expect(evaluateCbs(`{{calc::${"!".repeat(5000)}1}}`).text).toBe("0");

		// Deeply chained right-associative power operators (5000 levels)
		const powerChain = `${"2^".repeat(5000)}2`;
		const doubleStarChain = `${"2**".repeat(5000)}2`;
		expect(evaluateCbs(`{{calc::${powerChain}}}`).text).toBe("0");
		expect(evaluateCbs(`{{calc::${doubleStarChain}}}`).text).toBe("0");

		// Oversized token stream (> MAX_MATH_TOKENS) fails safely to "0"
		const hugeSum = `${"1+".repeat(5000)}1`;
		expect(evaluateCbs(`{{calc::${hugeSum}}}`).text).toBe("0");

		// Normal nested expressions within limits still evaluate accurately
		expect(evaluateCbs("{{calc::((2 + 3) * 4)}}").text).toBe("20");
		expect(evaluateCbs("{{calc::-(-5)}}").text).toBe("5");
		expect(evaluateCbs("{{calc::2^3^2}}").text).toBe("512");
		expect(evaluateCbs("{{? 2 ** 3 ** 2}}").text).toBe("512");
	});

	it("bounds deeply nested JSON in stringifyCbsValue (dict_element) and handles object variables safely in {{getvar::...}}", () => {
		const cyc: Record<string, unknown> = { ok: 1 };
		cyc.self = cyc;

		const nestedJson = `${'{"a":'.repeat(64)}1${"}".repeat(64)}`;
		const start = performance.now();
		const resCyc = evaluateCbs("{{getvar::cyc}}", {
			variables: { cyc } as unknown as Record<string, string | number | boolean>,
		});
		const resDeep = evaluateCbs("{{dict_element::{{getvar::deep}}::a}}", {
			variables: { deep: nestedJson },
		});
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(200);
		expect(resCyc.text).toBe("[object Object]");
		expect(resDeep.text).toContain("[MaxDepth]");
	});

	it("charges node and char budgets on null/sparse array elements in sanitizeForCbsJson (R18 P1-3)", () => {
		const nullArrayJson = `{"a":[${Array.from({ length: 50_000 }, () => "null").join(",")}]}`;
		const start = performance.now();
		const res = evaluateCbs("{{dict_element::{{getvar::arr}}::a}}", {
			variables: { arr: nullArrayJson },
		});
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(300);
		expect(res.text).toContain("[Truncated]");
		expect(res.text.length).toBeLessThanOrEqual(256 * 1024 + 32);
	});
});
