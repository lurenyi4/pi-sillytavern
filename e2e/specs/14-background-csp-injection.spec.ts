import { expect, test } from "../fixtures/app-fixture.ts";

test.describe("wrapBackgroundHtmlWithCsp DOMParser CSP injection", () => {
	test("places CSP <meta> as first child of <head> for lexical-context bypass payloads and enforces CSP in iframe", async ({
		page,
		appServer,
		workspace: _workspace,
	}) => {
		const payloads: Array<{ name: string; html: string }> = [
			{
				name: "style raw-text <head>",
				html: '<style>/* <head> */</style><img src="https://evil.example/leak">',
			},
			{
				name: "quoted attribute <head>",
				html: '<div data-x="<head>"></div><img src="https://evil.example/leak">',
			},
			{
				name: "post-body <head>",
				html: '<div></div><head></head><img src="https://evil.example/leak">',
			},
			{
				name: "html comment <head>",
				html: "<!-- <head> --><div>bg</div>",
			},
			{
				name: "commented then real <head>",
				html: "<!-- <head> --><html><head><title>x</title></head><body>ok</body></html>",
			},
			{
				name: "conflicting <base> and CSP <meta>",
				html: '<head><base href="https://evil.example/"><meta http-equiv="Content-Security-Policy" content="default-src *"><title>t</title></head><body>ok</body>',
			},
			{
				name: "plain fragment",
				html: '<div class="bg">plain fragment</div>',
			},
		];

		const results = await page.evaluate(async (cases) => {
			// Dynamic browser ES module import served by apps/server from apps/web/dist/background-csp.js
			const mod = (await import("/background-csp.js" as string)) as {
				BACKGROUND_HTML_CSP_POLICY: string;
				wrapBackgroundHtmlWithCsp: (rawHtml: string) => string;
			};

			return cases.map(({ name, html }) => {
				const wrapped = mod.wrapBackgroundHtmlWithCsp(html);
				const parsed = new DOMParser().parseFromString(wrapped, "text/html");
				const firstHeadChild = parsed.head?.firstChild as Element | null;
				const firstHeadElement = parsed.head?.firstElementChild;
				const allCspMetas = Array.from(parsed.querySelectorAll("meta[http-equiv]")).filter(
					(el) => el.getAttribute("http-equiv")?.trim().toLowerCase() === "content-security-policy",
				);
				const styleText = Array.from(parsed.querySelectorAll("style"))
					.map((el) => el.textContent ?? "")
					.join("\n");

				return {
					name,
					startsWithDoctype: wrapped.toLowerCase().startsWith("<!doctype html>"),
					firstChildIsCspMeta:
						firstHeadChild?.nodeType === Node.ELEMENT_NODE &&
						firstHeadChild.tagName === "META" &&
						firstHeadChild.getAttribute("http-equiv") === "Content-Security-Policy",
					firstElementMatchesPolicy: firstHeadElement?.getAttribute("content") === mod.BACKGROUND_HTML_CSP_POLICY,
					cspMetaCount: allCspMetas.length,
					cspMetaInBodyCount: parsed.body?.querySelectorAll("meta[http-equiv]").length ?? 0,
					baseCount: parsed.querySelectorAll("base").length,
					styleContainsCspMeta: styleText.includes("Content-Security-Policy"),
				};
			});
		}, payloads);

		for (const res of results) {
			expect(res.startsWithDoctype, `${res.name}: startsWithDoctype`).toBe(true);
			expect(res.firstChildIsCspMeta, `${res.name}: firstChildIsCspMeta`).toBe(true);
			expect(res.firstElementMatchesPolicy, `${res.name}: firstElementMatchesPolicy`).toBe(true);
			expect(res.cspMetaCount, `${res.name}: cspMetaCount`).toBe(1);
			expect(res.cspMetaInBodyCount, `${res.name}: cspMetaInBodyCount`).toBe(0);
			expect(res.baseCount, `${res.name}: baseCount`).toBe(0);
			expect(res.styleContainsCspMeta, `${res.name}: styleContainsCspMeta`).toBe(false);
		}

		// Verify live Chromium enforcement: connect-src 'none' blocks fetch() even when payload tries <style>/* <head> */</style>
		const fetchBlocked = await page.evaluate(async (healthUrl) => {
			const mod = (await import("/background-csp.js" as string)) as {
				wrapBackgroundHtmlWithCsp: (rawHtml: string) => string;
			};
			const adversarialHtml = `<style>/* <head> */</style><script>
				fetch(${JSON.stringify(healthUrl)})
					.then(() => parent.postMessage({ __cspProbe: "allowed" }, "*"))
					.catch((err) => parent.postMessage({ __cspProbe: "blocked", err: String(err) }, "*"));
			</script>`;

			return await new Promise<{ status: string; err?: string }>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Timed out waiting for CSP probe")), 5000);
				const onMsg = (ev: MessageEvent): void => {
					if (ev.data && typeof ev.data === "object" && "__cspProbe" in ev.data) {
						clearTimeout(timer);
						window.removeEventListener("message", onMsg);
						iframe.remove();
						resolve({ status: String(ev.data.__cspProbe), err: ev.data.err ? String(ev.data.err) : undefined });
					}
				};
				window.addEventListener("message", onMsg);
				const iframe = document.createElement("iframe");
				iframe.setAttribute("sandbox", "allow-scripts");
				iframe.srcdoc = mod.wrapBackgroundHtmlWithCsp(adversarialHtml);
				document.body.appendChild(iframe);
			});
		}, `${appServer.baseUrl}/api/health`);

		expect(fetchBlocked.status).toBe("blocked");
	});
});
