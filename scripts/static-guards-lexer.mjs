import { extname } from "node:path";

const JS_FROM_SPEC_RE = /(?:^|[;\n}])\s*(?:import|export)\b[^;]*?\bfrom\s*(["'])[^"'\n]*\1/g;
const JS_SIDE_EFFECT_IMPORT_RE = /(?:^|[;\n}])\s*import\s*(["'])[^"'\n]*\1/g;
const JS_CALL_SPEC_RE = /\b(?:import|require)\s*\(\s*(["'])[^"'\n]*\1\s*\)/g;
const HTML_SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const HTML_SCRIPT_SRC_RE = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i;

export const EXTERNAL_URL_RE = /^(?:https?:|\/\/|data:|blob:)/i;

const REGEX_PRECEDING_KEYWORDS = new Set([
	"return",
	"case",
	"throw",
	"in",
	"of",
	"typeof",
	"void",
	"delete",
	"new",
	"else",
	"do",
	"yield",
	"await",
]);

function maskChar(ch) {
	return ch === "\n" || ch === "\r" ? ch : " ";
}

function isIdentChar(ch) {
	const c = ch.charCodeAt(0);
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 36
	);
}

/**
 * Single-pass JS/TS lexer producing two same-length strings with exact line offsets:
 * - commentStripped: `//` and `/* ... *\/` comments replaced with spaces (newlines preserved),
 *   respecting single/double/template strings and regex literals.
 * - codeMask: same as commentStripped, plus string/template/regex interiors replaced with spaces
 *   (keeping delimiters and `${...}` template expressions as code).
 */
export function lexJsTs(content) {
	const len = content.length;
	const commentChars = new Array(len);
	const codeChars = new Array(len);
	const templateExprBraces = [];
	let mode = "code"; // "code" | "template"
	let canStartRegex = true;
	let i = 0;

	const pushSame = (idx) => {
		const ch = content[idx];
		commentChars[idx] = ch;
		codeChars[idx] = ch;
	};
	const pushComment = (idx) => {
		const m = maskChar(content[idx]);
		commentChars[idx] = m;
		codeChars[idx] = m;
	};
	const pushStringBody = (idx) => {
		commentChars[idx] = content[idx];
		codeChars[idx] = maskChar(content[idx]);
	};

	while (i < len) {
		const ch = content[i];
		const next = i + 1 < len ? content[i + 1] : "";

		if (mode === "template") {
			if (ch === "\\") {
				pushStringBody(i++);
				if (i < len) pushStringBody(i++);
				continue;
			}
			if (ch === "`") {
				pushSame(i++);
				mode = "code";
				canStartRegex = false;
				continue;
			}
			if (ch === "$" && next === "{") {
				pushSame(i++);
				pushSame(i++);
				templateExprBraces.push(0);
				mode = "code";
				canStartRegex = true;
				continue;
			}
			pushStringBody(i++);
			continue;
		}

		// Line comment
		if (ch === "/" && next === "/") {
			pushComment(i++);
			pushComment(i++);
			while (i < len && content[i] !== "\n") {
				pushComment(i++);
			}
			continue;
		}

		// Block comment
		if (ch === "/" && next === "*") {
			pushComment(i++);
			pushComment(i++);
			while (i < len) {
				if (content[i] === "*" && i + 1 < len && content[i + 1] === "/") {
					pushComment(i++);
					pushComment(i++);
					break;
				}
				pushComment(i++);
			}
			continue;
		}

		// Single or double quoted string
		if (ch === "'" || ch === '"') {
			const quote = ch;
			pushSame(i++);
			while (i < len) {
				if (content[i] === "\\") {
					pushStringBody(i++);
					if (i < len) pushStringBody(i++);
					continue;
				}
				if (content[i] === quote) {
					pushSame(i++);
					break;
				}
				pushStringBody(i++);
			}
			canStartRegex = false;
			continue;
		}

		// Template literal
		if (ch === "`") {
			pushSame(i++);
			mode = "template";
			continue;
		}

		// Regex literal
		if (ch === "/" && canStartRegex) {
			let j = i + 1;
			let inClass = false;
			let closed = false;
			while (j < len && content[j] !== "\n" && content[j] !== "\r") {
				if (content[j] === "\\") {
					j += 2;
					continue;
				}
				if (content[j] === "[") {
					inClass = true;
				} else if (content[j] === "]") {
					inClass = false;
				} else if (content[j] === "/" && !inClass) {
					closed = true;
					break;
				}
				j++;
			}
			if (closed) {
				pushSame(i++);
				while (i < j) pushStringBody(i++);
				pushSame(i++);
				while (i < len && isIdentChar(content[i])) pushSame(i++);
				canStartRegex = false;
				continue;
			}
		}

		// Template expression brace tracking
		if (templateExprBraces.length > 0) {
			if (ch === "{") {
				templateExprBraces[templateExprBraces.length - 1]++;
				pushSame(i++);
				canStartRegex = true;
				continue;
			}
			if (ch === "}") {
				const depth = templateExprBraces[templateExprBraces.length - 1];
				pushSame(i++);
				if (depth === 0) {
					templateExprBraces.pop();
					mode = "template";
				} else {
					templateExprBraces[templateExprBraces.length - 1] = depth - 1;
					canStartRegex = false;
				}
				continue;
			}
		}

		if (isIdentChar(ch)) {
			const start = i;
			while (i < len && isIdentChar(content[i])) pushSame(i++);
			canStartRegex = REGEX_PRECEDING_KEYWORDS.has(content.slice(start, i));
			continue;
		}

		pushSame(i++);
		if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
			canStartRegex = ch !== ")" && ch !== "]" && ch !== "}";
		}
	}

	return {
		commentStripped: commentChars.join(""),
		codeMask: codeChars.join(""),
	};
}

export function extractJsTsSpecifiers(content) {
	const { commentStripped, codeMask } = lexJsTs(content);
	const specifiers = [];
	const pushQuoted = (regex) => {
		for (const match of codeMask.matchAll(regex)) {
			const quote = match[1];
			const full = match[0];
			const closeIdx = full.lastIndexOf(quote);
			const openIdx = full.lastIndexOf(quote, closeIdx - 1);
			if (openIdx >= 0 && closeIdx > openIdx) {
				const absStart = (match.index ?? 0) + openIdx + 1;
				const absEnd = (match.index ?? 0) + closeIdx;
				const rawSpec = commentStripped.slice(absStart, absEnd).trim();
				if (rawSpec) specifiers.push(rawSpec);
			}
		}
	};
	pushQuoted(JS_FROM_SPEC_RE);
	pushQuoted(JS_SIDE_EFFECT_IMPORT_RE);
	pushQuoted(JS_CALL_SPEC_RE);
	return specifiers;
}

export function extractRuntimeSpecifiers(callerRelPath, content) {
	const ext = extname(callerRelPath);
	if (ext === ".html" || ext === ".vue") {
		const stripped = content.replace(/<!--[\s\S]*?-->/g, "");
		const specifiers = [];
		for (const match of stripped.matchAll(HTML_SCRIPT_TAG_RE)) {
			const attrs = match[1] ?? "";
			const body = match[2] ?? "";
			const srcMatch = attrs.match(HTML_SCRIPT_SRC_RE);
			const rawSrc = (srcMatch?.[1] ?? srcMatch?.[2] ?? "").trim();
			if (rawSrc && !EXTERNAL_URL_RE.test(rawSrc)) {
				specifiers.push(rawSrc);
			}
			if (body.trim()) {
				specifiers.push(...extractJsTsSpecifiers(body));
			}
		}
		return specifiers;
	}
	return extractJsTsSpecifiers(content);
}
