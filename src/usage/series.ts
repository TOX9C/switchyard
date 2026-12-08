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

export function hourLabel(at: number, timeZone: string | undefined): string {
	return `${localDay(at, timeZone)}T${String(localHour(at, timeZone)).padStart(2, "0")}:00`;
}

// Include both partial boundary hours. Repeated local hours (DST fall-back)
// share a label and their counts are combined.
export function rollingHours(from: number, to: number, timeZone: string | undefined) {
	const points = new Map<string, UsageSeriesPoint>();
	const ensure = (label: string): UsageSeriesPoint => {
		let p = points.get(label);
		if (p === undefined) {
			p = point(label);
			points.set(label, p);
		}
		return p;
	};
	for (let at = from; at < to; at += HOUR_MS) ensure(hourLabel(at, timeZone));
	ensure(hourLabel(to - 1, timeZone));
	return { ensure, series: () => [...points.values()].sort((a, b) => a.at.localeCompare(b.at)) };
}

// Today retains the historical hourly rollup.
export function hourlySeries(db: DatabaseSync, now: number, timeZone: string | undefined): UsageSeriesPoint[] {
	const day = localDay(now, timeZone);
	const points = new Map<number, UsageSeriesPoint>();
	for (let h = 0; h <= localHour(now, timeZone); h++) {
		points.set(h, point(`${day}T${String(h).padStart(2, "0")}:00`));
	}
	const rows = db.prepare("SELECT hour, requests, failures, input_total, output_total FROM hourly_usage WHERE day = ?").all(day) as Row[];
	for (const row of rows) {
		const h = num(row.hour);
		points.set(h, {
			at: `${day}T${String(h).padStart(2, "0")}:00`,
			requests: num(row.requests),
			failures: num(row.failures),
			inputTokens: num(row.input_total),
			outputTokens: num(row.output_total),
		});
	}
	return [...points.values()].sort((a, b) => a.at.localeCompare(b.at));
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
