import { describe, expect, it } from "vitest";
import {
	BUILT_IN_EXTENSION_NAMES,
	BUILT_IN_EXTENSION_SETTINGS,
	evaluateEjs,
	generateIframeClientShim,
	IFRAME_RPC_ALLOWED_METHODS,
	IframeRpcHost,
	InMemoryTavernHost,
	isBuiltInExtensionInstalled,
	resolveBuiltInExtensionType,
	TAVERN_HELPER_VERSION,
	TavernHelper,
} from "../src/index.ts";

describe("Built-in JS-Slash-Runner & ST-Prompt-Template Compatibility Parity", () => {
	it("recognizes all canonical, path-prefixed, case-variant, and Chinese aliases via resolveBuiltInExtensionType", () => {
		const supportedAliases = [
			"JS-Slash-Runner",
			"third-party/JS-Slash-Runner",
			"scripts/extensions/third-party/JS-Slash-Runner",
			"extensions/js-slash-runner",
			"TavernHelper",
			"tavern-helper",
			"酒馆助手",
			"ST-Prompt-Template",
			"third-party/ST-Prompt-Template",
			"scripts/extensions/third-party/ST-Prompt-Template",
			"Prompt-Template",
			"SillyTavern-Prompt-Template",
			"提示词模板",
			"pi-sillytavern",
			"risu-compat",
		];

		for (const alias of supportedAliases) {
			expect(resolveBuiltInExtensionType(alias)).toBe("system");
			expect(isBuiltInExtensionInstalled(alias)).toBe(true);
		}

		expect(resolveBuiltInExtensionType("third-party/nonexistent-plugin")).toBeNull();
		expect(isBuiltInExtensionInstalled("third-party/nonexistent-plugin")).toBe(false);
		expect(resolveBuiltInExtensionType("")).toBeNull();
	});

	it("exposes getExtensionType, isInstalledExtension, and getTavernHelperVersion on TavernHelper and IframeRpcHost", async () => {
		const host = new InMemoryTavernHost();
		const helper = new TavernHelper(host);

		expect(helper.getExtensionType("third-party/JS-Slash-Runner")).toBe("system");
		expect(helper.getExtensionType("third-party/ST-Prompt-Template")).toBe("system");
		expect(helper.getExtensionType("scripts/extensions/third-party/JS-Slash-Runner")).toBe("system");
		expect(helper.getExtensionType("酒馆助手")).toBe("system");
		expect(helper.getExtensionType("提示词模板")).toBe("system");
		expect(helper.isInstalledExtension("third-party/JS-Slash-Runner")).toBe(true);
		expect(helper.isInstalledExtension("third-party/ST-Prompt-Template")).toBe(true);
		expect(helper.isInstalledExtension("third-party/unknown-ext")).toBe(false);
		expect(helper.getTavernHelperVersion()).toBe(TAVERN_HELPER_VERSION);

		expect(IFRAME_RPC_ALLOWED_METHODS).toContain("getTavernHelperVersion");

		const rpcHost = new IframeRpcHost(helper);
		const noopTarget = { postMessage() {} };
		const versionResp = await rpcHost.handleMessage(
			{
				__piStRpc: true,
				kind: "request",
				id: "rpc-ver-1",
				method: "getTavernHelperVersion",
				args: [],
			},
			noopTarget,
		);
		expect(versionResp?.error).toBeUndefined();
		expect(versionResp?.result).toBe(TAVERN_HELPER_VERSION);

		const installedResp = await rpcHost.handleMessage(
			{
				__piStRpc: true,
				kind: "request",
				id: "rpc-ext-1",
				method: "isInstalledExtension",
				args: ["third-party/JS-Slash-Runner"],
			},
			noopTarget,
		);
		expect(installedResp?.error).toBeUndefined();
		expect(installedResp?.result).toBe(true);
	});

	it("enriches EJS SillyTavern.getContext() with extensionNames, extensionSettings, and built-in extension globals", async () => {
		const result = await evaluateEjs(
			[
				"<%= SillyTavern.getContext().extensionNames.includes('third-party/JS-Slash-Runner') %>",
				"<%= SillyTavern.getContext().extensionNames.includes('third-party/ST-Prompt-Template') %>",
				"<%= SillyTavern.getContext().extensionSettings.prompt_template.enabled %>",
				"<%= SillyTavern.getContext().extensionSettings['JS-Slash-Runner'].enabled %>",
				"<%= isInstalledExtension('third-party/JS-Slash-Runner') %>",
				"<%= isInstalledExtension('提示词模板') %>",
				"<%= getExtensionType('third-party/ST-Prompt-Template') %>",
				"<%= getTavernHelperVersion() %>",
			].join("|"),
		);

		expect(result.output).toBe(`true|true|true|true|true|true|system|${TAVERN_HELPER_VERSION}`);
		expect(BUILT_IN_EXTENSION_NAMES).toContain("third-party/JS-Slash-Runner");
		expect(BUILT_IN_EXTENSION_NAMES).toContain("third-party/ST-Prompt-Template");
		expect(BUILT_IN_EXTENSION_SETTINGS.prompt_template.enabled).toBe(true);
	});

	it("includes window.SillyTavern.getContext() and getTavernHelperVersion global alias in iframe client shim", () => {
		const shim = generateIframeClientShim();
		expect(shim).toContain("getTavernHelperVersion");
		expect(shim).toContain("window.SillyTavern");
		expect(shim).toContain("third-party/JS-Slash-Runner");
		expect(shim).toContain("third-party/ST-Prompt-Template");
		expect(shim).toContain("extensionNames");
		expect(shim).toContain("extensionSettings");
	});
});
