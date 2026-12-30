import { describe, expect, it } from "vitest";
import { validateSafeRegex } from "../src/safe-regex.ts";

describe("validateSafeRegex Pass 3 hardening", () => {
	it("rejects ReDoS bypasses via inline modifier groups (?i:...) and (?s:...)", () => {
		expect(validateSafeRegex("(?i:a|A)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?s:.|\\n)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?i:a?A)+$", "")).toMatchObject({ safe: false });
		expect(validateSafeRegex("(?i:[a-z]|[A-Z])+$", "")).toMatchObject({ safe: false });

		// Scoped modifier restoration: outer flags and disabled modifiers remain accurate
		expect(validateSafeRegex("(?i:foo)(a|A)+$", "")).toEqual({ safe: true });
		expect(validateSafeRegex("(?-i:a|A)+$", "i")).toEqual({ safe: true });
		expect(validateSafeRegex("(?-s:.|\\n)+$", "s")).toEqual({ safe: true });
	});

	it("rejects unrolled exponential branching via sequential optionals and overlapping/nullable alternations", () => {
		expect(validateSafeRegex(`${"a?".repeat(35)}${"a".repeat(35)}`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(`${"(a|a)".repeat(35)}b`, "")).toMatchObject({ safe: false });
		expect(validateSafeRegex(`${"(|a)".repeat(35)}b`, "")).toMatchObject({ safe: false });
	});

	it("continues allowing legitimate delimiter-separated card regex patterns", () => {
		expect(validateSafeRegex("^([^:]+):(.*)$", "")).toEqual({ safe: true });
		expect(validateSafeRegex("(\\w+),\\s*(\\w+)", "")).toEqual({ safe: true });
		expect(validateSafeRegex("\\[(.*?)\\]", "")).toEqual({ safe: true });
		expect(validateSafeRegex("<thinking>([\\s\\S]*?)<\\/thinking>", "gi")).toEqual({ safe: true });
		expect(validateSafeRegex("(.+?)\\n(.+?)", "")).toEqual({ safe: true });
		expect(validateSafeRegex("(?:foo|bar){2}", "")).toEqual({ safe: true });
		expect(validateSafeRegex("(?:http|https):\\/\\/\\S+", "i")).toEqual({ safe: true });
	});
});
