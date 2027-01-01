const STREAMING_HTML_DOC_START_RE = /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i;
const RAW_DOCTYPE_START_RE = /^<!doctype\s+html\b/i;
const STREAMING_FENCE_OPEN_LINE_RE = /^\uFEFF?[ \t]*(`{3,}|~{3,})([^\r\n]*)$/;
const STREAMING_FENCE_CLOSE_LINE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const STREAMING_INLINE_HTML_CLOSE_FENCE_RE = /^([\s\S]*?<\/html\s*>)[ \t]*(`{3,}|~{3,})[ \t]*$/i;
const STREAMING_RAW_HTML_TAG_OPEN_RE = /<(script|style)(?=[\s/>]|$)/iy;
const STREAMING_HTML_FENCE_LANGS = new Set([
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

function isStreamingWhitespaceCode(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/**
 * Linear-time O(N) helper that skips optional UTF-8 BOM, ASCII whitespace,
 * and consecutive HTML comments (`<!-- ... -->`, including `<!-->` / `<!--->`).
 * Returns `text.length` if an unclosed `<!--` comment extends to EOF.
 */
export function skipLeadingWhitespaceAndHtmlComments(text: string, startPos = 0): number {
	const len = text.length;
	let pos = startPos;
	if (pos === 0 && text.charCodeAt(0) === 0xfeff) {
		pos = 1;
	}
	while (pos < len) {
		while (pos < len && isStreamingWhitespaceCode(text.charCodeAt(pos))) {
			pos++;
		}
		if (!text.startsWith("<!--", pos)) {
			break;
		}
		if (text.startsWith("<!-->", pos)) {
			pos += 5;
			continue;
		}
		if (text.startsWith("<!--->", pos)) {
			pos += 6;
			continue;
		}
		const commentEnd = text.indexOf("-->", pos + 4);
		if (commentEnd === -1) {
			return len;
		}
		pos = commentEnd + 3;
	}
	return pos;
}

function startsWithStreamingHtmlDoc(body: string): boolean {
	const pos = skipLeadingWhitespaceAndHtmlComments(body, 0);
	return pos < body.length && STREAMING_HTML_DOC_START_RE.test(body.slice(pos, pos + 32));
}

function findStreamingTagEnd(text: string, startPos: number): { gt: number; selfClosing: boolean } {
	const len = text.length;
	let quote = 0;
	for (let i = startPos; i < len; i++) {
		const code = text.charCodeAt(i);
		if (quote !== 0) {
			if (code === quote) quote = 0;
			continue;
		}
		if (code === 34 || code === 39) {
			quote = code;
			continue;
		}
		if (code === 62) {
			let prev = i - 1;
			while (prev >= startPos && isStreamingWhitespaceCode(text.charCodeAt(prev))) {
				prev--;
			}
			return { gt: i, selfClosing: prev >= startPos && text.charCodeAt(prev) === 47 };
		}
	}
	return { gt: -1, selfClosing: false };
}

function findStreamingRawTextCloseEnd(text: string, fromPos: number, tagName: "script" | "style"): number {
	const needle = `</${tagName}`;
	const lowerText = text.toLowerCase();
	let pos = fromPos;
	while (pos < lowerText.length) {
		const idx = lowerText.indexOf(needle, pos);
		if (idx === -1) return -1;
		const afterIdx = idx + needle.length;
		const nextCode = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1;
		if (nextCode === 62) return afterIdx + 1;
		if (nextCode === 47 || isStreamingWhitespaceCode(nextCode)) {
			const gt = lowerText.indexOf(">", afterIdx);
			return gt === -1 ? -1 : gt + 1;
		}
		pos = afterIdx;
	}
	return -1;
}

/**
 * Returns true if `snippet` currently ends inside an unclosed `<script>` or `<style>`
 * HTML5 raw-text element (used to avoid prematurely closing fenced HTML blocks on inner ```` ``` ````).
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
		STREAMING_RAW_HTML_TAG_OPEN_RE.lastIndex = lt;
		const openMatch = STREAMING_RAW_HTML_TAG_OPEN_RE.exec(snippet);
		if (!openMatch) {
			pos = lt + 1;
			continue;
		}
		const afterName = STREAMING_RAW_HTML_TAG_OPEN_RE.lastIndex;
		const { gt, selfClosing } = findStreamingTagEnd(snippet, afterName);
		if (gt === -1) return false;
		const openTagEnd = gt + 1;
		if (!selfClosing) {
			const tagName = openMatch[1].toLowerCase() as "script" | "style";
			const closeEnd = findStreamingRawTextCloseEnd(snippet, openTagEnd, tagName);
			if (closeEnd === -1) return true;
			pos = closeEnd;
			continue;
		}
		pos = openTagEnd;
	}
	return false;
}

/**
 * Single-pass O(N) line-anchored balanced fence scanner with `<script>`/`<style>`
 * raw-text awareness that masks closed/in-progress HTML document fences and raw
 * unfenced `<!DOCTYPE html>` documents while keeping closed HTML snippet fences
 * and trailing prose intact.
 */
export function maskStreamingHtmlBlocks(text: string, addPlaceholder: () => string): string {
	const len = text.length;
	let pos = 0;
	let working = "";

	while (pos < len) {
		const nlIdx = text.indexOf("\n", pos);
		const lineEnd = nlIdx === -1 ? len : nlIdx;
		const contentEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
		const nextLineStart = nlIdx === -1 ? len : nlIdx + 1;
		const lineContent = text.slice(pos, contentEnd);

		const openMatch = STREAMING_FENCE_OPEN_LINE_RE.exec(lineContent);
		if (openMatch && !(openMatch[1][0] === "`" && openMatch[2].includes("`"))) {
			const fenceRun = openMatch[1];
			const fenceChar = fenceRun[0];
			const fenceLength = fenceRun.length;
			const infoString = openMatch[2];
			const trimmedInfo = infoString.replace(/^\uFEFF/, "").trim();
			const lang = trimmedInfo.split(/\s+/)[0]?.toLowerCase() ?? "";
			const isInlineHtmlInfo = trimmedInfo.startsWith("<!--") || startsWithStreamingHtmlDoc(trimmedInfo);
			const isEligible = isInlineHtmlInfo || STREAMING_HTML_FENCE_LANGS.has(lang);
			const isExplicitHtml = lang === "html" || lang === "htm" || lang === "html5" || lang === "text/html";

			const openLineStart = pos;
			const bodyStart = nextLineStart;
			let scanPos = nextLineStart;
			let closed = false;
			let closeLineStart = len;
			let closeNextLineStart = len;
			let inlineCloseTail = "";

			while (scanPos < len) {
				const cNlIdx = text.indexOf("\n", scanPos);
				const cLineEnd = cNlIdx === -1 ? len : cNlIdx;
				const cContentEnd = cLineEnd > scanPos && text.charCodeAt(cLineEnd - 1) === 13 ? cLineEnd - 1 : cLineEnd;
				const cNextLineStart = cNlIdx === -1 ? len : cNlIdx + 1;
				const cLineContent = text.slice(scanPos, cContentEnd);

				const closeMatch = STREAMING_FENCE_CLOSE_LINE_RE.exec(cLineContent);
				if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLength) {
					if (isEligible) {
						const soFar = isInlineHtmlInfo
							? `${trimmedInfo}\n${text.slice(bodyStart, scanPos)}`
							: text.slice(bodyStart, scanPos);
						if (isInsideUnclosedRawHtmlTag(soFar)) {
							scanPos = cNextLineStart;
							continue;
						}
					}
					closed = true;
					closeLineStart = scanPos;
					closeNextLineStart = cNextLineStart;
					break;
				}

				if (isEligible) {
					const inlineCloseMatch = STREAMING_INLINE_HTML_CLOSE_FENCE_RE.exec(cLineContent);
					if (inlineCloseMatch && inlineCloseMatch[2][0] === fenceChar && inlineCloseMatch[2].length >= fenceLength) {
						closed = true;
						closeLineStart = scanPos;
						inlineCloseTail = inlineCloseMatch[1];
						closeNextLineStart = cNextLineStart;
						break;
					}
				}

				scanPos = cNextLineStart;
			}

			const rawInner = closed
				? `${text.slice(bodyStart, closeLineStart)}${inlineCloseTail}`
				: text.slice(bodyStart, len);
			const body = isInlineHtmlInfo ? `${trimmedInfo}\n${rawInner}` : rawInner;
			const shouldMask = closed
				? isEligible && startsWithStreamingHtmlDoc(body)
				: (isExplicitHtml && (body.trim().length === 0 || body.trimStart().startsWith("<"))) ||
					(isEligible && startsWithStreamingHtmlDoc(body));

			if (shouldMask) {
				working += addPlaceholder();
			} else {
				working += text.slice(openLineStart, closed ? closeNextLineStart : len);
			}
			pos = closed ? closeNextLineStart : len;
			continue;
		}

		// Outside fenced blocks: detect raw unfenced `<!DOCTYPE html>` (optionally preceded by HTML comments) in O(N)
		let p = pos;
		if (p === 0 && text.charCodeAt(0) === 0xfeff) p++;
		while (p < contentEnd && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) {
			p++;
		}
		if (text.startsWith("<!--", p)) {
			const afterComments = skipLeadingWhitespaceAndHtmlComments(text, p);
			if (afterComments < len && RAW_DOCTYPE_START_RE.test(text.slice(afterComments, afterComments + 24))) {
				working += addPlaceholder();
				pos = len;
				break;
			}
			// Advance past the entire scanned comment run to guarantee strict O(N) time on thousands of comments
			const afterNl = afterComments < len ? text.indexOf("\n", afterComments) : -1;
			const resumePos = afterNl === -1 ? len : afterNl + 1;
			working += text.slice(pos, resumePos);
			pos = resumePos;
			continue;
		}
		if (RAW_DOCTYPE_START_RE.test(text.slice(p, p + 24))) {
			working += addPlaceholder();
			pos = len;
			break;
		}

		working += text.slice(pos, nextLineStart);
		pos = nextLineStart;
	}

	return working;
}
