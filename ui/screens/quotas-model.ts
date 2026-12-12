// Pure quota logic for the Quotas screen: pool naming, mean remaining
// fraction, health levels, reset countdowns, provider tabs and accents, the
// chart's date window and the saved view settings.
import { isFreshQuotaWindow } from "../../src/quota/types.ts";
import type { PoolProjection, QuotaAccountView, QuotaSnapshot } from "../api/types.ts";
import { UNKNOWN } from "../format.ts";
import type { FutureUsage } from "./quotas-projection.ts";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// A manual sample can arrive between clock ticks. Checking it against the
// previous tick would hide its windows as future observations.
export function quotaNow(snapshot: QuotaSnapshot | null, tick: number): number {
	return Math.max(tick, snapshot?.now ?? tick);
}

// Below this remaining fraction a pool or account reads as low.
export const LOW_REMAINING = 0.25;

export type Level = "ok" | "low" | "out" | "unknown";

export function levelOf(remaining: number | null): Level {
	if (remaining === null) return "unknown";
	if (remaining <= 0) return "out";
	if (remaining < LOW_REMAINING) return "low";
	return "ok";
}

export function remainingOf(usedFraction: number | null): number | null {
	if (usedFraction === null || !Number.isFinite(usedFraction)) return null;
	return 1 - Math.min(1, Math.max(0, usedFraction));
}

// Mean remaining fraction across the pool's accounts, 0..1. The server's
// remainingFraction is a sum over accounts, so it is never shown as is.
export function poolRemaining(pool: PoolProjection): number | null {
	const known = pool.accounts.map((a) => remainingOf(a.usedFraction)).filter((r): r is number => r !== null);
	// No account with known usage reads as unknown, not as full.
	return known.length === 0 ? null : known.reduce((n, r) => n + r, 0) / known.length;
}

export function poolIsStale(pool: PoolProjection, now: number): boolean {
	return pool.accountCount === 0 || now >= pool.staleAt;
}

export type HealthCounts = { healthy: number; low: number; exhausted: number; stale: number };

export function healthCounts(pools: readonly PoolProjection[], now: number): HealthCounts {
	const out: HealthCounts = { healthy: 0, low: 0, exhausted: 0, stale: 0 };
	for (const p of pools) {
		if (poolIsStale(p, now)) {
			out.stale += 1;
			continue;
		}
		const level = levelOf(poolRemaining(p));
		if (level === "out") out.exhausted += 1;
		else if (level === "low") out.low += 1;
		else if (level === "ok") out.healthy += 1;
	}
	return out;
}

const FAMILY: Readonly<Record<string, string>> = {
	claude: "Claude",
	gpt: "GPT",
	gemini: "Gemini",
	other: "Other",
	codex: "Codex",
	o: "o-series",
};

function capitalize(word: string): string {
	return word === "" ? word : word.charAt(0).toUpperCase() + word.slice(1);
}

function familyName(segment: string): string {
	const words = segment.split(/[-_]/).filter((w) => w !== "");
	if (words.length > 1 && words.every((w) => FAMILY[w] !== undefined)) return words.map((w) => FAMILY[w]).join(" + ");
	return words.map((w, i) => FAMILY[w] ?? (i === 0 ? capitalize(w) : w)).join(" ");
}

function periodName(segment: string): string {
	const m = /^(\d+)([mhdw])$/.exec(segment);
	if (m === null) return segment;
	const unit = { m: "minute", h: "hour", d: "day", w: "week" }[m[2] as "m" | "h" | "d" | "w"];
	return `${m[1]}-${unit}`;
}

// "antigravity:gemini:weekly" -> "Gemini weekly"; "antigravity:claude-gpt:5h"
// -> "Claude + GPT 5-hour". The provider prefix is dropped.
export function poolName(pool: string, providerId: string): string {
	const segs = pool.split(":").filter((s) => s !== "");
	if (segs[0] === providerId && segs.length > 1) segs.shift();
	const [family, ...rest] = segs;
	if (family === undefined) return providerId;
	return [familyName(family), ...rest.map(periodName)].join(" ");
}

// Countdown to a future instant: "4d 2h", "3h 12m", "12m", "under 1m".
export function formatCountdown(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "now";
	if (ms < MINUTE) return "under 1m";
	const days = Math.floor(ms / DAY);
	const hours = Math.floor((ms % DAY) / HOUR);
	const minutes = Math.floor((ms % HOUR) / MINUTE);
	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	return `${minutes}m`;
}

export function resetText(resetAt: number | null, now: number): string {
	if (resetAt === null) return "No reset recorded";
	if (resetAt <= now) return "Resetting now";
	return `Resets in ${formatCountdown(resetAt - now)}`;
}

// Card title: "Codex 5-hour" when the pool name already carries the provider,
// otherwise "Antigravity · Gemini weekly".
export function poolTitle(pool: string, providerId: string, providerName: string): string {
	const name = poolName(pool, providerId);
	return name.toLowerCase().startsWith(providerName.toLowerCase()) ? name : `${providerName} · ${name}`;
}

const ACCENTS: Readonly<Record<string, string>> = {
	"claude-code": "var(--orange)",
	codex: "var(--accent)",
	antigravity: "var(--teal)",
};

// Line, fill and dot colour for a provider's pool charts.
export function providerAccent(providerId: string): string {
	return ACCENTS[providerId] ?? "var(--accent)";
}

export type ProviderTab = { readonly providerId: string; readonly accounts: number };

// One tab per provider seen in pools or accounts, ordered by display name,
// counting that provider's accounts.
export function providerTabs(
	pools: readonly PoolProjection[],
	accounts: readonly QuotaAccountView[],
	label: (providerId: string) => string,
): ProviderTab[] {
	const ids = new Set([...pools.map((p) => p.providerId), ...accounts.map((a) => a.providerId)]);
	return [...ids]
		.map((providerId) => ({ providerId, accounts: accounts.filter((a) => a.providerId === providerId).length }))
		.sort((a, b) => label(a.providerId).localeCompare(label(b.providerId)));
}

// ---- per-account table ----

export type AccountCell = { readonly used: number; readonly resetAt: number | null };
export type AccountColumn = { readonly pool: string; readonly name: string };
// `cells` lines up with the group's columns; null where the account has no
// window in that pool. An unsampled account has every cell null.
export type AccountRow = {
	readonly accountId: string;
	readonly label: string;
	readonly sampled: boolean;
	readonly fresh: boolean;
	readonly cells: readonly (AccountCell | null)[];
};
export type AccountGroup = { readonly providerId: string; readonly columns: readonly AccountColumn[]; readonly rows: readonly AccountRow[] };

const PERIOD_WORDS: Readonly<Record<string, number>> = { hourly: HOUR, daily: DAY, weekly: 7 * DAY, monthly: 30 * DAY };
const PERIOD_UNITS: Readonly<Record<string, number>> = { m: MINUTE, h: HOUR, d: DAY, w: 7 * DAY };

// Length of the pool's window from its last segment ("5h", "weekly"), or
// Infinity when the pool name carries no period.
function poolPeriod(pool: string): number {
	const last = pool.split(":").at(-1) ?? "";
	const m = /^(\d+)([mhdw])$/.exec(last);
	if (m !== null) return Number(m[1]) * PERIOD_UNITS[m[2]!]!;
	return PERIOD_WORDS[last] ?? Infinity;
}

// "Codex 5-hour" under Codex reads as just "5-hour".
function columnName(pool: string, providerId: string, providerName: string): string {
	const name = poolName(pool, providerId);
	const prefix = `${providerName} `;
	return name.toLowerCase().startsWith(prefix.toLowerCase()) ? name.slice(prefix.length) : name;
}

// The window that binds the account in a pool: highest used, ties to the
// soonest reset. Same reduction the server's pool projection applies.
function bindingCell(windows: QuotaAccountView["windows"], pool: string): AccountCell | null {
	let best: AccountCell | null = null;
	for (const w of windows) {
		if (w.pool !== pool) continue;
		const used = w.usedFraction ?? (w.remaining === null ? null : 1 - w.remaining);
		if (used === null) continue;
		const soonest = (w.resetAt ?? Infinity) < (best?.resetAt ?? Infinity);
		if (best === null || used > best.used || (used === best.used && soonest)) best = { used, resetAt: w.resetAt };
	}
	return best;
}

// One table per provider (only `tab`'s when set, "" for all), ordered by
// display name; rows by account label.
export function accountGroups(accounts: readonly QuotaAccountView[], tab: string, label: (providerId: string) => string, now: number): AccountGroup[] {
	const shown = accounts.filter((a) => tab === "" || a.providerId === tab);
	const providers = [...new Set(shown.map((a) => a.providerId))].sort((a, b) => label(a).localeCompare(label(b)));
	return providers.map((providerId) => {
		const members = shown.filter((a) => a.providerId === providerId)
			.map((account) => ({ account, windows: account.windows.filter((w) => isFreshQuotaWindow(w, now)) }));
		const columns = [...new Set(members.flatMap(({ windows }) => windows.map((w) => w.pool)))]
			.map((pool) => ({ pool, name: columnName(pool, providerId, label(providerId)) }))
			.sort((a, b) => poolPeriod(a.pool) - poolPeriod(b.pool) || a.name.localeCompare(b.name));
		const rows = members
			.map(({ account: a, windows }) => ({
				accountId: a.accountId,
				label: a.label ?? a.accountId,
				sampled: a.latestAt !== null,
				fresh: windows.length > 0,
				cells: columns.map((c) => bindingCell(windows, c.pool)),
			}))
			.sort((a, b) => a.label.localeCompare(b.label));
		return { providerId, columns, rows };
	});
}

const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

// "resets in 2h 14m · 5:31 PM"; over a day away "resets Fri 12 · 9:00 AM".
export function resetDetail(resetAt: number | null, now: number): string {
	if (resetAt === null || resetAt <= now) return UNKNOWN;
	const clock = CLOCK.format(resetAt);
	return resetAt - now > DAY ? `resets ${dayLabel(resetAt)} · ${clock}` : `resets in ${formatCountdown(resetAt - now)} · ${clock}`;
}

// ---- chart date window ----

export const WINDOW_DAYS_BEFORE = 3;
export const WINDOW_DAYS = 14;
export const WINDOW_SHIFT_DAYS = 7;

function addDays(ms: number, days: number): number {
	const d = new Date(ms);
	d.setDate(d.getDate() + days);
	return d.getTime();
}

function startOfDay(ms: number): number {
	const d = new Date(ms);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

export type DateWindow = { readonly start: number; readonly end: number };

// Whole local days: three before today through ten after, shifted by
// `shift` weeks. `end` is exclusive.
export function dateWindow(now: number, shift: number): DateWindow {
	const start = addDays(startOfDay(now), shift * WINDOW_SHIFT_DAYS - WINDOW_DAYS_BEFORE);
	return { start, end: addDays(start, WINDOW_DAYS) };
}

// Local midnights in [start, end).
export function windowDays(w: DateWindow): number[] {
	const out: number[] = [];
	for (let d = w.start; d < w.end; d = addDays(d, 1)) out.push(d);
	return out;
}

// Pools that reset within a day (5-hour windows) get a 24-hour chart: a
// 14-day axis squeezes dozens of reset cycles into an unreadable sawtooth.
export const SHORT_POOL_MAX_MS = DAY;
export const SHORT_HOURS_BEFORE = 6;
export const SHORT_HOURS = 24;
const HOUR_TICK_EVERY = 3;

function startOfHour(ms: number): number {
	const d = new Date(ms);
	d.setMinutes(0, 0, 0);
	return d.getTime();
}

// Six hours before the current hour through eighteen after, shifted by
// `shift` days. `end` is exclusive.
export function hourWindow(now: number, shift: number): DateWindow {
	const start = startOfHour(now) - SHORT_HOURS_BEFORE * HOUR + shift * DAY;
	return { start, end: start + SHORT_HOURS * HOUR };
}

// The window a pool's chart draws: 24 hours for sub-day pools, else the
// shared 14-day window.
export function chartWindow(periodMs: number | null, now: number, shift: number): DateWindow {
	return periodMs !== null && periodMs <= SHORT_POOL_MAX_MS ? hourWindow(now, shift) : dateWindow(now, shift);
}

export type AxisTick = { readonly at: number; readonly label: string };
// `centered`: each label names the span up to the next tick (days), rather
// than the instant at the tick (hours).
export type Axis = { readonly ticks: AxisTick[]; readonly centered: boolean };

// Day columns for multi-day windows; every third local hour otherwise,
// with midnight labelled by its day ("Tue 9") so the date change reads.
export function axisTicks(w: DateWindow): Axis {
	if (w.end - w.start > 2 * DAY) return { ticks: windowDays(w).map((at) => ({ at, label: dayLabel(at) })), centered: true };
	const ticks: AxisTick[] = [];
	for (let at = startOfHour(w.start); at < w.end; at += HOUR) {
		const hour = new Date(at).getHours();
		if (at < w.start || hour % HOUR_TICK_EVERY !== 0) continue;
		ticks.push({ at, label: hour === 0 ? dayLabel(at) : hourLabel(at) });
	}
	return { ticks, centered: false };
}

// "Today 8 AM", "Tomorrow 8 AM", "Thu 10, 8 AM".
function dayHour(ms: number, now: number): string {
	const days = Math.round((startOfDay(ms) - startOfDay(now)) / DAY);
	const relative = { [-1]: "Yesterday", 0: "Today", 1: "Tomorrow" }[days];
	return relative === undefined ? `${dayLabel(ms)}, ${hourLabel(ms)}` : `${relative} ${hourLabel(ms)}`;
}

// What one card's chart covers: "Today 8 AM → Tomorrow 8 AM · 24h" or
// "Dec 5 – Dec 18 · 14 days".
export function rangeLabel(w: DateWindow, now: number): string {
	const hours = Math.round((w.end - w.start) / HOUR);
	if (hours <= 2 * 24) {
		return `${dayHour(w.start, now)} → ${dayHour(w.end, now)} · ${hours}h`;
	}
	return `${SHORT_DATE.format(w.start)} – ${SHORT_DATE.format(w.end - 1)} · ${windowDays(w).length} days`;
}

const SHORT_DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const DAY_LABEL = new Intl.DateTimeFormat("en-US", { weekday: "short", day: "numeric" });
const HOUR_LABEL = new Intl.DateTimeFormat("en-US", { hour: "numeric" });
const DAY_TIME = new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" });

// "Dec 5 to Dec 18"
export function windowText(w: DateWindow): string {
	return `${SHORT_DATE.format(w.start)} to ${SHORT_DATE.format(w.end - 1)}`;
}

export function shortDate(ms: number): string {
	return SHORT_DATE.format(ms);
}

// "Fri 23", in that order whatever the locale's default.
export function dayLabel(ms: number): string {
	const parts = DAY_LABEL.formatToParts(ms);
	const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	return `${part("weekday")} ${part("day")}`;
}

// "3 PM"
export function hourLabel(ms: number): string {
	return HOUR_LABEL.format(ms);
}

// "Sun 4:40 PM"
export function dayTime(ms: number): string {
	return DAY_TIME.format(ms);
}

// ---- saved view ----

export type ChartMode = "remaining" | "drain";
export type BurnHours = 1 | 3 | 6;
export const BURN_HOURS: readonly BurnHours[] = [1, 3, 6];

export type ViewPrefs = {
	readonly tab: string; // provider id, "" for All
	readonly mode: ChartMode;
	readonly burnHours: BurnHours;
	readonly future: FutureUsage;
	readonly accounts: boolean;
};

export const DEFAULT_PREFS: ViewPrefs = { tab: "", mode: "remaining", burnHours: 3, future: "same", accounts: false };

// Stored JSON from localStorage; each field falls back on its own.
export function parsePrefs(raw: unknown): ViewPrefs {
	if (typeof raw !== "object" || raw === null) return DEFAULT_PREFS;
	const r = raw as Record<string, unknown>;
	return {
		tab: typeof r.tab === "string" ? r.tab : DEFAULT_PREFS.tab,
		mode: r.mode === "remaining" || r.mode === "drain" ? r.mode : DEFAULT_PREFS.mode,
		burnHours: BURN_HOURS.find((h) => h === r.burnHours) ?? DEFAULT_PREFS.burnHours,
		future: r.future === "same" || r.future === "none" ? r.future : DEFAULT_PREFS.future,
		accounts: typeof r.accounts === "boolean" ? r.accounts : DEFAULT_PREFS.accounts,
	};
}
