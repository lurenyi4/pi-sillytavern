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

function sanitizeLinkUrl(rawUrl: string): string | null {
	const trimmed = unescapeBasicEntities(rawUrl).trim();
	if (!trimmed) return null;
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

function renderInlineMarkdown(escapedText: string): string {
	const codeTokens: string[] = [];
	let working = escapedText.replace(/`([^`\n]+)`/g, (_m, code: string) => {
		const idx = codeTokens.length;
		codeTokens.push(`<code>${code}</code>`);
		return `\uE002CODE_${idx}\uE003`;
	});

	// Safe markdown links: [label](url)
	working = working.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label: string, url: string) => {
		const safeUrl = sanitizeLinkUrl(url);
		if (!safeUrl) return full;
		return `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="md-link">${label}</a>`;
	});

	// Bold, italic, strikethrough
	working = working
		.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
		.replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
		.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

	for (let i = 0; i < codeTokens.length; i++) {
		working = working.replace(`\uE002CODE_${i}\uE003`, codeTokens[i]);
	}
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
	const preservedTokens: string[] = [];
	const tokenized = text
		.replace(RISU_BUTTON_TAG_RE, (_match, rawData: string, rawLabel: string) => {
			const safeData = escapeHtml(unescapeBasicEntities(rawData));
			const safeLabel = escapeHtml(unescapeBasicEntities(rawLabel));
			const idx = preservedTokens.length;
			preservedTokens.push(
				`<button type="button" class="risu-trigger-btn" data-risu-trigger="${safeData}">${safeLabel}</button>`,
			);
			return `\uE000RISU_TOKEN_${idx}\uE001`;
		})
		.replace(RISU_ASSET_IMG_RE, (_match, rawSrc: string, rawAlt: string) => {
			const safeSrc = escapeHtml(unescapeBasicEntities(rawSrc));
			const safeAlt = escapeHtml(unescapeBasicEntities(rawAlt));
			const idx = preservedTokens.length;
			preservedTokens.push(`<img src="${safeSrc}" alt="${safeAlt}" class="risu-asset-img" />`);
			return `\uE000RISU_TOKEN_${idx}\uE001`;
		});

	// Extract fenced code blocks before line-level parsing
	const codeBlocks: string[] = [];
	const withCodePlaceholders = tokenized.replace(
		/```([a-zA-Z0-9_+-]*)\r?\n?([\s\S]*?)```/g,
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
			return `\n\uE004FENCE_${idx}\uE005\n`;
		},
	);

	const lines = withCodePlaceholders.replace(/\r\n/g, "\n").split("\n");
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
		const fenceMatch = /^\uE004FENCE_(\d+)\uE005$/.exec(trimmed);
		if (fenceMatch) {
			htmlParts.push(codeBlocks[Number(fenceMatch[1])] ?? "");
			i++;
			continue;
		}

		// Headings (# .. ######) -> styled semantic md-heading elements (h4..h6 or div to preserve page h1/h2/h3 outline)
		const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
		if (headingMatch) {
			const level = headingMatch[1].length;
			const content = renderInlineMarkdown(escapeHtml(headingMatch[2]));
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
				`<blockquote class="md-blockquote">${quoteLines.map((l) => renderInlineMarkdown(escapeHtml(l))).join("<br />")}</blockquote>`,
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
			const thead = `<thead><tr>${headerCells.map((c) => `<th>${renderInlineMarkdown(escapeHtml(c))}</th>`).join("")}</tr></thead>`;
			const tbody = `<tbody>${bodyRows
				.map(
					(row) =>
						`<tr>${headerCells.map((_, colIdx) => `<td>${renderInlineMarkdown(escapeHtml(row[colIdx] ?? ""))}</td>`).join("")}</tr>`,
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
				`<ul class="md-list">${items.map((item) => `<li>${renderInlineMarkdown(escapeHtml(item))}</li>`).join("")}</ul>`,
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
				`<ol class="md-list">${items.map((item) => `<li>${renderInlineMarkdown(escapeHtml(item))}</li>`).join("")}</ol>`,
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
				/^\uE004FENCE_\d+\uE005$/.test(t) ||
				/^#{1,6}\s+/.test(t) ||
				t.startsWith(">") ||
				/^[-*+]\s+/.test(t) ||
				/^\d+\.\s+/.test(t) ||
				/^(?:-{3,}|\*{3,}|_{3,})$/.test(t) ||
				(t.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
			) {
				break;
			}
			paraLines.push(renderInlineMarkdown(escapeHtml(l)));
			i++;
		}
		htmlParts.push(`<p class="md-p">${paraLines.join("<br />")}</p>`);
	}

	let html = htmlParts.join("\n");
	for (let p = 0; p < preservedTokens.length; p++) {
		html = html.replace(`\uE000RISU_TOKEN_${p}\uE001`, preservedTokens[p]);
	}
	return html;
}
