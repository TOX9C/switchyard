import type { QuotaWindow } from "./types.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export function formatReset(resetAt: number | null, now: number): string {
	if (resetAt === null) return "";
	const diff = resetAt - now;
	if (diff <= 0) return "resetting";
	if (diff >= 2 * DAY_MS) {
		return `resets in ${Math.floor(diff / DAY_MS)}d`;
	}
	const mins = Math.ceil(diff / 60_000);
	if (mins < 60) return `resets in ${mins}m`;
	const h = Math.floor(mins / 60);
	const m = mins % 60;
	return `resets in ${h}h${m === 0 ? "" : ` ${m}m`}`;
}

export function summarize(windows: QuotaWindow[]): {
	lowest: QuotaWindow | null;
	full: number;
	empty: number;
} {
	let lowest: QuotaWindow | null = null;
	let full = 0;
	let empty = 0;
	for (const w of windows) {
		if (w.fractionLeft >= 0.999) full++;
		if (w.fractionLeft <= 0) empty++;
		if (
			lowest === null ||
			w.fractionLeft < lowest.fractionLeft ||
			(w.fractionLeft === lowest.fractionLeft && w.label < lowest.label)
		) {
			lowest = w;
		}
	}
	return { lowest, full, empty };
}

export function percent(f: number): string {
	const p = Math.round(Math.min(1, Math.max(0, f)) * 100);
	return `${p}%`;
}
