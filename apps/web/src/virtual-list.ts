export interface VirtualItem {
	id: string;
}

export interface VirtualListOptions<T extends VirtualItem> {
	container: HTMLElement;
	estimatedItemHeight?: number;
	overscan?: number;
	/** Minimum item count before windowing kicks in (keeps small chats simple while bounding long sessions). */
	virtualizeThreshold?: number;
	renderItem: (item: T, index: number) => HTMLElement;
	onItemMounted?: (el: HTMLElement, item: T, index: number) => void;
	onBeforeUnmount?: () => void;
	onScrollStateChange?: (isAtBottom: boolean) => void;
}

/**
 * Clean-room virtualized/windowed list renderer for ultra-long chat sessions.
 * Measures mounted item heights dynamically, maintains an overscan buffer,
 * keeps DOM node count bounded at 60fps, and tracks bottom-lock state for streaming.
 */
export class VirtualMessageList<T extends VirtualItem> {
	private readonly container: HTMLElement;
	private readonly estimatedHeight: number;
	private readonly overscan: number;
	private readonly threshold: number;
	private readonly renderItem: (item: T, index: number) => HTMLElement;
	private readonly onItemMounted?: (el: HTMLElement, item: T, index: number) => void;
	private readonly onBeforeUnmount?: () => void;
	private readonly onScrollStateChange?: (isAtBottom: boolean) => void;

	private items: T[] = [];
	private readonly heightCache = new Map<string, number>();
	private sessionKey: string | null = null;
	private topSpacer: HTMLDivElement | null = null;
	private itemsHost: HTMLDivElement | null = null;
	private bottomSpacer: HTMLDivElement | null = null;
	private renderedStart = -1;
	private renderedEnd = -1;
	private rafId: number | null = null;
	private active = false;
	private lastAtBottom = true;
	private lastWidth = 0;
	private resizeObserver: ResizeObserver | null = null;
	private highlightedId: string | null = null;
	private highlightTimer: number | null = null;

	constructor(options: VirtualListOptions<T>) {
		this.container = options.container;
		this.estimatedHeight = options.estimatedItemHeight ?? 118;
		this.overscan = options.overscan ?? 6;
		this.threshold = options.virtualizeThreshold ?? 30;
		this.renderItem = options.renderItem;
		this.onItemMounted = options.onItemMounted;
		this.onBeforeUnmount = options.onBeforeUnmount;
		this.onScrollStateChange = options.onScrollStateChange;

		this.container.addEventListener("scroll", this.handleScroll, { passive: true });
		this.lastWidth = this.container.clientWidth;
		if (typeof ResizeObserver !== "undefined") {
			this.resizeObserver = new ResizeObserver(() => {
				const nextWidth = this.container.clientWidth;
				if (nextWidth > 0 && nextWidth !== this.lastWidth) {
					this.lastWidth = nextWidth;
					this.heightCache.clear();
					if (this.active && this.items.length >= this.threshold) {
						this.renderVisibleWindow(true);
					}
				}
			});
			this.resizeObserver.observe(this.container);
		}
	}

	private readonly handleScroll = (): void => {
		const atBottom = this.isNearBottom();
		if (atBottom !== this.lastAtBottom) {
			this.lastAtBottom = atBottom;
			this.onScrollStateChange?.(atBottom);
		}
		if (!this.active) return;
		if (this.rafId !== null) return;
		this.rafId = window.requestAnimationFrame(() => {
			this.rafId = null;
			this.renderVisibleWindow(false);
		});
	};

	isNearBottom(thresholdPx = 72): boolean {
		const remaining = this.container.scrollHeight - (this.container.scrollTop + this.container.clientHeight);
		return remaining <= thresholdPx;
	}

	invalidateHeight(id?: string): void {
		if (id) {
			this.heightCache.delete(id);
		} else {
			this.heightCache.clear();
		}
	}

	getMountedElement(id: string): HTMLElement | null {
		return this.container.querySelector<HTMLElement>(`.message[data-message-id="${CSS.escape(id)}"]`);
	}

	remeasureItem(id: string): void {
		const el = this.getMountedElement(id);
		if (el) {
			this.measureElement(id, el);
		}
	}

	clear(): void {
		this.items = [];
		this.heightCache.clear();
		this.sessionKey = null;
		this.active = false;
		this.renderedStart = -1;
		this.renderedEnd = -1;
		this.topSpacer = null;
		this.itemsHost = null;
		this.bottomSpacer = null;
		this.highlightedId = null;
		if (this.highlightTimer !== null) {
			window.clearTimeout(this.highlightTimer);
			this.highlightTimer = null;
		}
		if (this.rafId !== null) {
			window.cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
	}

	get isVirtualized(): boolean {
		return this.active && this.items.length >= this.threshold;
	}

	get totalCount(): number {
		return this.items.length;
	}

	setItems(
		items: T[],
		options: { preserveScroll?: boolean; scrollToBottom?: boolean; sessionKey?: string; resetHeights?: boolean } = {},
	): void {
		if (this.rafId !== null) {
			window.cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		const prevScrollTop = this.container.scrollTop;
		if (options.resetHeights || (options.sessionKey !== undefined && options.sessionKey !== this.sessionKey)) {
			this.heightCache.clear();
		}
		if (options.sessionKey !== undefined) {
			this.sessionKey = options.sessionKey;
		}
		if (this.heightCache.size > 0) {
			const liveIds = new Set(items.map((item) => item.id));
			for (const cachedId of this.heightCache.keys()) {
				if (!liveIds.has(cachedId)) {
					this.heightCache.delete(cachedId);
				}
			}
		}

		this.items = items;
		this.active = true;
		this.renderedStart = -1;
		this.renderedEnd = -1;

		this.onBeforeUnmount?.();
		this.container.innerHTML = "";

		if (items.length < this.threshold) {
			this.topSpacer = null;
			this.itemsHost = null;
			this.bottomSpacer = null;
			// Direct render for short chats
			const frag = document.createDocumentFragment();
			const mounted: Array<{ el: HTMLElement; item: T; index: number }> = [];
			for (let i = 0; i < items.length; i++) {
				const node = this.renderItem(items[i], i);
				if (this.highlightedId && items[i].id === this.highlightedId) {
					node.classList.add("message-highlight");
				}
				frag.appendChild(node);
				mounted.push({ el: node, item: items[i], index: i });
			}
			this.container.appendChild(frag);
			for (const entry of mounted) {
				this.onItemMounted?.(entry.el, entry.item, entry.index);
				this.measureElement(entry.item.id, entry.el);
			}
		} else {
			// Windowed virtualized render for long sessions
			this.topSpacer = document.createElement("div");
			this.topSpacer.className = "virtual-spacer virtual-spacer-top";
			this.topSpacer.setAttribute("aria-hidden", "true");

			this.itemsHost = document.createElement("div");
			this.itemsHost.className = "virtual-items-host";

			this.bottomSpacer = document.createElement("div");
			this.bottomSpacer.className = "virtual-spacer virtual-spacer-bottom";
			this.bottomSpacer.setAttribute("aria-hidden", "true");

			this.container.append(this.topSpacer, this.itemsHost, this.bottomSpacer);

			const totalEst = this.getTotalEstimatedHeight();
			const viewportHeight = this.container.clientHeight || 600;
			let targetScrollTop: number | undefined;
			if (options.scrollToBottom) {
				// Position near bottom before computing initial window (use bottom viewport top edge so a full viewport renders)
				this.topSpacer.style.height = `${totalEst}px`;
				const bottomViewportTop = Math.max(0, totalEst - viewportHeight);
				this.container.scrollTop = bottomViewportTop;
				targetScrollTop = bottomViewportTop;
			} else if (options.preserveScroll) {
				// Reserve total height before restoring scrollTop so browser does not clamp scrollTop to 0
				this.topSpacer.style.height = `${totalEst}px`;
				const clampedTarget = Math.max(0, Math.min(prevScrollTop, totalEst));
				this.container.scrollTop = clampedTarget;
				targetScrollTop = clampedTarget;
			}
			this.renderVisibleWindow(true, targetScrollTop);
		}

		if (options.scrollToBottom) {
			this.container.scrollTop = this.container.scrollHeight;
			this.lastAtBottom = true;
			this.onScrollStateChange?.(true);
		} else if (options.preserveScroll) {
			this.container.scrollTop = prevScrollTop;
			const atBottom = this.isNearBottom();
			this.lastAtBottom = atBottom;
			this.onScrollStateChange?.(atBottom);
		}
	}

	scrollToBottom(smooth = false): void {
		if (this.items.length >= this.threshold && this.topSpacer) {
			const totalEst = this.getTotalEstimatedHeight();
			this.container.scrollTop = totalEst;
			this.renderVisibleWindow(true);
		}
		if (smooth && typeof this.container.scrollTo === "function") {
			this.container.scrollTo({ top: this.container.scrollHeight, behavior: "smooth" });
		} else {
			this.container.scrollTop = this.container.scrollHeight;
		}
		this.lastAtBottom = true;
		this.onScrollStateChange?.(true);
	}

	scrollToMessage(messageId: string): HTMLElement | null {
		const idx = this.items.findIndex((item) => item.id === messageId);
		if (idx < 0) return null;

		if (this.highlightTimer !== null) {
			window.clearTimeout(this.highlightTimer);
			this.highlightTimer = null;
		}
		if (this.highlightedId && this.highlightedId !== messageId) {
			this.getMountedElement(this.highlightedId)?.classList.remove("message-highlight");
		}
		this.highlightedId = messageId;

		if (this.items.length >= this.threshold) {
			const offset = this.getOffsetForIndex(idx);
			const targetTop = Math.max(0, offset - 40);
			this.container.scrollTop = targetTop;
			this.renderVisibleWindow(true, targetTop);
		}
		const target = this.getMountedElement(messageId);
		if (target) {
			target.scrollIntoView({ block: "center", behavior: "smooth" });
			target.classList.add("message-highlight");
		}
		this.highlightTimer = window.setTimeout(() => {
			if (this.highlightedId === messageId) {
				this.highlightedId = null;
			}
			this.highlightTimer = null;
			this.getMountedElement(messageId)?.classList.remove("message-highlight");
		}, 2000);
		return target;
	}

	private getItemHeight(item: T): number {
		return this.heightCache.get(item.id) ?? this.estimatedHeight;
	}

	private measureElement(id: string, node: HTMLElement): void {
		const rectHeight = node.getBoundingClientRect().height;
		if (rectHeight > 0) {
			// Include flex gap (14px)
			this.heightCache.set(id, Math.ceil(rectHeight) + 14);
		}
	}

	private getTotalEstimatedHeight(): number {
		let sum = 0;
		for (const item of this.items) {
			sum += this.getItemHeight(item);
		}
		return sum;
	}

	private getOffsetForIndex(index: number): number {
		let sum = 0;
		for (let i = 0; i < index && i < this.items.length; i++) {
			sum += this.getItemHeight(this.items[i]);
		}
		return sum;
	}

	private renderVisibleWindow(force: boolean, explicitScrollTop?: number): void {
		if (
			!this.active ||
			this.items.length < this.threshold ||
			!this.topSpacer ||
			!this.itemsHost ||
			!this.bottomSpacer
		) {
			return;
		}

		const scrollTop = explicitScrollTop ?? this.container.scrollTop;
		const viewportHeight = this.container.clientHeight || 600;
		const viewBottom = scrollTop + viewportHeight;

		let acc = 0;
		let startIdx = 0;
		while (startIdx < this.items.length) {
			const h = this.getItemHeight(this.items[startIdx]);
			if (acc + h >= scrollTop) break;
			acc += h;
			startIdx++;
		}

		let endIdx = startIdx;
		let endAcc = acc;
		while (endIdx < this.items.length && endAcc < viewBottom) {
			endAcc += this.getItemHeight(this.items[endIdx]);
			endIdx++;
		}

		const windowStart = Math.max(0, startIdx - this.overscan);
		const windowEnd = Math.min(this.items.length, endIdx + this.overscan);

		if (!force && windowStart === this.renderedStart && windowEnd === this.renderedEnd) {
			return;
		}

		const topHeight = this.getOffsetForIndex(windowStart);
		let bottomHeight = 0;
		for (let i = windowEnd; i < this.items.length; i++) {
			bottomHeight += this.getItemHeight(this.items[i]);
		}

		this.onBeforeUnmount?.();
		this.itemsHost.innerHTML = "";
		this.topSpacer.style.height = `${topHeight}px`;
		this.bottomSpacer.style.height = `${bottomHeight}px`;

		const frag = document.createDocumentFragment();
		const mounted: Array<{ el: HTMLElement; item: T; index: number }> = [];
		for (let i = windowStart; i < windowEnd; i++) {
			const item = this.items[i];
			const node = this.renderItem(item, i);
			if (this.highlightedId && item.id === this.highlightedId) {
				node.classList.add("message-highlight");
			}
			frag.appendChild(node);
			mounted.push({ el: node, item, index: i });
		}
		this.itemsHost.appendChild(frag);
		for (const entry of mounted) {
			this.onItemMounted?.(entry.el, entry.item, entry.index);
			this.measureElement(entry.item.id, entry.el);
		}

		this.renderedStart = windowStart;
		this.renderedEnd = windowEnd;
	}
}
