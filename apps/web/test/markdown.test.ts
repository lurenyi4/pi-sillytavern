import { describe, expect, it } from "vitest";
import { renderRichMarkdown, renderStreamingMarkdown } from "../src/markdown.ts";

describe("renderRichMarkdown — placeholder hardening & code-context isolation (P1.2)", () => {
	it("prevents PUA sentinel spoofing in plain text and link URLs", () => {
		const payload = [
			"Look at \uE000FENCE_0\uE001 and \uE000ICODE_0\uE001 and \uE000RISU_0\uE001",
			'Spoofed link: [click](https://example.com/\uE000FENCE_0\uE001"onclick="alert(1))',
			"",
			"```js",
			'const x = "safe";',
			"```",
		].join("\n");

		const html = renderRichMarkdown(payload);
		// The spoofed link containing PUA sentinel characters must not become an active <a> tag
		expect(html).not.toContain('href="https://example.com/\uE000');
		expect(html).not.toContain('onclick="alert(1)"');
		// The real fenced code block still renders cleanly
		expect(html).toContain('class="md-code-block"');
		expect(html).toContain("const x = &quot;safe&quot;;");
	});

	it("preserves $&, $', $`, $$, and $1 literally inside fenced code, inline code, and Risu tags", () => {
		const payload = [
			"Inline: `$& $' $$ $1`",
			"",
			"```bash",
			"echo $& $' $` $$ $1",
			"```",
			"",
			'<button type="button" class="risu-trigger-btn" data-risu-trigger="act_$&_$$_$1">Trigger $& $$ $1</button>',
		].join("\n");

		const html = renderRichMarkdown(payload);
		expect(html).toContain("<code>$&amp; $&#39; $$ $1</code>");
		expect(html).toContain("echo $&amp; $&#39; $` $$ $1");
		expect(html).toContain('data-risu-trigger="act_$&amp;_$$_$1"');
		expect(html).toContain(">Trigger $&amp; $$ $1</button>");
	});

	it("does not expand Risu buttons or asset images inside fenced or inline code blocks", () => {
		const payload = [
			'Inline button: `<button type="button" class="risu-trigger-btn" data-risu-trigger="boom">Click</button>`',
			'Inline img: `<img src="/api/assets/secret.png" alt="x" class="risu-asset-img" />`',
			"",
			"```html",
			'<button type="button" class="risu-trigger-btn" data-risu-trigger="fenced_boom">Fenced</button>',
			'<img src="/api/assets/fenced.png" alt="y" class="risu-asset-img" />',
			"```",
			"",
			'Outside button: <button type="button" class="risu-trigger-btn" data-risu-trigger="real_trigger">Real</button>',
			'Outside img: <img src="/api/assets/real.png" alt="RealImg" class="risu-asset-img" />',
		].join("\n");

		const html = renderRichMarkdown(payload);

		// Code blocks must contain escaped HTML, never active data-risu-trigger or md-asset-img
		expect(html).not.toContain('data-risu-trigger="boom"');
		expect(html).not.toContain('data-risu-trigger="fenced_boom"');
		expect(html).not.toContain('src="/api/assets/secret.png"');
		expect(html).not.toContain('src="/api/assets/fenced.png"');

		// Escaped forms appear inside code
		expect(html).toContain(
			"&lt;button type=&quot;button&quot; class=&quot;risu-trigger-btn&quot; data-risu-trigger=&quot;boom&quot;&gt;Click&lt;/button&gt;",
		);
		expect(html).toContain(
			"&lt;button type=&quot;button&quot; class=&quot;risu-trigger-btn&quot; data-risu-trigger=&quot;fenced_boom&quot;&gt;Fenced&lt;/button&gt;",
		);

		// Outside code blocks, Risu button and asset image still render properly
		expect(html).toContain('data-risu-trigger="real_trigger"');
		expect(html).toContain('class="risu-asset-img"');
		expect(html).toContain('src="/api/assets/real.png"');
	});

	it("parses optional spaces between opening backticks and language tag cleanly", () => {
		const payload = ["``` text", "plain text line", "```", "", "``` js", "const answer = 42;", "```"].join("\n");
		const html = renderRichMarkdown(payload);
		expect(html).toContain('<span class="md-code-lang">text</span>');
		expect(html).toContain("<pre><code>plain text line</code></pre>");
		expect(html).not.toContain("<code> text\n");
		expect(html).toContain('<span class="md-code-lang">js</span>');
		expect(html).toContain("<pre><code>const answer = 42;</code></pre>");
	});

	it("masks closed and in-progress HTML document fences (including leading comments) during streaming without affecting normal code blocks", () => {
		const streamingKivotos = [
			"Intro text",
			"",
			"```text",
			"<!-- Kivotos regex_scripts[7] header -->",
			"<!DOCTYPE html>",
			"<html><head><title>Kivotos</title></head><body><div>Loading...",
		].join("\n");
		const streamingHtml = renderStreamingMarkdown(streamingKivotos, "Rendering interactive view...");
		expect(streamingHtml).toContain("Intro text");
		expect(streamingHtml).toContain('data-testid="iframe-loading-placeholder"');
		expect(streamingHtml).toContain("Rendering interactive view...");
		expect(streamingHtml).not.toContain("&lt;!DOCTYPE html&gt;");

		const closedKivotos = `${streamingKivotos}</div></body></html>\n\`\`\``;
		const closedHtml = renderStreamingMarkdown(closedKivotos, "Rendering interactive view...");
		expect(closedHtml).toContain('data-testid="iframe-loading-placeholder"');
		expect(closedHtml).not.toContain("&lt;!DOCTYPE html&gt;");

		const normalCode = [
			"```text",
			"plain note without html",
			"```",
			"",
			"```js",
			'const s = "<!DOCTYPE html>";',
			"```",
		].join("\n");
		const normalHtml = renderStreamingMarkdown(normalCode);
		expect(normalHtml).not.toContain('data-testid="iframe-loading-placeholder"');
		expect(normalHtml).toContain("plain note without html");
		expect(normalHtml).toContain("const s = &quot;&lt;!DOCTYPE html&gt;&quot;;");
	});

	it("preserves closed ```html snippets and trailing prose during streaming without swallowing them", () => {
		const snippetWithProse = [
			"Here is an HTML snippet:",
			"",
			"```html",
			"<p>Hello</p>",
			"```",
			"",
			"And here is trailing **markdown** prose that must stay visible.",
		].join("\n");

		const html = renderStreamingMarkdown(snippetWithProse, "Rendering interactive view...");
		expect(html).not.toContain('data-testid="iframe-loading-placeholder"');
		expect(html).not.toContain("Rendering interactive view...");
		expect(html).toContain('<span class="md-code-lang">html</span>');
		expect(html).toContain("&lt;p&gt;Hello&lt;/p&gt;");
		expect(html).toContain("<strong>markdown</strong>");
		expect(html).toContain("prose that must stay visible.");
	});

	it("handles nested ``` inside <script> and <style> within fenced HTML documents during streaming", () => {
		const nestedBackticksDoc = [
			"Intro paragraph",
			"",
			"```html",
			"<!DOCTYPE html>",
			"<html><head><style>",
			"/* ``` */",
			"body { color: red; }",
			"</style></head><body><script>",
			"const fence = `",
			"```",
			"`;",
			"</script></body></html>",
			"```",
			"",
			"Trailing summary line.",
		].join("\n");

		const html = renderStreamingMarkdown(nestedBackticksDoc, "Rendering interactive view...");
		expect(html).toContain("Intro paragraph");
		expect(html).toContain('data-testid="iframe-loading-placeholder"');
		expect(html).not.toContain("const fence");
		expect(html).not.toContain("&lt;!DOCTYPE html&gt;");
		expect(html).toContain("Trailing summary line.");
	});

	it("completes in fast linear time on 2,000+ repeated HTML comments without ReDoS backtracking", () => {
		const manyComments = Array.from({ length: 2500 }, (_, i) => `<!-- comment ${i} -->`).join("\n");
		const fencedPayload = `\`\`\`html\n${manyComments}\n<p>not a full doc</p>\n\`\`\``;
		const unfencedPayload = `${manyComments}\nJust regular text after comments.`;

		const start = performance.now();
		const fencedHtml = renderStreamingMarkdown(fencedPayload);
		const unfencedHtml = renderStreamingMarkdown(unfencedPayload);
		const elapsedMs = performance.now() - start;

		expect(elapsedMs).toBeLessThan(250);
		expect(fencedHtml).not.toContain('data-testid="iframe-loading-placeholder"');
		expect(fencedHtml).toContain("&lt;p&gt;not a full doc&lt;/p&gt;");
		expect(unfencedHtml).not.toContain('data-testid="iframe-loading-placeholder"');
		expect(unfencedHtml).toContain("Just regular text after comments.");
	});
});
