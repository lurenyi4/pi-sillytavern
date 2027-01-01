export function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function unescapeBasicEntities(text: string): string {
	return text
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");
}

const RISU_BUTTON_TAG_RE =
	/<button\s+type="button"\s+class="risu-trigger-btn"\s+data-risu-trigger="([^"]*)">([^<]*)<\/button>/g;
const RISU_ASSET_IMG_RE = /<img\s+src="(\/api\/assets\/[^"]*)"\s+alt="([^"]*)"\s+class="risu-asset-img"\s*\/>/g;

function createRenderNonce(text: string): string {
	let nonce = `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
	while (text.includes(nonce)) {
		nonce += Math.random().toString(36).slice(2, 6);
	}
	return nonce;
}

function sanitizeLinkUrl(rawUrl: string, nonce: string): string | null {
	const trimmed = unescapeBasicEntities(rawUrl).trim();
	if (!trimmed) return null;
	// Never allow internal render placeholders or PUA sentinels inside link href attributes
	if (trimmed.includes(nonce) || trimmed.includes("\uE000") || trimmed.includes("\uE001")) {
		return null;
	}
	try {
		const parsed = new URL(trimmed, "https://example.invalid");
		if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
			return trimmed;
		}
		return null;
	} catch {
		return null;
	}
}

function renderInlineMarkdown(escapedText: string, nonce: string): string {
	// Safe markdown links: [label](url)
	let working = escapedText.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label: string, url: string) => {
		const safeUrl = sanitizeLinkUrl(url, nonce);
		if (!safeUrl) return full;
		return `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="md-link">${label}</a>`;
	});

	// Bold, italic, strikethrough
	working = working
		.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
		.replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
		.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

	return working;
}

function isTableSeparatorLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed.includes("|")) return false;
	const cells = trimmed
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((c) => c.trim());
	return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function splitTableRow(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((c) => c.trim());
}

/**
 * Clean-room, XSS-safe Markdown & fenced code renderer.
 * Preserves sanitized RisuAI trigger buttons and local `/api/assets/` images,
 * escapes all other raw HTML, and renders headings, lists, blockquotes, links,
 * GFM tables, inline code, and fenced code blocks with language badges & Copy buttons.
 */
export function renderRichMarkdown(text: string): string {
	const nonce = createRenderNonce(text);
	const fenceSentinel = (idx: number) => `\uE000FENCE_${nonce}_${idx}\uE001`;
	const icodeSentinel = (idx: number) => `\uE000ICODE_${nonce}_${idx}\uE001`;
	const risuSentinel = (idx: number) => `\uE000RISU_${nonce}_${idx}\uE001`;
	const fenceLineRe = new RegExp(`^\uE000FENCE_${nonce}_(\\d+)\uE001$`);

	// 1. Extract fenced code blocks FIRST so Risu HTML tags inside code blocks remain inert escaped code
	const codeBlocks: string[] = [];
	const withFencePlaceholders = text.replace(
		/```[ \t]*([a-zA-Z0-9_+-]*)[ \t]*\r?\n?([\s\S]*?)```/g,
		(_m, lang: string, body: string) => {
			const idx = codeBlocks.length;
			const cleanLang = lang.trim() || "text";
			const trimmedBody = body.replace(/\n$/, "");
			const encodedRaw = encodeURIComponent(trimmedBody);
			codeBlocks.push(
				`<div class="md-code-block" data-testid="md-code-block">` +
					`<div class="md-code-header">` +
					`<span class="md-code-lang">${escapeHtml(cleanLang)}</span>` +
					`<button type="button" class="md-code-copy-btn" data-testid="code-copy-btn" data-code-raw="${escapeHtml(encodedRaw)}" aria-label="Copy ${escapeHtml(cleanLang)} code">Copy</button>` +
					`</div>` +
					`<pre><code>${escapeHtml(trimmedBody)}</code></pre>` +
					`</div>`,
			);
			return `\n${fenceSentinel(idx)}\n`;
		},
	);

	// 2. Extract inline code BEFORE Risu tag extraction so inline code remains inert escaped code
	const inlineCodeTokens: string[] = [];
	const withInlineCodePlaceholders = withFencePlaceholders.replace(/`([^`\n]+)`/g, (_m, code: string) => {
		const idx = inlineCodeTokens.length;
		inlineCodeTokens.push(`<code>${escapeHtml(code)}</code>`);
		return icodeSentinel(idx);
	});

	// 3. Preserve sanitized RisuAI trigger buttons and local /api/assets/ images
	const preservedTokens: string[] = [];
	const tokenized = withInlineCodePlaceholders
		.replace(RISU_BUTTON_TAG_RE, (_match, rawData: string, rawLabel: string) => {
			const safeData = escapeHtml(unescapeBasicEntities(rawData));
			const safeLabel = escapeHtml(unescapeBasicEntities(rawLabel));
			const idx = preservedTokens.length;
			preservedTokens.push(
				`<button type="button" class="risu-trigger-btn" data-risu-trigger="${safeData}">${safeLabel}</button>`,
			);
			return risuSentinel(idx);
		})
		.replace(RISU_ASSET_IMG_RE, (_match, rawSrc: string, rawAlt: string) => {
			const safeSrc = escapeHtml(unescapeBasicEntities(rawSrc));
			const safeAlt = escapeHtml(unescapeBasicEntities(rawAlt));
			const idx = preservedTokens.length;
			preservedTokens.push(`<img src="${safeSrc}" alt="${safeAlt}" class="risu-asset-img" />`);
			return risuSentinel(idx);
		});

	const lines = tokenized.replace(/\r\n/g, "\n").split("\n");
	const htmlParts: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const rawLine = lines[i];
		const trimmed = rawLine.trim();

		if (!trimmed) {
			i++;
			continue;
		}

		// Fenced code placeholder
		const fenceMatch = fenceLineRe.exec(trimmed);
		if (fenceMatch) {
			htmlParts.push(codeBlocks[Number(fenceMatch[1])] ?? "");
			i++;
			continue;
		}

		// Headings (# .. ######) -> styled semantic md-heading elements (h4..h6 or div to preserve page h1/h2/h3 outline)
		const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
		if (headingMatch) {
			const level = headingMatch[1].length;
			const content = renderInlineMarkdown(escapeHtml(headingMatch[2]), nonce);
			htmlParts.push(
				`<div class="md-heading md-h${level}" role="heading" aria-level="${Math.min(6, level + 2)}">${content}</div>`,
			);
			i++;
			continue;
		}

		// Horizontal rule
		if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
			htmlParts.push('<hr class="md-hr" />');
			i++;
			continue;
		}

		// Blockquote
		if (trimmed.startsWith(">")) {
			const quoteLines: string[] = [];
			while (i < lines.length && lines[i].trim().startsWith(">")) {
				quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
				i++;
			}
			htmlParts.push(
				`<blockquote class="md-blockquote">${quoteLines.map((l) => renderInlineMarkdown(escapeHtml(l), nonce)).join("<br />")}</blockquote>`,
			);
			continue;
		}

		// GFM Table
		if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
			const headerCells = splitTableRow(rawLine);
			i += 2;
			const bodyRows: string[][] = [];
			while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim().length > 0) {
				bodyRows.push(splitTableRow(lines[i]));
				i++;
			}
			const thead = `<thead><tr>${headerCells.map((c) => `<th>${renderInlineMarkdown(escapeHtml(c), nonce)}</th>`).join("")}</tr></thead>`;
			const tbody = `<tbody>${bodyRows
				.map(
					(row) =>
						`<tr>${headerCells.map((_, colIdx) => `<td>${renderInlineMarkdown(escapeHtml(row[colIdx] ?? ""), nonce)}</td>`).join("")}</tr>`,
				)
				.join("")}</tbody>`;
			htmlParts.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
			continue;
		}

		// Unordered list
		if (/^[-*+]\s+/.test(trimmed)) {
			const items: string[] = [];
			while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
				items.push(lines[i].trim().replace(/^[-*+]\s+/, ""));
				i++;
			}
			htmlParts.push(
				`<ul class="md-list">${items.map((item) => `<li>${renderInlineMarkdown(escapeHtml(item), nonce)}</li>`).join("")}</ul>`,
			);
			continue;
		}

		// Ordered list
		if (/^\d+\.\s+/.test(trimmed)) {
			const items: string[] = [];
			while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
				items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
				i++;
			}
			htmlParts.push(
				`<ol class="md-list">${items.map((item) => `<li>${renderInlineMarkdown(escapeHtml(item), nonce)}</li>`).join("")}</ol>`,
			);
			continue;
		}

		// Paragraph (collect consecutive non-special lines)
		const paraLines: string[] = [];
		while (i < lines.length) {
			const l = lines[i];
			const t = l.trim();
			if (
				!t ||
				fenceLineRe.test(t) ||
				/^#{1,6}\s+/.test(t) ||
				t.startsWith(">") ||
				/^[-*+]\s+/.test(t) ||
				/^\d+\.\s+/.test(t) ||
				/^(?:-{3,}|\*{3,}|_{3,})$/.test(t) ||
				(t.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
			) {
				break;
			}
			paraLines.push(renderInlineMarkdown(escapeHtml(l), nonce));
			i++;
		}
		htmlParts.push(`<p class="md-p">${paraLines.join("<br />")}</p>`);
	}

	let html = htmlParts.join("\n");
	// Use function replacers so `$&`, `$'`, `` $` ``, `$$` in code or Risu labels are never interpreted
	for (let c = 0; c < inlineCodeTokens.length; c++) {
		const token = inlineCodeTokens[c];
		html = html.replace(icodeSentinel(c), () => token);
	}
	for (let p = 0; p < preservedTokens.length; p++) {
		const token = preservedTokens[p];
		html = html.replace(risuSentinel(p), () => token);
	}
	return html;
}

const STREAMING_HTML_DOC_START_RE =
	/^\s*(?:\uFEFF)?(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i;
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

function buildIframeLoadingPlaceholder(label: string): string {
	return (
		`<div class="iframe-loading-placeholder" data-testid="iframe-loading-placeholder" role="status" aria-live="polite">` +
		`<span class="iframe-loading-spinner" aria-hidden="true"></span>` +
		`<span class="iframe-loading-text">${escapeHtml(label)}</span>` +
		`</div>`
	);
}

/**
 * Renders live-streaming assistant text while masking closed or in-progress HTML document
 * blocks (e.g. ```` ```text\n<!-- comment -->\n<!DOCTYPE html>... ````) with a lightweight
 * loading placeholder so users never see a jarring flash of raw HTML source before the
 * interactive iframe mounts.
 */
export function renderStreamingMarkdown(text: string, loadingLabel = "Rendering interactive view..."): string {
	const nonce = createRenderNonce(text);
	const loadingSentinel = (idx: number) => `\uE000LOAD_${nonce}_${idx}\uE001`;
	const loadingTokens: string[] = [];

	const addPlaceholder = (): string => {
		const idx = loadingTokens.length;
		loadingTokens.push(buildIframeLoadingPlaceholder(loadingLabel));
		return `\n${loadingSentinel(idx)}\n`;
	};

	// 1. Mask complete fenced HTML document blocks (including leading HTML comments before <!DOCTYPE html>)
	let working = text.replace(
		/```[ \t]*([a-zA-Z0-9_/+.-]*)[ \t]*\r?\n([\s\S]*?)```/g,
		(full, rawLang: string, body: string) => {
			const lang = rawLang.trim().toLowerCase();
			if (STREAMING_HTML_FENCE_LANGS.has(lang) && STREAMING_HTML_DOC_START_RE.test(body)) {
				return addPlaceholder();
			}
			return full;
		},
	);

	// 2. Mask an in-progress (unclosed) fenced HTML document block at the tail of the stream
	const unclosedFenceRe = /```[ \t]*([a-zA-Z0-9_/+.-]*)[ \t]*\r?\n([\s\S]*)$/;
	const unclosedMatch = unclosedFenceRe.exec(working);
	if (unclosedMatch) {
		const lang = unclosedMatch[1].trim().toLowerCase();
		const body = unclosedMatch[2];
		const isExplicitHtml = lang === "html" || lang === "htm" || lang === "html5" || lang === "text/html";
		if (
			(isExplicitHtml && (body.trim().length === 0 || body.trimStart().startsWith("<"))) ||
			(STREAMING_HTML_FENCE_LANGS.has(lang) && STREAMING_HTML_DOC_START_RE.test(body))
		) {
			working = `${working.slice(0, unclosedMatch.index)}${addPlaceholder()}`;
		}
	}

	// 3. Mask raw unfenced <!DOCTYPE html> ... documents while streaming
	const rawDocRe = /(?:^|\n)[ \t]*(?:<!--[\s\S]*?-->\s*)*<!doctype\s+html\b[\s\S]*$/i;
	const rawDocMatch = rawDocRe.exec(working);
	if (rawDocMatch && !working.slice(0, rawDocMatch.index).includes("```")) {
		working = `${working.slice(0, rawDocMatch.index)}${addPlaceholder()}`;
	}

	let html = renderRichMarkdown(working);
	for (let i = 0; i < loadingTokens.length; i++) {
		const token = loadingTokens[i];
		html = html
			.replace(`<p class="md-p">${loadingSentinel(i)}</p>`, () => token)
			.replace(loadingSentinel(i), () => token);
	}
	return html;
}
