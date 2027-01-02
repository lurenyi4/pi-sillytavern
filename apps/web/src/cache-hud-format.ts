export interface CacheHudUsageInput {
	inputTokens: number;
	cacheReadTokens?: number;
	cacheHitRate?: number;
	providerUsageReported?: boolean;
}

export interface FormattedCacheHudDisplay {
	known: boolean;
	hitRateText: string;
	historyLabel: string;
	pct?: number;
	cacheReadTokens?: number;
}

/**
 * Formats provider cache-read telemetry for the Web Cache HUD, strictly distinguishing
 * unreported/unknown cache-read metrics (`undefined` -> `--%` / `--`) from an explicit
 * provider-measured `0` (`0%`).
 */
export function formatCacheHudUsage(
	usage: CacheHudUsageInput,
	providerUsageReported?: boolean,
): FormattedCacheHudDisplay {
	const reported = providerUsageReported ?? usage.providerUsageReported ?? true;
	const hasCacheRead =
		reported &&
		typeof usage.cacheReadTokens === "number" &&
		Number.isFinite(usage.cacheReadTokens) &&
		typeof usage.cacheHitRate === "number" &&
		Number.isFinite(usage.cacheHitRate);

	if (!hasCacheRead) {
		return {
			known: false,
			hitRateText: "--%",
			historyLabel: "--",
		};
	}

	const pct = Math.round((usage.cacheHitRate as number) * 100);
	return {
		known: true,
		hitRateText: `${pct}%`,
		historyLabel: `${pct}%`,
		pct,
		cacheReadTokens: usage.cacheReadTokens as number,
	};
}
