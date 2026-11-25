import { modelFamily } from "./store.ts";
import type { QuotaWindow } from "./types.ts";

// Quota pools: the sum of one quota window across a provider's accounts
// (100 = one full account). Built from current snapshots plus recorded
// samples; the projection is exact per account (linear burn at the recent
// rate, back to 100% at each reset, repeating each period).

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const MAX_STEPS = 20_000;

export type PoolEntry = {
	poolId: string;
	label: string;
	fraction: number;
	resetAt: number | null;
	periodMs: number | null;
};

export type PoolAccount = {
	connectionKey: string;
	label: string;
	fraction: number;
	resetAt: number | null;
	periodMs: number | null;
};

export type PoolSample = { connectionKey: string; at: number; fraction: number };

export type PoolView = {
	id: string;
	label: string;
	providerId: string;
	accountCount: number;
	capacity: number;
	remaining: number;
	burnPerHour: number | null;
	poolEmptyAt: number | null;
	firstEmpty: { at: number; connectionKey: string } | null;
	nextReset: { at: number; add: number } | null;
	recorded: Array<[number, number]>;
	projected: Array<[number, number]>;
	resets: Array<{ at: number; add: number }>;
	accounts: Array<PoolAccount & { burnPerHour: number | null }>;
};

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
	antigravity: "Antigravity",
	"claude-code": "Claude Code",
	"opencode-go": "OpenCode Go",
	"opencode-zen": "OpenCode Zen",
};

const FAMILIES: ReadonlyArray<[family: string, label: string]> = [
	["gemini", "Gemini"],
	["claude-gpt", "Claude & GPT"],
];

export function periodFromLabel(label: string): number | null {
	const l = label.toLowerCase();
	if (/5[- ]?h|session/.test(l)) return 5 * H;
	if (/7[- ]?d|week/.test(l)) return 7 * D;
	if (/month/.test(l)) return 30 * D;
	if (/day|daily|24[- ]?h/.test(l)) return D;
	return null;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "limit";
const clamp = (f: number) => Math.min(1, Math.max(0, f));

function lowest(ws: QuotaWindow[]): QuotaWindow | null {
	let low: QuotaWindow | null = null;
	for (const w of ws) if (low === null || w.fractionLeft < low.fractionLeft) low = w;
	return low;
}

// One entry per pool this account contributes to.
export function poolEntries(providerId: string, windows: readonly QuotaWindow[]): PoolEntry[] {
	const name = PROVIDER_NAMES[providerId] ?? providerId;
	if (providerId === "antigravity") {
		const out: PoolEntry[] = [];
		for (const [family, label] of FAMILIES) {
			const limit = lowest(windows.filter((w) => w.kind === "limit" && w.scope === `family:${family}`));
			const model = lowest(windows.filter((w) => w.kind !== "limit" && modelFamily(w.scope) === family));
			const w = limit ?? model;
			if (w === null) continue;
			out.push({
				poolId: `antigravity:${family}`,
				label: `${name} · ${label}`,
				fraction: clamp(w.fractionLeft),
				resetAt: w.resetAt,
				periodMs: limit !== null ? (periodFromLabel(limit.label) ?? 7 * D) : 7 * D,
			});
		}
		return out;
	}
	return windows
		.filter((w) => w.kind === "limit" || (w.kind === undefined && w.scope === "*"))
		.map((w) => ({
			poolId: `${providerId}:${slug(w.label)}`,
			label: `${name} · ${w.label}`,
			fraction: clamp(w.fractionLeft),
			resetAt: w.resetAt,
			periodMs: periodFromLabel(w.label),
		}));
}

// Fraction burned per hour from the samples in [now - burnMs, now], ending
// at the current value. The value at the window start carries forward from
// the last earlier sample; without one the rate covers only the sampled
// span. Rises (resets) are ignored. Null when fewer than two points exist.
function accountBurn(samples: PoolSample[], current: number, now: number, burnMs: number): number | null {
	const start = now - burnMs;
	const before = samples.filter((s) => s.at <= start).at(-1);
	const inside = samples.filter((s) => s.at > start && s.at <= now);
	const points: Array<[number, number]> = [];
	if (before !== undefined) points.push([start, before.fraction]);
	for (const s of inside) points.push([s.at, s.fraction]);
	if (points.length === 0 || points.at(-1)![0] < now) points.push([now, current]);
	if (points.length < 2) return null;
	const span = (now - points[0]![0]) / H;
	if (span <= 0) return null;
	let drop = 0;
	for (let i = 1; i < points.length; i++) {
		const d = points[i - 1]![1] - points[i]![1];
		if (d > 0) drop += d;
	}
	return drop / span;
}

function recordedSeries(accounts: PoolAccount[], samples: PoolSample[], from: number, now: number): Array<[number, number]> {
	const keys = new Set(accounts.map((a) => a.connectionKey));
	const sorted = samples.filter((s) => keys.has(s.connectionKey) && s.at <= now).sort((a, b) => a.at - b.at);
	// Accounts count at their first known value until sampled, so the line
	// does not dip while one refresh's accounts arrive milliseconds apart.
	const known = new Map<string, number>();
	for (const s of sorted) if (!known.has(s.connectionKey)) known.set(s.connectionKey, s.fraction);
	const out: Array<[number, number]> = [];
	for (const s of sorted) {
		known.set(s.connectionKey, s.fraction);
		if (s.at < from) continue;
		const value = [...known.values()].reduce((n, f) => n + f * 100, 0);
		// One refresh round lands within a minute: keep it as one point.
		if (out.length > 0 && s.at - out.at(-1)![0] < MIN) out[out.length - 1] = [s.at, value];
		else out.push([s.at, value]);
	}
	const current = accounts.reduce((n, a) => n + a.fraction * 100, 0);
	if (out.length === 0 || out.at(-1)![0] < now) out.push([now, current]);
	else out[out.length - 1] = [now, current];
	return out;
}

export function buildPool(input: {
	id: string;
	label: string;
	providerId: string;
	accounts: PoolAccount[];
	samples: PoolSample[];
	now: number;
	from: number;
	to: number;
	burnMs: number;
	futureFactor: number;
	stepMs?: number;
}): PoolView {
	const { accounts, now } = input;
	const step = input.stepMs ?? 15 * MIN;
	// Bounded: at most 60 days ahead and MAX_STEPS iterations, whatever the
	// caller asks for.
	const horizon = Math.min(Math.max(input.to, now + 30 * D), now + 60 * D);
	const byAccount = new Map<string, PoolSample[]>();
	for (const s of input.samples) byAccount.set(s.connectionKey, [...(byAccount.get(s.connectionKey) ?? []), s]);
	for (const list of byAccount.values()) list.sort((a, b) => a.at - b.at);

	const burns = accounts.map((a) => accountBurn(byAccount.get(a.connectionKey) ?? [], a.fraction, now, input.burnMs));
	const known = burns.filter((b): b is number => b !== null);
	const burnPerHour = known.length === 0 ? null : Math.round(known.reduce((n, b) => n + b * 100, 0) * 100) / 100;

	// Simulation state per account.
	const f = accounts.map((a) => a.fraction);
	const nextReset = accounts.map((a) => (a.resetAt !== null && a.resetAt > now ? a.resetAt : null));
	const rate = burns.map((b) => ((b ?? 0) * input.futureFactor) / H);
	const projected: Array<[number, number]> = [[now, f.reduce((n, x) => n + x * 100, 0)]];
	const resets: Array<{ at: number; add: number }> = [];
	let poolEmptyAt: number | null = null;
	let firstEmpty: PoolView["firstEmpty"] = null;
	let firstReset: { at: number; add: number } | null = null;
	// A reset that adds nothing (account already full) is reported only when
	// no later reset adds quota.
	let fallbackReset = false;

	let t = now;
	let steps = 0;
	while (t < horizon && steps++ < MAX_STEPS) {
		const soonest = nextReset.reduce<number | null>((m, r) => (r !== null && (m === null || r < m) ? r : m), null);
		const target = Math.min(t + step, horizon, soonest ?? Infinity);
		const dt = target - t;
		if (dt <= 0 && target !== soonest) break;
		for (let i = 0; i < f.length; i++) {
			if (f[i]! <= 0) continue;
			const next = f[i]! - rate[i]! * dt;
			if (next <= 0 && firstEmpty === null) {
				const hit = t + f[i]! / (rate[i] || Infinity);
				firstEmpty = { at: Math.round(hit), connectionKey: accounts[i]!.connectionKey };
			}
			f[i] = Math.max(0, next);
		}
		t = target;
		const sum = f.reduce((n, x) => n + x * 100, 0);
		if (poolEmptyAt === null && f.length > 0 && sum <= 1e-9) poolEmptyAt = t;
		if (t <= input.to && projected.length < MAX_STEPS) projected.push([t, sum]);
		if (soonest !== null && t === soonest) {
			let add = 0;
			for (let i = 0; i < f.length; i++) {
				if (nextReset[i] === soonest) {
					add += (1 - f[i]!) * 100;
					f[i] = 1;
					const p = accounts[i]!.periodMs;
					nextReset[i] = p === null || p < H ? null : soonest + p;
				}
			}
			const event = { at: soonest, add: Math.round(add) };
			if (firstReset === null || (firstReset.add < 1 && event.add >= 1 && fallbackReset)) {
				fallbackReset = firstReset === null && event.add < 1;
				firstReset = event;
			}
			if (soonest < input.to) {
				resets.push(event);
				projected.push([soonest, f.reduce((n, x) => n + x * 100, 0)]);
			}
		}
	}

	return {
		id: input.id,
		label: input.label,
		providerId: input.providerId,
		accountCount: accounts.length,
		capacity: accounts.length * 100,
		remaining: accounts.reduce((n, a) => n + a.fraction * 100, 0),
		burnPerHour,
		poolEmptyAt,
		firstEmpty,
		nextReset: firstReset,
		recorded: recordedSeries(accounts, input.samples, input.from, now),
		projected,
		resets,
		accounts: accounts.map((a, i) => ({ ...a, burnPerHour: burns[i] === null ? null : burns[i]! * 100 })),
	};
}
