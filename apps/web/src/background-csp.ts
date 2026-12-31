export const BACKGROUND_HTML_CSP_POLICY =
	"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob: https: http:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';";

/**
 * Parses untrusted `.risum` background HTML with the browser's HTML5 `DOMParser`,
 * removes `<base>` and any conflicting CSP `<meta>` tags, and prepends an
 * authoritative `<meta http-equiv="Content-Security-Policy">` as the very first
 * child of `<head>` so lexical-context tricks (`<style>`, quoted attributes,
 * comments, or post-body `<head>` tags) cannot bypass CSP injection.
 */
export function wrapBackgroundHtmlWithCsp(rawHtml: string): string {
	const doc = new DOMParser().parseFromString(rawHtml, "text/html");
	let root = doc.documentElement;
	if (!root) {
		root = doc.createElement("html");
		doc.append(root);
	}
	let head = doc.head;
	if (!head) {
		head = doc.createElement("head");
		root.prepend(head);
	}
	for (const baseEl of Array.from(doc.querySelectorAll("base"))) {
		baseEl.remove();
	}
	for (const metaEl of Array.from(doc.querySelectorAll("meta[http-equiv]"))) {
		if (metaEl.getAttribute("http-equiv")?.trim().toLowerCase() === "content-security-policy") {
			metaEl.remove();
		}
	}
	if (!head.querySelector("meta[charset]")) {
		const charsetMeta = doc.createElement("meta");
		charsetMeta.setAttribute("charset", "utf-8");
		head.prepend(charsetMeta);
	}
	const cspMeta = doc.createElement("meta");
	cspMeta.setAttribute("http-equiv", "Content-Security-Policy");
	cspMeta.setAttribute("content", BACKGROUND_HTML_CSP_POLICY);
	head.prepend(cspMeta);
	return `<!doctype html>${root.outerHTML}`;
}
