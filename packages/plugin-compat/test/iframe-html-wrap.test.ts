import { describe, expect, it } from "vitest";
import { wrapIframeHtml } from "../src/index.ts";

describe("wrapIframeHtml lexical-context safety", () => {
	it("does not inject the client shim inside <style> raw text containing <head>", () => {
		const payload = '<style>/* <head> */</style><img src="https://evil.example/leak">';
		const wrapped = wrapIframeHtml(payload);

		expect(wrapped).toMatch(/^<!DOCTYPE html><html><head><meta charset="utf-8"><script>/);
		expect(wrapped).toContain(`</head><body>${payload}</body></html>`);
	});

	it("does not inject the client shim inside quoted attribute values containing <head> or <html>", () => {
		const headAttrPayload = '<div data-x="<head>"></div><img src="https://evil.example/leak">';
		const wrappedHeadAttr = wrapIframeHtml(headAttrPayload);
		expect(wrappedHeadAttr).toMatch(/^<!DOCTYPE html><html><head><meta charset="utf-8"><script>/);
		expect(wrappedHeadAttr).toContain(`</head><body>${headAttrPayload}</body></html>`);

		const htmlAttrPayload = '<div data-x="<html>"></div>';
		const wrappedHtmlAttr = wrapIframeHtml(htmlAttrPayload);
		expect(wrappedHtmlAttr).toMatch(/^<!DOCTYPE html><html><head><meta charset="utf-8"><script>/);
		expect(wrappedHtmlAttr).toContain(`</head><body>${htmlAttrPayload}</body></html>`);
	});

	it("does not inject the client shim after body content when <head> appears in <body>", () => {
		const payload = '<div></div><head></head><img src="https://evil.example/leak">';
		const wrapped = wrapIframeHtml(payload);

		expect(wrapped).toMatch(/^<!DOCTYPE html><html><head><meta charset="utf-8"><script>/);
		expect(wrapped).toContain(`</head><body>${payload}</body></html>`);
	});

	it("does not inject inside HTML comments, <textarea>, or <header> tags", () => {
		for (const payload of [
			"<!-- <head> --><div>hello</div>",
			"<textarea><head></textarea>",
			"<header>Title</header>",
		]) {
			const wrapped = wrapIframeHtml(payload);
			expect(wrapped).toMatch(/^<!DOCTYPE html><html><head><meta charset="utf-8"><script>/);
			expect(wrapped).toContain(`</head><body>${payload}</body></html>`);
		}
	});

	it("injects into real prologue <head> and handles quote-containing attributes on <html>/<head>", () => {
		const commentedThenReal =
			"<!-- <head> -->\n<!DOCTYPE html>\n<html><head><title>x</title></head><body>ok</body></html>";
		const wrappedReal = wrapIframeHtml(commentedThenReal);
		expect(wrappedReal).toMatch(
			/^<!-- <head> -->\n<!DOCTYPE html>\n<html><head>\n<script>[\s\S]*<\/script><title>x<\/title><\/head><body>ok<\/body><\/html>$/,
		);

		const quotedHead = '<html data-x="<head>"><head data-y=">"><title>Q</title></head><body>ok</body></html>';
		const wrappedQuoted = wrapIframeHtml(quotedHead);
		expect(wrappedQuoted).toMatch(
			/^<html data-x="<head>"><head data-y=">">\n<script>[\s\S]*<\/script><title>Q<\/title><\/head><body>ok<\/body><\/html>$/,
		);

		const htmlWithoutHead = '<html data-x="<head>"><!-- <head> --><body>ok</body></html>';
		const wrappedNoHead = wrapIframeHtml(htmlWithoutHead);
		expect(wrappedNoHead).toMatch(
			/^<html data-x="<head>"><head><script>[\s\S]*<\/script><\/head><!-- <head> --><body>ok<\/body><\/html>$/,
		);
	});

	it("handles abrupt-closing HTML5 comments (<!--> and <!--->) without injecting inside <style>", () => {
		for (const payload of ["<!--><style>/* --><head> */</style>", "<!---><style>/* --><head> */</style>"]) {
			const wrapped = wrapIframeHtml(payload);
			expect(wrapped).toMatch(/^<!DOCTYPE html><html><head><meta charset="utf-8"><script>/);
			expect(wrapped).toContain(`</head><body>${payload}</body></html>`);
		}
	});

	it("ignores quotes inside unquoted attribute values on <head> so shim is injected right after <head>", () => {
		const stylePayload = '<head data-a=1"2><style>/* " > */</style></head>';
		const wrappedStyle = wrapIframeHtml(stylePayload);
		expect(wrappedStyle).toMatch(/^<head data-a=1"2>\n<script>[\s\S]*<\/script><style>\/\* " > \*\/<\/style><\/head>$/);

		const scriptPayload = '<head data-a=1"2><script>/* " */</script></head>';
		const wrappedScript = wrapIframeHtml(scriptPayload);
		expect(wrappedScript).toMatch(
			/^<head data-a=1"2>\n<script>[\s\S]*<\/script><script>\/\* " \*\/<\/script><\/head>$/,
		);
	});
});
