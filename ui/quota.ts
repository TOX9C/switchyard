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

export type Tone = "ok" | "low" | "bad" | "idle";

// Status tone for a dot: a disabled account or an empty quota is bad, under
// 15% left is low, no data is idle.
export function toneFor(fractionLeft: number | null, disabled: boolean): Tone {
	if (disabled) return "bad";
	if (fractionLeft === null) return "idle";
	if (fractionLeft <= 0) return "bad";
	if (fractionLeft < 0.15) return "low";
	return "ok";
}

const isLimit = (w: QuotaWindow): boolean =>
	w.kind === "limit" || (w.kind === undefined && w.scope === "*");

const GROUP_ORDER = ["Gemini Models", "Claude and GPT models", "Other models"];

const byLowest = (a: QuotaWindow, b: QuotaWindow): number =>
	a.fractionLeft - b.fractionLeft || a.label.localeCompare(b.label);

// Splits an account's windows into headline limits and per-model groups.
// Groups follow Antigravity's order, then the rest alphabetically; models
// inside a group are lowest first.
export function groupWindows(windows: readonly QuotaWindow[]): {
	limits: QuotaWindow[];
	groups: Array<{ name: string; models: QuotaWindow[] }>;
} {
	const limits = windows.filter(isLimit);
	const byGroup = new Map<string, QuotaWindow[]>();
	for (const w of windows) {
		if (isLimit(w)) continue;
		const name = w.group ?? "Models";
		byGroup.set(name, [...(byGroup.get(name) ?? []), w]);
	}
	const rank = (n: string) => {
		const i = GROUP_ORDER.indexOf(n);
		return i === -1 ? GROUP_ORDER.length : i;
	};
	const groups = [...byGroup.entries()]
		.sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
		.map(([name, models]) => ({ name, models: [...models].sort(byLowest) }));
	return { limits, groups };
}

const SHORT_GROUP: Readonly<Record<string, string>> = {
	"Gemini Models": "Gemini",
	"Claude and GPT models": "Claude & GPT",
};

// "Gemini · weekly" for Antigravity group limits; the bare label otherwise.
export function limitTitle(w: QuotaWindow): string {
	const short = w.group === undefined ? undefined : SHORT_GROUP[w.group];
	return short === undefined ? w.label : `${short} · ${w.label.toLowerCase()}`;
}

export function relativeTime(at: number, now: number): string {
	const s = Math.max(0, Math.round((now - at) / 1000));
	if (s < 45) return "just now";
	const m = Math.round(s / 60);
	if (m < 60) return `${m}m ago`;
	return `${Math.round(m / 60)}h ago`;
}
