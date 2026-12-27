interface CharacterSummary {
	id: string;
	name: string;
	spec?: string;
	firstMes?: string;
}

interface PresetSummary {
	id: string;
	name: string;
}

interface LorebookSummary {
	id: string;
	name: string;
	entryCount?: number;
}

interface ChatSummary {
	id: string;
	characterId: string;
	presetId?: string;
	title?: string;
	updatedAt: number;
	messageCount?: number;
}

interface IframeBlockPayload {
	id: string;
	source: string;
	html: string;
	wrappedHtml: string;
	iframeOptions?: string;
}

interface RenderedMessage {
	id: string;
	role: "system" | "user" | "assistant";
	name?: string;
	content: string;
	displayContent?: string;
	reasoning?: string;
	swipes: Array<{ id: string; content: string; reasoning?: string }>;
	swipeId: number;
	iframeBlocks?: IframeBlockPayload[];
}

interface ChatDetail {
	id: string;
	characterId: string;
	presetId?: string;
	title?: string;
	messages: RenderedMessage[];
}

interface CacheMetaPayload {
	provider: string;
	model: string;
	tier0Tokens: number;
	tier1Tokens: number;
	tier2Tokens: number;
	totalEstimatedTokens: number;
	prefixHash: string;
	stablePrefixHash: string;
	tier0Preserved?: boolean;
	tier1PrefixPreserved?: boolean;
	expectedPrefixHitRatio?: number;
	warnings: string[];
}

interface UsagePayload {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	reasoningTokens?: number;
	cacheHitRate: number;
}

interface ProviderSettings {
	provider: "faux" | "gemini" | "deepseek";
	model: string;
	apiKey?: string;
	baseURL?: string;
	geminiExplicitCache: boolean;
}

interface CacheDiagnosticsResponse {
	turns: Array<{
		turn: number;
		provider: string;
		model: string;
		prefixHash: string;
		tier0Tokens: number;
		tier1Tokens: number;
		tier2Tokens: number;
		totalTokens: number;
		cacheReadTokens: number;
		cacheHitRate: number;
		tier0Preserved: boolean;
		warnings: string[];
	}>;
}

const state: {
	characters: CharacterSummary[];
	presets: PresetSummary[];
	lorebooks: LorebookSummary[];
	chats: ChatSummary[];
	activeCharacterId: string | null;
	activePresetId: string;
	activeChat: ChatDetail | null;
	settings: ProviderSettings;
	abortController: AbortController | null;
} = {
	characters: [],
	presets: [],
	lorebooks: [],
	chats: [],
	activeCharacterId: null,
	activePresetId: "",
	activeChat: null,
	settings: {
		provider: "faux",
		model: "faux-demo",
		geminiExplicitCache: true,
	},
	abortController: null,
};

function el<T extends HTMLElement>(id: string): T {
	const found = document.getElementById(id);
	if (!found) {
		throw new Error(`Missing required element #${id}`);
	}
	return found as T;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, {
		...init,
		headers: {
			"Content-Type": "application/json",
			...(init?.headers ?? {}),
		},
	});
	if (!res.ok) {
		const text = await res.text();
		throw new Error(text || `HTTP ${res.status}`);
	}
	return (await res.json()) as T;
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

const RISU_BUTTON_TAG_RE =
	/<button\s+type="button"\s+class="risu-trigger-btn"\s+data-risu-trigger="([^"]*)">([^<]*)<\/button>/g;
const RISU_ASSET_IMG_RE = /<img\s+src="(\/api\/assets\/[^"]*)"\s+alt="([^"]*)"\s+class="risu-asset-img"\s*\/>/g;
const MESSAGE_MUTATING_RPC_METHODS = new Set([
	"setChatMessages",
	"createChatMessages",
	"deleteChatMessages",
	"rotateChatMessages",
]);

function unescapeBasicEntities(text: string): string {
	return text
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");
}

function renderBasicMarkdown(text: string): string {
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

	let html = escapeHtml(tokenized)
		.replace(/```([\s\S]*?)```/g, "<pre><code>$1</code></pre>")
		.replace(/`([^`]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/\*([^*]+)\*/g, "<em>$1</em>");

	for (let i = 0; i < preservedTokens.length; i++) {
		html = html.replace(`\uE000RISU_TOKEN_${i}\uE001`, preservedTokens[i]);
	}
	return html;
}

function renderSidebar(): void {
	const charList = el<HTMLUListElement>("character-list");
	charList.innerHTML = "";
	for (const char of state.characters) {
		const li = document.createElement("li");
		li.className = `item-row${char.id === state.activeCharacterId ? " active" : ""}`;
		li.innerHTML = `<span class="item-name">${escapeHtml(char.name)}</span><button class="item-delete" title="Delete">✕</button>`;
		li.addEventListener("click", (ev) => {
			if ((ev.target as HTMLElement).classList.contains("item-delete")) return;
			state.activeCharacterId = char.id;
			renderSidebar();
		});
		const delBtn = li.querySelector(".item-delete") as HTMLButtonElement;
		delBtn.addEventListener("click", async (ev) => {
			ev.stopPropagation();
			await fetch(`/api/characters/${encodeURIComponent(char.id)}`, { method: "DELETE" });
			await refreshAll();
		});
		charList.appendChild(li);
	}

	const chatList = el<HTMLUListElement>("chat-list");
	chatList.innerHTML = "";
	for (const chat of state.chats) {
		const li = document.createElement("li");
		li.className = `item-row${state.activeChat?.id === chat.id ? " active" : ""}`;
		const label = chat.title || `Chat ${chat.id.slice(0, 8)}`;
		li.innerHTML = `<span class="item-name">${escapeHtml(label)}</span><button class="item-delete" title="Delete">✕</button>`;
		li.addEventListener("click", async (ev) => {
			if ((ev.target as HTMLElement).classList.contains("item-delete")) return;
			await openChat(chat.id);
		});
		const delBtn = li.querySelector(".item-delete") as HTMLButtonElement;
		delBtn.addEventListener("click", async (ev) => {
			ev.stopPropagation();
			await fetch(`/api/chats/${encodeURIComponent(chat.id)}`, { method: "DELETE" });
			if (state.activeChat?.id === chat.id) {
				state.activeChat = null;
			}
			await refreshAll();
		});
		chatList.appendChild(li);
	}

	const presetSelect = el<HTMLSelectElement>("preset-select");
	presetSelect.innerHTML = '<option value="">Default Preset</option>';
	for (const preset of state.presets) {
		const opt = document.createElement("option");
		opt.value = preset.id;
		opt.textContent = preset.name;
		if (preset.id === state.activePresetId) opt.selected = true;
		presetSelect.appendChild(opt);
	}

	const loreList = el<HTMLUListElement>("lorebook-list");
	loreList.innerHTML = "";
	for (const book of state.lorebooks) {
		const li = document.createElement("li");
		li.className = "item-row";
		const count = book.entryCount ?? 0;
		li.innerHTML = `<span class="item-name">${escapeHtml(book.name)}</span><span class="item-meta">${count}</span>`;
		loreList.appendChild(li);
	}
}

function buildMessageElement(msg: RenderedMessage, options: { isLastAssistant?: boolean } = {}): HTMLDivElement {
	const card = document.createElement("div");
	card.className = `message role-${msg.role}`;
	card.dataset.messageId = msg.id;

	const header = document.createElement("div");
	header.className = "message-header";

	const author = document.createElement("span");
	author.className = "message-author";
	author.textContent = msg.name || (msg.role === "user" ? "You" : msg.role === "assistant" ? "Assistant" : "System");
	header.appendChild(author);

	const actions = document.createElement("div");
	actions.className = "message-actions";

	if (msg.swipes && msg.swipes.length > 1) {
		const prevSwipe = document.createElement("button");
		prevSwipe.className = "msg-btn";
		prevSwipe.textContent = "◀";
		prevSwipe.title = "Previous swipe";
		prevSwipe.addEventListener("click", () => mutateMessage({ action: "swipe", messageId: msg.id, direction: -1 }));

		const swipeLabel = document.createElement("span");
		swipeLabel.className = "item-meta";
		swipeLabel.textContent = `${msg.swipeId + 1}/${msg.swipes.length}`;

		const nextSwipe = document.createElement("button");
		nextSwipe.className = "msg-btn";
		nextSwipe.textContent = "▶";
		nextSwipe.title = "Next swipe";
		nextSwipe.addEventListener("click", () => mutateMessage({ action: "swipe", messageId: msg.id, direction: 1 }));

		actions.append(prevSwipe, swipeLabel, nextSwipe);
	}

	if (options.isLastAssistant) {
		const regenBtn = document.createElement("button");
		regenBtn.className = "msg-btn regen-btn";
		regenBtn.textContent = "↻ Regenerate";
		regenBtn.title = "Generate a new swipe";
		regenBtn.addEventListener("click", () => {
			void regenerateLastAssistant(msg.id);
		});
		actions.appendChild(regenBtn);
	}

	const editBtn = document.createElement("button");
	editBtn.className = "msg-btn";
	editBtn.textContent = "Edit";
	editBtn.addEventListener("click", async () => {
		const next = window.prompt("Edit message content:", msg.content);
		if (next !== null && next !== msg.content) {
			await mutateMessage({ action: "edit", messageId: msg.id, content: next });
		}
	});

	const delBtn = document.createElement("button");
	delBtn.className = "msg-btn";
	delBtn.textContent = "Delete";
	delBtn.addEventListener("click", async () => {
		await mutateMessage({ action: "delete", messageId: msg.id });
	});

	actions.append(editBtn, delBtn);
	header.appendChild(actions);
	card.appendChild(header);

	if (msg.reasoning) {
		const details = document.createElement("details");
		details.className = "reasoning-block";
		const summary = document.createElement("summary");
		summary.textContent = "Thought Process";
		const content = document.createElement("div");
		content.className = "reasoning-content";
		content.textContent = msg.reasoning;
		details.append(summary, content);
		card.appendChild(details);
	}

	const body = document.createElement("div");
	body.className = "message-body";
	const displayText = (msg.displayContent ?? msg.content).replace(/<!--PI_ST_IFRAME:[^>]+-->/g, "").trim();
	body.innerHTML = renderBasicMarkdown(displayText);
	card.appendChild(body);

	if (msg.iframeBlocks && msg.iframeBlocks.length > 0) {
		for (const block of msg.iframeBlocks) {
			const iframe = document.createElement("iframe");
			iframe.className = "iframe-widget";
			iframe.setAttribute("sandbox", "allow-scripts");
			iframe.srcdoc = block.wrappedHtml;
			iframe.title = `Widget ${block.id}`;
			card.appendChild(iframe);
		}
	}

	return card;
}

function renderChat(): void {
	const titleEl = el<HTMLSpanElement>("active-chat-title");
	const container = el<HTMLDivElement>("messages-container");

	if (!state.activeChat) {
		titleEl.textContent = "No active chat";
		container.innerHTML = `
			<div class="empty-state">
				<h2>Welcome to pi-sillytavern</h2>
				<p>Drop a Character Card (<code>.png</code>, <code>.charx</code>, <code>.json</code>), RisuAI module (<code>.risum</code>), or Preset (<code>.risup</code>, <code>.json</code>) in the sidebar — or click <strong>+ New Chat</strong> to start immediately in offline demo mode.</p>
			</div>`;
		return;
	}

	titleEl.textContent = state.activeChat.title || `Chat ${state.activeChat.id.slice(0, 8)}`;
	container.innerHTML = "";

	let lastAssistantIndex = -1;
	for (let i = state.activeChat.messages.length - 1; i >= 0; i--) {
		if (state.activeChat.messages[i].role === "assistant") {
			lastAssistantIndex = i;
			break;
		}
	}

	for (let i = 0; i < state.activeChat.messages.length; i++) {
		const msg = state.activeChat.messages[i];
		container.appendChild(buildMessageElement(msg, { isLastAssistant: i === lastAssistantIndex }));
	}
	container.scrollTop = container.scrollHeight;
}

function updateHudFromMeta(meta: CacheMetaPayload, usage?: UsagePayload): void {
	el("hud-provider").textContent = meta.provider;
	el("hud-provider-pill").textContent = meta.provider;
	el("hud-model").textContent = meta.model;
	el("hud-prefix-hash").textContent = meta.prefixHash.slice(0, 12);

	const stableEl = el("hud-prefix-stable");
	if (meta.tier0Preserved === undefined) {
		stableEl.textContent = "Turn 1";
		stableEl.style.color = "var(--accent)";
	} else if (meta.tier0Preserved) {
		stableEl.textContent = "Stable ✓";
		stableEl.style.color = "var(--tier0)";
	} else {
		stableEl.textContent = "Broken ✕";
		stableEl.style.color = "var(--danger)";
	}

	const total = Math.max(1, meta.tier0Tokens + meta.tier1Tokens + meta.tier2Tokens);
	el<HTMLDivElement>("tier0-bar").style.width = `${(meta.tier0Tokens / total) * 100}%`;
	el<HTMLDivElement>("tier1-bar").style.width = `${(meta.tier1Tokens / total) * 100}%`;
	el<HTMLDivElement>("tier2-bar").style.width = `${(meta.tier2Tokens / total) * 100}%`;
	el("tier0-tokens").textContent = String(meta.tier0Tokens);
	el("tier1-tokens").textContent = String(meta.tier1Tokens);
	el("tier2-tokens").textContent = String(meta.tier2Tokens);

	const warnList = el<HTMLUListElement>("hud-warnings");
	warnList.innerHTML = "";
	if (!meta.warnings || meta.warnings.length === 0) {
		const li = document.createElement("li");
		li.className = "warning-ok";
		li.textContent = "No cache leaks detected";
		warnList.appendChild(li);
	} else {
		for (const warning of meta.warnings) {
			const li = document.createElement("li");
			li.className = "warning-item";
			li.textContent = warning;
			warnList.appendChild(li);
		}
	}

	if (usage) {
		updateHudUsage(usage);
	}
}

function updateHudUsage(usage: UsagePayload): void {
	const pct = Math.round(usage.cacheHitRate * 100);
	el("hud-hit-rate").textContent = `${pct}%`;
	el("hud-hit-badge").textContent = `Cache: ${pct}%`;
	el("hud-cached-tokens").textContent = `${usage.cacheReadTokens} / ${usage.inputTokens} prompt tokens cached`;
}

async function refreshDiagnostics(chatId: string): Promise<void> {
	try {
		const diag = await apiJson<CacheDiagnosticsResponse>(`/api/chats/${encodeURIComponent(chatId)}/cache-diagnostics`);
		const histList = el<HTMLUListElement>("hud-history");
		histList.innerHTML = "";
		for (const turn of diag.turns.slice(-8).reverse()) {
			const li = document.createElement("li");
			li.className = "history-item";
			li.innerHTML = `<span>T${turn.turn} · ${escapeHtml(turn.prefixHash.slice(0, 8))}</span><span>${Math.round(turn.cacheHitRate * 100)}%</span>`;
			histList.appendChild(li);
		}
		const latest = diag.turns[diag.turns.length - 1];
		if (latest) {
			updateHudFromMeta(
				{
					provider: latest.provider,
					model: latest.model,
					tier0Tokens: latest.tier0Tokens,
					tier1Tokens: latest.tier1Tokens,
					tier2Tokens: latest.tier2Tokens,
					totalEstimatedTokens: latest.totalTokens,
					prefixHash: latest.prefixHash,
					stablePrefixHash: latest.prefixHash,
					tier0Preserved: diag.turns.length > 1 ? latest.tier0Preserved : undefined,
					warnings: latest.warnings,
				},
				{
					inputTokens: latest.totalTokens,
					outputTokens: 0,
					cacheReadTokens: latest.cacheReadTokens,
					cacheWriteTokens: 0,
					totalTokens: latest.totalTokens,
					cacheHitRate: latest.cacheHitRate,
				},
			);
		}
	} catch {
		// Ignore diagnostics fetch failure on empty chats
	}
}

async function openChat(chatId: string): Promise<void> {
	const detail = await apiJson<ChatDetail>(`/api/chats/${encodeURIComponent(chatId)}`);
	state.activeChat = detail;
	state.activeCharacterId = detail.characterId;
	if (detail.presetId) {
		state.activePresetId = detail.presetId;
	}
	renderSidebar();
	renderChat();
	await refreshDiagnostics(chatId);
}

async function refreshAll(): Promise<void> {
	const [chars, presets, lorebooks, chats, settings] = await Promise.all([
		apiJson<{ characters: CharacterSummary[] }>("/api/characters"),
		apiJson<{ presets: PresetSummary[] }>("/api/presets"),
		apiJson<{ lorebooks: LorebookSummary[] }>("/api/lorebooks"),
		apiJson<{ chats: ChatSummary[] }>("/api/chats"),
		apiJson<ProviderSettings>("/api/settings"),
	]);
	state.characters = chars.characters;
	state.presets = presets.presets;
	state.lorebooks = lorebooks.lorebooks;
	state.chats = chats.chats;
	state.settings = settings;

	if (!state.activeCharacterId && state.characters.length > 0) {
		state.activeCharacterId = state.characters[0].id;
	}

	el("hud-provider").textContent = settings.provider;
	el("hud-provider-pill").textContent = settings.provider;
	el("hud-model").textContent = settings.model;

	renderSidebar();
	if (state.activeChat) {
		const exists = state.chats.some((c) => c.id === state.activeChat?.id);
		if (exists) {
			await openChat(state.activeChat.id);
		} else {
			state.activeChat = null;
			renderChat();
		}
	} else if (state.chats.length > 0) {
		await openChat(state.chats[0].id);
	} else {
		renderChat();
	}
}

async function createNewChat(): Promise<void> {
	const res = await apiJson<ChatDetail>("/api/chats", {
		method: "POST",
		body: JSON.stringify({
			characterId: state.activeCharacterId ?? undefined,
			presetId: state.activePresetId || undefined,
		}),
	});
	state.activeChat = res;
	await refreshAll();
	await openChat(res.id);
}

async function mutateMessage(payload: Record<string, unknown>): Promise<void> {
	if (!state.activeChat) return;
	const updated = await apiJson<ChatDetail & { slashResult?: string }>(
		`/api/chats/${encodeURIComponent(state.activeChat.id)}/messages`,
		{
			method: "POST",
			body: JSON.stringify(payload),
		},
	);
	state.activeChat = updated;
	renderChat();
}

async function runManualTrigger(triggerData: string, buttonEl?: HTMLButtonElement): Promise<void> {
	if (!state.activeChat) return;
	const chatId = state.activeChat.id;
	if (buttonEl) {
		buttonEl.disabled = true;
	}
	try {
		const res = await apiJson<{ chat: ChatDetail }>(`/api/chats/${encodeURIComponent(chatId)}/trigger`, {
			method: "POST",
			body: JSON.stringify({
				mode: "manual",
				data: triggerData,
				triggerData,
			}),
		});
		state.activeChat = res.chat;
		renderChat();
		await refreshDiagnostics(chatId);
	} catch (error) {
		console.error("Manual trigger failed:", error);
	} finally {
		if (buttonEl) {
			buttonEl.disabled = false;
		}
	}
}

async function streamGeneration(
	chatId: string,
	payload: Record<string, unknown>,
	targetCard: HTMLDivElement,
): Promise<void> {
	const container = el<HTMLDivElement>("messages-container");
	let reasoningDetails = targetCard.querySelector(".reasoning-block") as HTMLDetailsElement | null;
	if (!reasoningDetails) {
		reasoningDetails = document.createElement("details");
		reasoningDetails.className = "reasoning-block hidden";
		reasoningDetails.innerHTML = '<summary>Thought Process</summary><div class="reasoning-content"></div>';
		const bodyEl = targetCard.querySelector(".message-body");
		if (bodyEl) {
			targetCard.insertBefore(reasoningDetails, bodyEl);
		} else {
			targetCard.appendChild(reasoningDetails);
		}
	}
	const reasoningBody = reasoningDetails.querySelector(".reasoning-content") as HTMLDivElement;
	const textBody = targetCard.querySelector(".message-body") as HTMLDivElement;

	const abortController = new AbortController();
	state.abortController = abortController;
	el("stop-btn").classList.remove("hidden");
	el("send-btn").setAttribute("disabled", "true");
	el("hud-status-dot").className = "status-dot status-streaming";

	let streamedText = "";
	let streamedReasoning = "";
	textBody.innerHTML = "";
	reasoningBody.textContent = "";
	reasoningDetails.classList.add("hidden");

	try {
		const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: abortController.signal,
		});

		if (!response.ok || !response.body) {
			throw new Error(`Generation failed: HTTP ${response.status}`);
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";

		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			let sepIdx = buffer.indexOf("\n\n");
			while (sepIdx !== -1) {
				const frame = buffer.slice(0, sepIdx);
				buffer = buffer.slice(sepIdx + 2);
				sepIdx = buffer.indexOf("\n\n");

				let eventType = "message";
				const dataLines: string[] = [];
				for (const line of frame.split("\n")) {
					if (line.startsWith("event:")) {
						eventType = line.slice(6).trim();
					} else if (line.startsWith("data:")) {
						dataLines.push(line.slice(5).trim());
					}
				}
				if (dataLines.length === 0) continue;
				const parsed = JSON.parse(dataLines.join("\n")) as Record<string, any>;

				if (eventType === "meta") {
					updateHudFromMeta(parsed as CacheMetaPayload);
				} else if (eventType === "thinking") {
					streamedReasoning += String(parsed.text ?? "");
					reasoningDetails.classList.remove("hidden");
					reasoningBody.textContent = streamedReasoning;
					container.scrollTop = container.scrollHeight;
				} else if (eventType === "token") {
					streamedText += String(parsed.text ?? "");
					textBody.innerHTML = renderBasicMarkdown(streamedText);
					container.scrollTop = container.scrollHeight;
				} else if (eventType === "usage") {
					updateHudUsage(parsed as UsagePayload);
				} else if (eventType === "error") {
					textBody.textContent = `Error: ${String(parsed.message ?? "Unknown error")}`;
				}
			}
		}
	} catch (error) {
		if ((error as Error).name !== "AbortError") {
			textBody.textContent = `Error: ${(error as Error).message}`;
		}
	} finally {
		state.abortController = null;
		el("stop-btn").classList.add("hidden");
		el("send-btn").removeAttribute("disabled");
		el("hud-status-dot").className = "status-dot status-idle";
		await openChat(chatId);
	}
}

async function regenerateLastAssistant(messageId: string): Promise<void> {
	if (!state.activeChat || state.abortController) return;
	const chatId = state.activeChat.id;
	const container = el<HTMLDivElement>("messages-container");
	let targetCard = container.querySelector(
		`.message[data-message-id="${CSS.escape(messageId)}"]`,
	) as HTMLDivElement | null;
	if (!targetCard) {
		targetCard = document.createElement("div");
		targetCard.className = "message role-assistant";
		targetCard.innerHTML = `
			<div class="message-header"><span class="message-author">Assistant</span></div>
			<details class="reasoning-block hidden"><summary>Thought Process</summary><div class="reasoning-content"></div></details>
			<div class="message-body"></div>
		`;
		container.appendChild(targetCard);
	}
	await streamGeneration(
		chatId,
		{
			regenerate: true,
			swipeMessageId: messageId,
			presetId: state.activePresetId || undefined,
		},
		targetCard,
	);
}

async function sendPrompt(inputText: string): Promise<void> {
	const trimmed = inputText.trim();
	if (!trimmed) return;

	if (!state.activeChat) {
		await createNewChat();
	}
	if (!state.activeChat) return;

	// Slash command path
	if (trimmed.startsWith("/")) {
		await mutateMessage({ action: "slash", command: trimmed });
		return;
	}

	const chatId = state.activeChat.id;
	const container = el<HTMLDivElement>("messages-container");

	// Optimistically append user message & streaming assistant placeholder
	const optimisticUser: RenderedMessage = {
		id: `pending-user-${Date.now()}`,
		role: "user",
		name: "You",
		content: trimmed,
		swipes: [],
		swipeId: 0,
	};
	container.appendChild(buildMessageElement(optimisticUser));

	const assistantCard = document.createElement("div");
	assistantCard.className = "message role-assistant";
	assistantCard.innerHTML = `
		<div class="message-header"><span class="message-author">Assistant</span></div>
		<details class="reasoning-block hidden"><summary>Thought Process</summary><div class="reasoning-content"></div></details>
		<div class="message-body"></div>
	`;
	container.appendChild(assistantCard);
	container.scrollTop = container.scrollHeight;

	await streamGeneration(
		chatId,
		{
			userInput: trimmed,
			presetId: state.activePresetId || undefined,
		},
		assistantCard,
	);
}

async function importFiles(files: FileList | File[]): Promise<void> {
	const statusEl = el("import-status");
	statusEl.className = "import-status";
	statusEl.textContent = "Importing...";

	const imported: string[] = [];
	try {
		for (const file of Array.from(files)) {
			const buf = await file.arrayBuffer();
			const res = await fetch("/api/import", {
				method: "POST",
				headers: {
					"Content-Type": "application/octet-stream",
					"X-Filename": file.name,
				},
				body: buf,
			});
			if (!res.ok) {
				throw new Error(await res.text());
			}
			const result = (await res.json()) as { kind: string; name?: string };
			imported.push(`${result.kind}: ${result.name ?? file.name}`);
		}
		statusEl.textContent = `Imported ${imported.join(", ")}`;
		await refreshAll();
	} catch (error) {
		statusEl.className = "import-status error";
		statusEl.textContent = `Import failed: ${(error as Error).message}`;
	}
}

function setupIframeRpcRelay(): void {
	window.addEventListener("message", async (event: MessageEvent) => {
		const data = event.data as Record<string, unknown> | null;
		if (data?.__piStRpc !== true || (data.kind !== undefined && data.kind !== "request")) {
			return;
		}
		const source = event.source as Window | null;
		if (!source || !state.activeChat) return;

		try {
			const activeChatId = state.activeChat.id;
			const response = await apiJson<Record<string, unknown>>(`/api/chats/${encodeURIComponent(activeChatId)}/rpc`, {
				method: "POST",
				body: JSON.stringify(data),
			});
			source.postMessage(response, "*");
			if (
				!response.error &&
				typeof data.method === "string" &&
				MESSAGE_MUTATING_RPC_METHODS.has(data.method) &&
				state.activeChat?.id === activeChatId
			) {
				await openChat(activeChatId);
			}
		} catch (error) {
			source.postMessage(
				{
					__piStRpc: true,
					kind: "response",
					id: data.id,
					error: { message: (error as Error).message },
				},
				"*",
			);
		}
	});
}

function setupEvents(): void {
	el("toggle-sidebar-btn").addEventListener("click", () => {
		el("sidebar").classList.toggle("collapsed");
	});
	el("toggle-hud-btn").addEventListener("click", () => {
		el("cache-hud").classList.toggle("collapsed");
	});
	el("new-chat-btn").addEventListener("click", () => {
		void createNewChat();
	});
	el("messages-container").addEventListener("click", (ev) => {
		const target = (ev.target as HTMLElement | null)?.closest(".risu-trigger-btn") as HTMLButtonElement | null;
		if (!target || !state.activeChat) return;
		const triggerData = target.dataset.risuTrigger ?? "";
		void runManualTrigger(triggerData, target);
	});
	el<HTMLSelectElement>("preset-select").addEventListener("change", (ev) => {
		state.activePresetId = (ev.target as HTMLSelectElement).value;
	});

	// Drag-and-drop importer
	const dropzone = el("import-dropzone");
	const fileInput = el<HTMLInputElement>("import-file-input");
	el("import-browse-btn").addEventListener("click", () => fileInput.click());
	fileInput.addEventListener("change", () => {
		if (fileInput.files && fileInput.files.length > 0) {
			void importFiles(fileInput.files);
			fileInput.value = "";
		}
	});
	dropzone.addEventListener("dragover", (ev) => {
		ev.preventDefault();
		dropzone.classList.add("drag-over");
	});
	dropzone.addEventListener("dragleave", () => {
		dropzone.classList.remove("drag-over");
	});
	dropzone.addEventListener("drop", (ev) => {
		ev.preventDefault();
		dropzone.classList.remove("drag-over");
		if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
			void importFiles(ev.dataTransfer.files);
		}
	});

	// Composer
	const composerInput = el<HTMLTextAreaElement>("composer-input");
	el<HTMLFormElement>("composer-form").addEventListener("submit", (ev) => {
		ev.preventDefault();
		const text = composerInput.value;
		composerInput.value = "";
		void sendPrompt(text);
	});
	composerInput.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter" && !ev.shiftKey) {
			ev.preventDefault();
			const text = composerInput.value;
			composerInput.value = "";
			void sendPrompt(text);
		}
	});
	el("stop-btn").addEventListener("click", () => {
		state.abortController?.abort();
	});

	// Settings modal
	const modal = el("settings-modal");
	const openSettings = () => {
		el<HTMLSelectElement>("setting-provider").value = state.settings.provider;
		el<HTMLInputElement>("setting-model").value = state.settings.model;
		el<HTMLInputElement>("setting-api-key").value = "";
		el<HTMLInputElement>("setting-base-url").value = state.settings.baseURL ?? "";
		el<HTMLInputElement>("setting-gemini-explicit").checked = state.settings.geminiExplicitCache;
		modal.classList.remove("hidden");
	};
	const closeSettings = () => modal.classList.add("hidden");

	el("open-settings-btn").addEventListener("click", openSettings);
	el("close-settings-btn").addEventListener("click", closeSettings);
	el("cancel-settings-btn").addEventListener("click", closeSettings);
	el("settings-backdrop").addEventListener("click", closeSettings);

	el<HTMLFormElement>("settings-form").addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const provider = el<HTMLSelectElement>("setting-provider").value as ProviderSettings["provider"];
		const model = el<HTMLInputElement>("setting-model").value.trim();
		const apiKey = el<HTMLInputElement>("setting-api-key").value.trim();
		const baseURL = el<HTMLInputElement>("setting-base-url").value.trim();
		const geminiExplicitCache = el<HTMLInputElement>("setting-gemini-explicit").checked;

		const payload: Record<string, unknown> = {
			provider,
			model:
				model || (provider === "gemini" ? "gemini-2.5-flash" : provider === "deepseek" ? "deepseek-chat" : "faux-demo"),
			geminiExplicitCache,
		};
		if (apiKey) payload.apiKey = apiKey;
		if (baseURL) payload.baseURL = baseURL;

		state.settings = await apiJson<ProviderSettings>("/api/settings", {
			method: "POST",
			body: JSON.stringify(payload),
		});
		el("hud-provider").textContent = state.settings.provider;
		el("hud-provider-pill").textContent = state.settings.provider;
		el("hud-model").textContent = state.settings.model;
		closeSettings();
	});
}

setupEvents();
setupIframeRpcRelay();
void refreshAll();
