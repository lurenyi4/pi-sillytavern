import { defaultTokenEstimator } from "./hash.ts";
import type { CompiledPrompt, PromptTier, TokenEstimator } from "./types.ts";

export interface SerializedComparisonResult {
	previousBytes: number;
	currentBytes: number;
	commonPrefixBytes: number;
	/** Byte index where strings first diverge, or `null` if identical. */
	firstDivergenceByte: number | null;
	/** Ratio of unchanged prefix bytes to `currentBytes` (0..1). */
	bytePrefixHitRatio: number;
}

export interface CacheComparisonReport {
	tier0Preserved: boolean;
	tier1PrefixPreserved: boolean;
	/** Index in `allMessages` where prompts first diverge, or `null` if identical. */
	firstDivergenceMessageIndex: number | null;
	/** Tier where divergence first occurred (`0`, `1`, `2`, or `null` if identical). */
	divergenceTier: PromptTier | null;
	/** Exact UTF-8 byte offset where canonical serialized prompts first diverge. */
	firstDivergenceByte: number | null;
	commonPrefixBytes: number;
	currentTotalBytes: number;
	commonPrefixTokens: number;
	currentTotalTokens: number;
	/** Expected KV / prompt cache prefix hit ratio (0..1) based on unchanged prefix tokens. */
	expectedPrefixHitRatio: number;
	warnings: string[];
}

/**
 * Compares two serialized prompt strings byte-by-byte to find the exact
 * divergence offset and byte-level prefix hit ratio.
 */
export function compareSerializedStrings(previous: string, current: string): SerializedComparisonResult {
	const prevBuf = Buffer.from(previous, "utf8");
	const currBuf = Buffer.from(current, "utf8");
	const minLen = Math.min(prevBuf.length, currBuf.length);

	let common = 0;
	while (common < minLen && prevBuf[common] === currBuf[common]) {
		common++;
	}

	const identical = common === prevBuf.length && common === currBuf.length;
	const firstDivergenceByte = identical ? null : common;
	const bytePrefixHitRatio = currBuf.length > 0 ? common / currBuf.length : 1;

	return {
		previousBytes: prevBuf.length,
		currentBytes: currBuf.length,
		commonPrefixBytes: common,
		firstDivergenceByte,
		bytePrefixHitRatio,
	};
}

function resolveStablePrefixEndIndex(compiled: CompiledPrompt): number {
	if (
		typeof compiled.stablePrefixEndIndex === "number" &&
		Number.isInteger(compiled.stablePrefixEndIndex) &&
		compiled.stablePrefixEndIndex >= 0 &&
		compiled.stablePrefixEndIndex <= compiled.allMessages.length
	) {
		return compiled.stablePrefixEndIndex;
	}
	const idx = compiled.allMessages.findIndex((m) => m.tier === 2);
	return idx === -1 ? compiled.allMessages.length : idx;
}

/**
 * Cache diagnostics utility that compares consecutive `CompiledPrompt` snapshots,
 * detects exact byte/message divergence points, calculates expected prefix hit ratios,
 * and warns when any dynamic block leaks into Tier 0 or retroactively mutates Tier 1.
 */
export class PromptCacheAnalyzer {
	private readonly tokenEstimator: TokenEstimator;

	constructor(options?: { tokenEstimator?: TokenEstimator }) {
		this.tokenEstimator = options?.tokenEstimator ?? defaultTokenEstimator;
	}

	compareSerialized(previous: string, current: string): SerializedComparisonResult {
		return compareSerializedStrings(previous, current);
	}

	compare(previous: CompiledPrompt, current: CompiledPrompt): CacheComparisonReport {
		const warnings: string[] = [...current.warnings];

		const tier0Preserved = previous.tier0.prefixHash === current.tier0.prefixHash;
		if (!tier0Preserved) {
			warnings.push(
				`Tier 0 static prefix changed (${previous.tier0.prefixHash.slice(0, 12)} -> ${current.tier0.prefixHash.slice(0, 12)}). This invalidates 100% of the KV cache.`,
			);
		}

		const prevPrefixEnd = resolveStablePrefixEndIndex(previous);
		const currPrefixEnd = resolveStablePrefixEndIndex(current);
		const prevPrefixTier1 = previous.allMessages.slice(0, prevPrefixEnd).filter((m) => m.tier === 1);
		const currPrefixTier1 = current.allMessages.slice(0, currPrefixEnd).filter((m) => m.tier === 1);

		// Verify whether every cached Tier 1 message in the wire-faithful stable prefix of `previous`
		// is still preserved byte-for-byte before the first Tier 2 block in `current`.
		let tier1PrefixPreserved = tier0Preserved && currPrefixTier1.length >= prevPrefixTier1.length;
		if (tier1PrefixPreserved) {
			for (let i = 0; i < prevPrefixTier1.length; i++) {
				const prevMsg = prevPrefixTier1[i];
				const currMsg = currPrefixTier1[i];
				if (prevMsg.role !== currMsg.role || prevMsg.content !== currMsg.content || prevMsg.name !== currMsg.name) {
					tier1PrefixPreserved = false;
					warnings.push(
						`Tier 1 history message at index ${i} (${prevMsg.messageId ?? prevMsg.role}) was retroactively modified, breaking prefix cache stability.`,
					);
					break;
				}
			}
		} else if (tier0Preserved && currPrefixTier1.length < prevPrefixTier1.length) {
			if (current.tier1.messages.length >= previous.tier1.messages.length) {
				warnings.push(
					`Depth injection shifted the cacheable prefix boundary earlier into Tier 1 history (${prevPrefixEnd} -> ${currPrefixEnd} messages), invalidating cached history prefix.`,
				);
			} else {
				warnings.push(
					`Tier 1 history shrank (${previous.tier1.messages.length} -> ${current.tier1.messages.length} messages), invalidating cached history prefix.`,
				);
			}
		}

		// Message-level divergence scan across allMessages
		const minMsgCount = Math.min(previous.allMessages.length, current.allMessages.length);
		let firstDivergenceMessageIndex: number | null = null;
		let divergenceTier: PromptTier | null = null;
		let commonPrefixTokens = 0;

		for (let i = 0; i < minMsgCount; i++) {
			const a = previous.allMessages[i];
			const b = current.allMessages[i];
			if (a.role === b.role && a.content === b.content && a.name === b.name) {
				commonPrefixTokens += 4 + this.tokenEstimator(b.content) + (b.name ? this.tokenEstimator(b.name) : 0);
			} else {
				firstDivergenceMessageIndex = i;
				divergenceTier = Math.min(a.tier, b.tier) as PromptTier;
				break;
			}
		}

		if (firstDivergenceMessageIndex === null && previous.allMessages.length !== current.allMessages.length) {
			firstDivergenceMessageIndex = minMsgCount;
			const nextMsg = current.allMessages[minMsgCount] ?? previous.allMessages[minMsgCount];
			divergenceTier = nextMsg ? nextMsg.tier : 2;
		}

		const byteDiff = compareSerializedStrings(previous.fullCanonical, current.fullCanonical);
		const currentTotalTokens = current.totalEstimatedTokens;
		const expectedPrefixHitRatio = currentTotalTokens > 0 ? Math.min(1, commonPrefixTokens / currentTotalTokens) : 1;

		return {
			tier0Preserved,
			tier1PrefixPreserved,
			firstDivergenceMessageIndex,
			divergenceTier,
			firstDivergenceByte: byteDiff.firstDivergenceByte,
			commonPrefixBytes: byteDiff.commonPrefixBytes,
			currentTotalBytes: byteDiff.currentBytes,
			commonPrefixTokens,
			currentTotalTokens,
			expectedPrefixHitRatio,
			warnings,
		};
	}
}
