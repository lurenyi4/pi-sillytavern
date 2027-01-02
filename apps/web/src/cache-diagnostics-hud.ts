import { t } from "./i18n.js";
import type { CacheDiagTranslationKey } from "./i18n-cache-diagnostics.js";

export interface CacheMissDiagnosisPayload {
	primary: string;
	secondary: string[];
	isHit: boolean;
	divergentSegment: string;
	providerPrefixOrder: string[];
	estimatedWastedTokens: number;
	cacheReadTokens?: number;
	cacheHitRate?: number;
	elapsedSincePrevSendMs?: number;
	summary: string;
	remediation: string;
}

export interface SessionCacheDiagnosticsSummaryPayload {
	totalTurns: number;
	hitTurns: number;
	missTurns: number;
	sessionHitRate: number | null;
	totalWastedTokens: number;
	causeBreakdown: Record<string, number>;
	topMissCauses: Array<{ cause: string; count: number; wastedTokens: number }>;
}

const KNOWN_CAUSE_KEYS = new Set<string>([
	"CACHE_HIT",
	"FIRST_TURN",
	"VOLATILE_SYSTEM",
	"SYSTEM_EDIT",
	"TOOL_RESERIALIZE",
	"TOOL_CHANGE",
	"WHITESPACE_ONLY",
	"HISTORY_MUTATION",
	"COMPACTION_SHIFT",
	"PREFIX_REORDER",
	"BREAKPOINT_MISPLACED",
	"TTL_EXPIRED",
	"BELOW_MIN_PREFIX",
	"MODEL_OR_PROVIDER_SWITCH",
	"PARAM_CHANGE",
	"UNSUPPORTED_PROVIDER",
	"CACHING_DISABLED",
	"UNKNOWN_MINIMUM",
	"PROVIDER_EVICTION",
	"UNCLASSIFIED",
]);

export function formatCauseLabel(cause: string): string {
	if (KNOWN_CAUSE_KEYS.has(cause)) {
		return t(`hud.diagCause.${cause}` as CacheDiagTranslationKey);
	}
	return cause;
}

function getBadgeToneClass(diagnosis: CacheMissDiagnosisPayload): string {
	if (diagnosis.isHit || diagnosis.primary === "CACHE_HIT") return "diag-badge-hit";
	if (diagnosis.primary === "FIRST_TURN") return "diag-badge-warmup";
	if (
		diagnosis.primary === "BELOW_MIN_PREFIX" ||
		diagnosis.primary === "UNKNOWN_MINIMUM" ||
		diagnosis.primary === "TTL_EXPIRED" ||
		diagnosis.primary === "UNSUPPORTED_PROVIDER" ||
		diagnosis.primary === "UNCLASSIFIED"
	) {
		return "diag-badge-warn";
	}
	return "diag-badge-miss";
}

export function resetCacheDiagnosticsHud(): void {
	const container = document.getElementById("hud-diagnostics-body");
	if (!container) return;
	container.textContent = "";
	const empty = document.createElement("div");
	empty.className = "hud-diag-empty";
	empty.textContent = t("hud.diagEmpty");
	container.appendChild(empty);
}

export function renderCacheDiagnosticsHud(
	diagnosis: CacheMissDiagnosisPayload | undefined,
	summary: SessionCacheDiagnosticsSummaryPayload | undefined,
): void {
	const container = document.getElementById("hud-diagnostics-body");
	if (!container) return;

	if (!diagnosis) {
		resetCacheDiagnosticsHud();
		return;
	}

	container.textContent = "";

	// Primary cause badge + code
	const primaryRow = document.createElement("div");
	primaryRow.className = "hud-diag-primary-row";

	const badge = document.createElement("span");
	badge.className = `hud-diag-badge ${getBadgeToneClass(diagnosis)}`;
	badge.setAttribute("data-testid", "hud-diag-primary");
	badge.setAttribute("data-cause", diagnosis.primary);
	badge.textContent = formatCauseLabel(diagnosis.primary);
	primaryRow.appendChild(badge);

	const codeEl = document.createElement("code");
	codeEl.className = "hud-diag-code mono";
	codeEl.textContent = diagnosis.primary;
	primaryRow.appendChild(codeEl);
	container.appendChild(primaryRow);

	// Secondary causes (when multiple causes co-occur)
	if (diagnosis.secondary.length > 0) {
		const secRow = document.createElement("div");
		secRow.className = "hud-diag-secondary";
		secRow.setAttribute("data-testid", "hud-diag-secondary");
		const secLabel = document.createElement("span");
		secLabel.className = "hud-diag-meta-label";
		secLabel.textContent = `${t("hud.diagSecondary")}: `;
		secRow.appendChild(secLabel);

		for (const sec of diagnosis.secondary) {
			const chip = document.createElement("span");
			chip.className = "hud-diag-chip";
			chip.textContent = formatCauseLabel(sec);
			chip.title = sec;
			secRow.appendChild(chip);
		}
		container.appendChild(secRow);
	}

	// Metadata line: divergent segment, wasted tokens, provider prefix order
	const metaRow = document.createElement("div");
	metaRow.className = "hud-diag-meta";
	const metaParts: string[] = [];
	if (diagnosis.divergentSegment && diagnosis.divergentSegment !== "none") {
		metaParts.push(`${t("hud.diagSegment")}: ${diagnosis.divergentSegment}`);
	}
	if (diagnosis.estimatedWastedTokens > 0) {
		metaParts.push(
			`${t("hud.diagWasted")}: ${t("hud.diagWastedTokens", { tokens: diagnosis.estimatedWastedTokens.toLocaleString() })}`,
		);
	}
	if (diagnosis.providerPrefixOrder.length > 0) {
		metaParts.push(`${t("hud.diagPrefixOrder")}: ${diagnosis.providerPrefixOrder.join("→")}`);
	}
	metaRow.textContent = metaParts.join(" · ");
	container.appendChild(metaRow);

	// Remediation guidance
	if (diagnosis.remediation) {
		const remEl = document.createElement("div");
		remEl.className = "hud-diag-remediation";
		remEl.setAttribute("data-testid", "hud-diag-remediation");
		remEl.textContent = diagnosis.remediation;
		container.appendChild(remEl);
	}

	// Session summary & top miss causes
	if (summary && summary.totalTurns > 0) {
		const sumEl = document.createElement("div");
		sumEl.className = "hud-diag-summary";
		sumEl.setAttribute("data-testid", "hud-diag-summary");
		sumEl.textContent =
			summary.sessionHitRate !== null
				? t("hud.diagSessionSummary", {
						hitRate: `${Math.round(summary.sessionHitRate * 100)}%`,
						hits: summary.hitTurns,
						misses: summary.missTurns,
					})
				: t("hud.diagSessionNoRate", {
						hits: summary.hitTurns,
						misses: summary.missTurns,
					});
		container.appendChild(sumEl);

		if (summary.topMissCauses.length > 0) {
			const topWrap = document.createElement("div");
			topWrap.className = "hud-diag-top-misses";
			topWrap.setAttribute("data-testid", "hud-diag-top-misses");
			const title = document.createElement("div");
			title.className = "hud-diag-meta-label";
			title.textContent = t("hud.diagTopMisses");
			topWrap.appendChild(title);

			const list = document.createElement("ul");
			list.className = "hud-diag-top-list";
			for (const item of summary.topMissCauses.slice(0, 3)) {
				const li = document.createElement("li");
				li.className = "hud-diag-top-item";
				const nameSpan = document.createElement("span");
				nameSpan.textContent = formatCauseLabel(item.cause);
				const countSpan = document.createElement("span");
				countSpan.className = "mono";
				countSpan.textContent = `×${item.count}`;
				li.appendChild(nameSpan);
				li.appendChild(countSpan);
				list.appendChild(li);
			}
			topWrap.appendChild(list);
			container.appendChild(topWrap);
		}
	}
}
