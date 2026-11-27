// Time-series builders for usage reports. Buckets are labelled in the report
// time zone: "YYYY-MM-DD" days and "YYYY-MM-DDTHH:00" local hours.
import type { DatabaseSync } from "node:sqlite";
import type { UsageRange, UsageSeriesPoint } from "./query.ts";
import type { Grain } from "./aggregate.ts";
import { localDay, localHour } from "./day.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

type Row = Record<string, unknown>;

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function dayBounds(
	range: UsageRange,
	now: number,
	timeZone: string | undefined,
): { fromDay: string | null; toDay: string | null } {
	const today = localDay(now, timeZone);
	switch (range) {
		case "all":
			return { fromDay: null, toDay: null };
		case "today":
			return { fromDay: today, toDay: today };
		case "24h":
			return { fromDay: localDay(now - DAY_MS, timeZone), toDay: today };
		case "7d":
			return { fromDay: localDay(now - 6 * DAY_MS, timeZone), toDay: today };
		case "30d":
			return { fromDay: localDay(now - 29 * DAY_MS, timeZone), toDay: today };
	}
}

function point(at: string): UsageSeriesPoint {
	return { at, requests: 0, failures: 0, inputTokens: 0, outputTokens: 0 };
}

// Hourly buckets for today (hours so far) and 24h (the last 24 local hour
// buckets ending at the current hour). hourly_usage has no per-model split,
// which is fine for a total series.
export function hourlySeries(
	db: DatabaseSync,
	now: number,
	timeZone: string | undefined,
	range: UsageRange,
): UsageSeriesPoint[] {
	const points = new Map<string, UsageSeriesPoint>();
	const ensure = (day: string, hour: number): UsageSeriesPoint => {
		const key = `${day}|${hour}`;
		let p = points.get(key);
		if (p === undefined) {
			p = point(`${day}T${String(hour).padStart(2, "0")}:00`);
			points.set(key, p);
		}
		return p;
	};
	const add = (day: string, hour: number, row: Row): void => {
		const p = ensure(day, hour);
		p.requests += num(row.requests);
		p.failures += num(row.failures);
		p.inputTokens += num(row.input_total);
		p.outputTokens += num(row.output_total);
	};

	if (range === "today") {
		const day = localDay(now, timeZone);
		for (let h = 0; h <= localHour(now, timeZone); h++) ensure(day, h);
		const rows = db
			.prepare("SELECT hour, requests, failures, input_total, output_total FROM hourly_usage WHERE day = ?")
			.all(day) as Row[];
		for (const row of rows) add(day, num(row.hour), row);
		return [...points.values()].sort((a, b) => a.at.localeCompare(b.at));
	}

	// 24h: the last 24 local hour buckets ending at the current hour.
	const wanted = new Map<string, { day: string; hour: number }>();
	for (let i = 23; i >= 0; i--) {
		const t = now - i * HOUR_MS;
		const day = localDay(t, timeZone);
		const hour = localHour(t, timeZone);
		wanted.set(`${day}|${hour}`, { day, hour });
	}
	const days = [...new Set([...wanted.values()].map((w) => w.day))];
	const marks = days.map(() => "?").join(",");
	const rows = db
		.prepare(`SELECT day, hour, requests, failures, input_total, output_total FROM hourly_usage WHERE day IN (${marks})`)
		.all(...days) as Row[];
	for (const row of rows) {
		const w = wanted.get(`${String(row.day)}|${num(row.hour)}`);
		if (w !== undefined) add(w.day, w.hour, row);
	}
	return [...wanted.values()]
		.map((w) => points.get(`${w.day}|${w.hour}`) ?? ensure(w.day, w.hour))
		.sort((a, b) => a.at.localeCompare(b.at));
}

// Day series from request-grain rows only (callers pass per-day merged
// grains); empty days inside the window are filled so the chart has no gaps.
export function dailySeries(
	grains: Grain[],
	fromDay: string | null,
	toDay: string | null,
): UsageSeriesPoint[] {
	const byDay = new Map<string, UsageSeriesPoint>();
	for (const g of grains) {
		if (g.day === null) continue;
		let p = byDay.get(g.day);
		if (p === undefined) {
			p = point(g.day);
			byDay.set(g.day, p);
		}
		p.requests += g.requests;
		p.failures += g.failures;
		p.inputTokens += g.inUncached + g.cacheRead + g.cacheWrite;
		p.outputTokens += g.outNonReasoning + g.reasoning;
	}
	if (fromDay !== null && toDay !== null) {
		const start = Date.parse(`${fromDay}T00:00:00Z`);
		const end = Date.parse(`${toDay}T00:00:00Z`);
		for (let t = start; t <= end; t += DAY_MS) {
			const day = new Date(t).toISOString().slice(0, 10);
			if (!byDay.has(day)) byDay.set(day, point(day));
		}
	}
	return [...byDay.values()].sort((a, b) => a.at.localeCompare(b.at));
}
