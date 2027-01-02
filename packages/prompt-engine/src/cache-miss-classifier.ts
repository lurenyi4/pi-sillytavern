import {
	buildCacheTurnSnapshot,
	compactHistoricalSnapshot,
	hasSameMultiset,
	REMEDIATION_BY_CAUSE,
	segmentForCause,
} from "./cache-miss-snapshot.ts";
import type {
	CacheMissCause,
	CacheMissDiagnosis,
	CacheTurnSnapshot,
	CacheTurnSnapshotInput,
	PrefixSegment,
	SessionCacheDiagnosticsSummary,
	SessionTopMissCause,
} from "./cache-miss-types.ts";

export { buildCacheTurnSnapshot };

function addCause(causes: CacheMissCause[], cause: CacheMissCause): void {
	if (!causes.includes(cause)) {
		causes.push(cause);
	}
}

function evaluateSegmentDrift(
	segment: "tools" | "system" | "messages",
	previous: CacheTurnSnapshot,
	current: CacheTurnSnapshot,
): CacheMissCause[] {
	const found: CacheMissCause[] = [];

	if (segment === "tools") {
		if (previous.toolsRawHash !== current.toolsRawHash) {
			if (previous.toolsCanonicalHash && previous.toolsCanonicalHash === current.toolsCanonicalHash) {
				addCause(found, "TOOL_RESERIALIZE");
			} else if (
				previous.toolsWhitespaceNormalizedHash &&
				previous.toolsWhitespaceNormalizedHash === current.toolsWhitespaceNormalizedHash
			) {
				addCause(found, "WHITESPACE_ONLY");
			} else {
				addCause(found, "TOOL_CHANGE");
			}
		}
		return found;
	}

	if (segment === "system") {
		if (previous.systemRawHash !== current.systemRawHash) {
			if (previous.systemWhitespaceNormalizedHash === current.systemWhitespaceNormalizedHash) {
				addCause(found, "WHITESPACE_ONLY");
			} else if (hasSameMultiset(previous.systemSectionHashes, current.systemSectionHashes)) {
				addCause(found, "PREFIX_REORDER");
			} else if (current.systemVolatilePatterns.length > 0 || previous.systemVolatilePatterns.length > 0) {
				addCause(found, "VOLATILE_SYSTEM");
			} else {
				addCause(found, "SYSTEM_EDIT");
			}
		}
		return found;
	}

	const compactionShifted =
		current.compacted &&
		(current.checkpointIndex !== previous.checkpointIndex ||
			current.checkpointMessageId !== previous.checkpointMessageId);
	if (compactionShifted) {
		addCause(found, "COMPACTION_SHIFT");
	}

	const prevMsgs = previous.historyMessageHashes;
	const currMsgs = current.historyMessageHashes;
	if (!compactionShifted) {
		if (hasSameMultiset(prevMsgs, currMsgs)) {
			addCause(found, "PREFIX_REORDER");
		} else if (currMsgs.length < prevMsgs.length) {
			addCause(found, "HISTORY_MUTATION");
		} else {
			for (let i = 0; i < prevMsgs.length; i++) {
				if (prevMsgs[i] !== currMsgs[i]) {
					const prevNorm = previous.historyWhitespaceNormalizedHash;
					const currNorm = current.historyWhitespaceNormalizedHash;
					if (prevMsgs.length === currMsgs.length && prevNorm === currNorm) {
						addCause(found, "WHITESPACE_ONLY");
					} else {
						addCause(found, "HISTORY_MUTATION");
					}
					break;
				}
			}
		}
	}

	return found;
}

/**
 * Classifies a turn's prefix cache outcome against the previous turn snapshot,
 * strictly honoring provider prefix evaluation order, `requestSentAtMs` TTL measurement,
 * block-rounding slack, Gemini explicit/implicit guardrails, and generic OpenAI-compatible
 * `UNKNOWN_MINIMUM` handling.
 */
export function classifyCacheMiss(
	previous: CacheTurnSnapshot | undefined,
	current: CacheTurnSnapshot,
): CacheMissDiagnosis {
	const profile = current.profile;
	const cacheRead = current.cacheReadTokens;
	const hasHit = typeof cacheRead === "number" && cacheRead > 0;
	const elapsedSincePrevSendMs =
		previous !== undefined ? Math.max(0, current.requestSentAtMs - previous.requestSentAtMs) : undefined;

	const makeDiagnosis = (
		primary: CacheMissCause,
		secondary: CacheMissCause[],
		isHit: boolean,
		divergentSegment: PrefixSegment,
		estimatedWastedTokens: number,
		summary: string,
		details: Record<string, string | number | boolean | undefined> = {},
	): CacheMissDiagnosis => ({
		primary,
		secondary: secondary.filter((c) => c !== primary),
		isHit,
		divergentSegment,
		providerPrefixOrder: profile.prefixOrder,
		estimatedWastedTokens: Math.max(0, Math.round(estimatedWastedTokens)),
		cacheReadTokens: cacheRead,
		cacheHitRate: current.cacheHitRate,
		...(current.telemetrySimulated ? { telemetrySimulated: true } : {}),
		elapsedSincePrevSendMs,
		summary,
		remediation: REMEDIATION_BY_CAUSE[primary],
		details: {
			provider: current.provider,
			model: current.model,
			family: profile.family,
			stablePrefixTokens: current.stablePrefixTokens,
			...(profile.minPrefixTokens !== null ? { minPrefixTokens: profile.minPrefixTokens } : {}),
			blockRoundingSlack: profile.blockRoundingSlack,
			...(current.telemetrySimulated ? { telemetrySimulated: true } : {}),
			...details,
		},
	});

	if (!profile.supportsCaching) {
		return makeDiagnosis(
			"UNSUPPORTED_PROVIDER",
			[],
			false,
			"config",
			0,
			`Provider "${current.provider}" does not support prompt caching.`,
		);
	}

	if (!current.providerUsageReported) {
		if (!current.cacheEnabled && !profile.supportsImplicitFallback) {
			return makeDiagnosis(
				"CACHING_DISABLED",
				["UNSUPPORTED_PROVIDER"],
				false,
				"config",
				current.stablePrefixTokens,
				`Prompt caching is disabled and provider "${current.provider}" omitted cache telemetry.`,
			);
		}
		return makeDiagnosis(
			"UNCLASSIFIED",
			[],
			false,
			"none",
			0,
			`Provider "${current.provider}" did not report usage telemetry for this turn.`,
		);
	}

	if (!current.cacheEnabled && !profile.supportsImplicitFallback) {
		const secondary: CacheMissCause[] = previous === undefined ? ["FIRST_TURN"] : [];
		return makeDiagnosis(
			"CACHING_DISABLED",
			secondary,
			false,
			"config",
			previous ? previous.stablePrefixTokens : current.stablePrefixTokens,
			`Prompt caching is disabled for ${current.provider}/${current.model}.`,
		);
	}

	if (cacheRead === undefined) {
		if (profile.family === "openai-compatible") {
			return makeDiagnosis(
				"UNSUPPORTED_PROVIDER",
				[],
				false,
				"config",
				0,
				`Endpoint "${current.provider}" reported token usage without cache-read metrics.`,
			);
		}
		return makeDiagnosis(
			"UNCLASSIFIED",
			[],
			false,
			"none",
			0,
			`Usage reported without cache-read token count for ${current.provider}/${current.model}.`,
		);
	}

	if (previous === undefined) {
		if (hasHit) {
			return makeDiagnosis("CACHE_HIT", [], true, "none", 0, `Warm cache hit on turn 1 (${cacheRead} cached tokens).`);
		}
		const secondary: CacheMissCause[] = [];
		if (profile.requiresExplicitBreakpoints && current.breakpointValid === false) {
			return makeDiagnosis(
				"BREAKPOINT_MISPLACED",
				["FIRST_TURN"],
				false,
				"breakpoint",
				current.stablePrefixTokens,
				current.breakpointIssue ?? "Missing or misplaced cache_control breakpoint on turn 1.",
			);
		}
		if (
			profile.knownThresholds &&
			profile.minPrefixTokens !== null &&
			current.stablePrefixTokens < profile.minPrefixTokens + profile.blockRoundingSlack
		) {
			addCause(secondary, "BELOW_MIN_PREFIX");
		}
		return makeDiagnosis(
			"FIRST_TURN",
			secondary,
			false,
			"none",
			0,
			`First turn in session (${current.stablePrefixTokens} prefix tokens written/warmed).`,
		);
	}

	const causes: CacheMissCause[] = [];
	let firstDivergentSegment: PrefixSegment = "none";

	const switched =
		previous.provider !== current.provider ||
		previous.model !== current.model ||
		(previous.endpoint ?? "") !== (current.endpoint ?? "");
	if (switched) {
		addCause(causes, "MODEL_OR_PROVIDER_SWITCH");
		firstDivergentSegment = "config";
	}

	if (previous.cacheParamsHash !== current.cacheParamsHash) {
		addCause(causes, "PARAM_CHANGE");
		if (firstDivergentSegment === "none") firstDivergentSegment = "config";
	}

	for (const seg of profile.prefixOrder) {
		const segCauses = evaluateSegmentDrift(seg, previous, current);
		for (const c of segCauses) {
			addCause(causes, c);
			if (firstDivergentSegment === "none") {
				firstDivergentSegment = seg;
			}
		}
	}

	if (current.breakpointValid === false && (profile.requiresExplicitBreakpoints || Boolean(current.breakpointIssue))) {
		addCause(causes, "BREAKPOINT_MISPLACED");
		if (firstDivergentSegment === "none") firstDivergentSegment = "breakpoint";
	}

	const effectiveTtlSeconds = current.ttlSeconds ?? profile.defaultTtlSeconds;
	if (
		effectiveTtlSeconds !== null &&
		elapsedSincePrevSendMs !== undefined &&
		elapsedSincePrevSendMs > effectiveTtlSeconds * 1000
	) {
		addCause(causes, "TTL_EXPIRED");
		if (firstDivergentSegment === "none") firstDivergentSegment = "config";
	}

	const effectiveMinWithSlack =
		profile.knownThresholds && profile.minPrefixTokens !== null
			? profile.minPrefixTokens + profile.blockRoundingSlack
			: null;
	const isBelowMinPrefix = effectiveMinWithSlack !== null && current.stablePrefixTokens < effectiveMinWithSlack;

	if (hasHit) {
		const hasPrefixRegression = causes.some(
			(c) =>
				c === "MODEL_OR_PROVIDER_SWITCH" ||
				c === "TOOL_RESERIALIZE" ||
				c === "TOOL_CHANGE" ||
				c === "VOLATILE_SYSTEM" ||
				c === "SYSTEM_EDIT" ||
				c === "WHITESPACE_ONLY" ||
				c === "PREFIX_REORDER" ||
				c === "HISTORY_MUTATION" ||
				c === "COMPACTION_SHIFT",
		);
		const expectedCacheable = previous.stablePrefixTokens;
		const droppedBelowPreviousPrefix = expectedCacheable > 0 && cacheRead < expectedCacheable;

		if (!hasPrefixRegression || !droppedBelowPreviousPrefix) {
			return makeDiagnosis(
				"CACHE_HIT",
				causes,
				true,
				"none",
				0,
				`Prefix cache hit: ${cacheRead} / ${current.totalInputTokens} tokens served from cache.`,
			);
		}

		const primary = causes[0];
		const wasted = Math.max(0, expectedCacheable - cacheRead);
		return makeDiagnosis(
			primary,
			causes.slice(1),
			false,
			firstDivergentSegment === "none" ? segmentForCause(primary) : firstDivergentSegment,
			wasted,
			`Partial cache regression (${primary}): only ${cacheRead} of ~${expectedCacheable} expected prefix tokens hit.`,
		);
	}

	if (isBelowMinPrefix) {
		addCause(causes, "BELOW_MIN_PREFIX");
		if (firstDivergentSegment === "none") firstDivergentSegment = "config";
	}

	if (causes.length === 0) {
		if (!profile.knownThresholds) {
			return makeDiagnosis(
				"UNKNOWN_MINIMUM",
				[],
				false,
				"config",
				previous.stablePrefixTokens,
				`Custom endpoint "${current.provider}" returned 0 cached tokens with matching prefix; minimum threshold and TTL are unknown.`,
			);
		}
		return makeDiagnosis(
			"PROVIDER_EVICTION",
			[],
			false,
			"config",
			previous.stablePrefixTokens,
			`All prefix hashes, TTL, and minimum threshold checks passed (${current.stablePrefixTokens} tokens), yet ${current.provider} returned 0 cached tokens.`,
			profile.family === "gemini" && current.explicitCacheUsed === false ? { geminiImplicitFallback: true } : {},
		);
	}

	const primary = causes[0];
	const wastedTokens = Math.max(0, previous.stablePrefixTokens);
	return makeDiagnosis(
		primary,
		causes.slice(1),
		false,
		firstDivergentSegment === "none" ? segmentForCause(primary) : firstDivergentSegment,
		wastedTokens,
		`Cache miss caused by ${primary}${causes.length > 1 ? ` (+${causes.length - 1} secondary)` : ""}.`,
		{
			...(primary === "TTL_EXPIRED" && effectiveTtlSeconds !== null
				? { ttlSeconds: effectiveTtlSeconds, elapsedMs: elapsedSincePrevSendMs }
				: {}),
			...(primary === "BELOW_MIN_PREFIX" && effectiveMinWithSlack !== null ? { effectiveMinWithSlack } : {}),
		},
	);
}

const NON_MISS_CAUSES = new Set<CacheMissCause>(["FIRST_TURN", "UNCLASSIFIED", "UNSUPPORTED_PROVIDER"]);

export const DEFAULT_MAX_DIAGNOSTIC_HISTORY = 200;

/**
 * Stateful per-session tracker that records turn snapshots, classifies consecutive turns,
 * compacts historical snapshots (preventing O(N^2) growth), and aggregates session-level stats.
 */
export class SessionCacheDiagnosticsTracker {
	private readonly maxHistory: number;
	private readonly snapshots: CacheTurnSnapshot[] = [];
	private readonly diagnoses: CacheMissDiagnosis[] = [];
	private totalTurns = 0;
	private hitTurns = 0;
	private missTurns = 0;
	private simulatedTurns = 0;
	private totalWastedTokens = 0;
	private reportedInputTokens = 0;
	private reportedCacheReadTokens = 0;
	private hasReportedTurn = false;
	private readonly causeBreakdown: Partial<Record<CacheMissCause, number>> = {};
	private readonly missStats = new Map<CacheMissCause, { count: number; wastedTokens: number }>();

	constructor(options?: { maxHistory?: number }) {
		this.maxHistory = Math.max(1, Math.floor(options?.maxHistory ?? DEFAULT_MAX_DIAGNOSTIC_HISTORY));
	}

	recordTurn(input: Omit<CacheTurnSnapshotInput, "turnIndex"> & { turnIndex?: number }): {
		snapshot: CacheTurnSnapshot;
		diagnosis: CacheMissDiagnosis;
	} {
		const turnIndex = input.turnIndex ?? this.totalTurns + 1;
		const snapshot = buildCacheTurnSnapshot({ ...input, turnIndex });
		const prevIdx = this.snapshots.length - 1;
		const previous = prevIdx >= 0 ? this.snapshots[prevIdx] : undefined;
		const diagnosis = classifyCacheMiss(previous, snapshot);
		if (prevIdx >= 0) {
			this.snapshots[prevIdx] = compactHistoricalSnapshot(this.snapshots[prevIdx]);
		}
		this.snapshots.push(snapshot);
		this.diagnoses.push(diagnosis);
		if (this.snapshots.length > this.maxHistory) {
			const excess = this.snapshots.length - this.maxHistory;
			this.snapshots.splice(0, excess);
			this.diagnoses.splice(0, excess);
		}
		this.totalTurns++;
		if (snapshot.telemetrySimulated) this.simulatedTurns++;
		this.causeBreakdown[diagnosis.primary] = (this.causeBreakdown[diagnosis.primary] ?? 0) + 1;
		if (diagnosis.isHit) {
			this.hitTurns++;
		} else if (!NON_MISS_CAUSES.has(diagnosis.primary)) {
			this.missTurns++;
			this.totalWastedTokens += diagnosis.estimatedWastedTokens;
			const prev = this.missStats.get(diagnosis.primary) ?? { count: 0, wastedTokens: 0 };
			prev.count += 1;
			prev.wastedTokens += diagnosis.estimatedWastedTokens;
			this.missStats.set(diagnosis.primary, prev);
		}
		if (
			snapshot.providerUsageReported &&
			typeof snapshot.cacheReadTokens === "number" &&
			snapshot.totalInputTokens > 0
		) {
			this.hasReportedTurn = true;
			this.reportedInputTokens += snapshot.totalInputTokens;
			this.reportedCacheReadTokens += snapshot.cacheReadTokens;
		}
		return { snapshot, diagnosis };
	}

	getLatestDiagnosis(): CacheMissDiagnosis | undefined {
		return this.diagnoses[this.diagnoses.length - 1];
	}

	getHistory(): ReadonlyArray<{ snapshot: CacheTurnSnapshot; diagnosis: CacheMissDiagnosis }> {
		return this.snapshots.map((snapshot, idx) => ({ snapshot, diagnosis: this.diagnoses[idx] }));
	}

	getSummary(): SessionCacheDiagnosticsSummary {
		const topMissCauses: SessionTopMissCause[] = [...this.missStats.entries()]
			.map(([cause, stats]) => ({ cause, count: stats.count, wastedTokens: stats.wastedTokens }))
			.sort((a, b) => b.wastedTokens - a.wastedTokens || b.count - a.count);

		return {
			totalTurns: this.totalTurns,
			hitTurns: this.hitTurns,
			missTurns: this.missTurns,
			sessionHitRate:
				this.hasReportedTurn && this.reportedInputTokens > 0
					? Math.min(1, this.reportedCacheReadTokens / this.reportedInputTokens)
					: null,
			totalWastedTokens: this.totalWastedTokens,
			causeBreakdown: { ...this.causeBreakdown },
			topMissCauses,
			...(this.simulatedTurns > 0 ? { simulatedTurns: this.simulatedTurns, telemetrySimulated: true } : {}),
		};
	}

	reset(): void {
		this.snapshots.length = 0;
		this.diagnoses.length = 0;
		this.totalTurns = 0;
		this.hitTurns = 0;
		this.missTurns = 0;
		this.simulatedTurns = 0;
		this.totalWastedTokens = 0;
		this.reportedInputTokens = 0;
		this.reportedCacheReadTokens = 0;
		this.hasReportedTurn = false;
		for (const key of Object.keys(this.causeBreakdown) as CacheMissCause[]) {
			delete this.causeBreakdown[key];
		}
		this.missStats.clear();
	}
}
