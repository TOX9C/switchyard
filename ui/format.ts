// Pure display helpers. Null/undefined always renders as "—" (unknown),
// never as 0 — imported history must stay honestly labelled.

export const UNKNOWN = "—";

const INVALID_DATE = "Invalid Date";
const COUNT_FORMAT = new Intl.NumberFormat("en-US");
const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
	hour: "numeric",
	minute: "numeric",
	second: "numeric",
	hour12: false,
});

export function formatTokens(n: number | null | undefined): string {
	if (n === null || n === undefined || !Number.isFinite(n)) return UNKNOWN;
	if (n < 1000) return String(Math.round(n));
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
	if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`;
	return `${(n / 1_000_000_000).toFixed(2)}B`;
}

type CacheInput = { total: number; cacheRead: number };

// Always divide the accumulated counts, including for regrouped accounts.
export function cacheRate(input?: CacheInput): number | null {
	if (!input || !Number.isFinite(input.total) || input.total <= 0 ||
		!Number.isFinite(input.cacheRead) || input.cacheRead < 0 || input.cacheRead > input.total) return null;
	return input.cacheRead / input.total;
}

export function formatCacheRate(input?: CacheInput): string {
	const rate = cacheRate(input);
	return rate === null ? UNKNOWN : `${(rate * 100).toFixed(1)}%`;
}

export function formatCount(n: number | null | undefined): string {
	if (n === null || n === undefined || !Number.isFinite(n)) return UNKNOWN;
	return COUNT_FORMAT.format(n);
}

export function formatDuration(ms: number | null | undefined): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return UNKNOWN;
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const s = ms / 1000;
	if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
	const m = Math.floor(s / 60);
	const rem = Math.round(s % 60);
	if (m < 60) return `${m}m ${String(rem).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h ${m % 60}m`;
}

export function formatTps(tps: number | null | undefined): string {
	if (tps === null || tps === undefined || !Number.isFinite(tps)) return UNKNOWN;
	return tps.toFixed(tps < 100 ? 1 : 0);
}

export function formatBytes(n: number | null | undefined): string {
	if (n === null || n === undefined || !Number.isFinite(n)) return UNKNOWN;
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatPercent(fraction: number | null | undefined): string {
	if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return UNKNOWN;
	const pct = fraction <= 1 ? fraction * 100 : fraction;
	return `${pct.toFixed(pct >= 10 ? 0 : 1)}%`;
}

export function formatWhen(ts: number | null | undefined): string {
	if (ts === null || ts === undefined || !Number.isFinite(ts)) return UNKNOWN;
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return INVALID_DATE;
	return TIME_FORMAT.format(d);
}

export function formatDateTime(ts: number | null | undefined): string {
	if (ts === null || ts === undefined || !Number.isFinite(ts)) return UNKNOWN;
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return `${INVALID_DATE}, ${INVALID_DATE}`;
	return `${DATE_FORMAT.format(d)}, ${TIME_FORMAT.format(d)}`;
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

// "in 5m" / "in 2h" / "in 3d" for future timestamps; past → "Xm ago" style.
export function formatRelative(ts: number | null | undefined, now: number): string {
	if (ts === null || ts === undefined || !Number.isFinite(ts)) return UNKNOWN;
	const delta = ts - now;
	const abs = Math.abs(delta);
	const unit =
		abs < MINUTE ? `${Math.round(abs / 1000)}s`
		: abs < HOUR ? `${Math.round(abs / MINUTE)}m`
		: abs < DAY ? `${Math.round(abs / HOUR)}h`
		: `${Math.round(abs / DAY)}d`;
	return delta >= 0 ? `in ${unit}` : `${unit} ago`;
}

export function formatTimeLeft(until: number | null | undefined, now: number): string {
	if (until === null || until === undefined || !Number.isFinite(until)) return "no expiry";
	const delta = until - now;
	if (delta <= 0) return "now";
	return `in ${formatRelative(until, now).slice(3)}`;
}

export function formatClock(ts: number): string {
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return INVALID_DATE;
	return TIME_FORMAT.format(d);
}
