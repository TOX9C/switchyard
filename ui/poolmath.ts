// Pure helpers for the Quotas pool chart.

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function formatIn(ms: number): string {
	if (ms <= 0) return "now";
	const mins = Math.round(ms / MIN);
	if (mins < 60) return `in ${mins}m`;
	const h = Math.floor(mins / 60);
	if (h < 48) return `in ${h}h ${mins % 60}m`;
	return `in ${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatWhen(at: number): string {
	const d = new Date(at);
	const h = d.getHours();
	const m = String(d.getMinutes()).padStart(2, "0");
	return `${DAYS[d.getDay()]} ${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? "AM" : "PM"}`;
}

export function formatDate(at: number): string {
	return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function dayTicks(from: number, to: number): Array<{ at: number; label: string }> {
	const start = new Date(from);
	start.setHours(0, 0, 0, 0);
	let t = start.getTime() < from ? start.getTime() + D : start.getTime();
	const out: Array<{ at: number; label: string }> = [];
	while (t < to) {
		const d = new Date(t);
		out.push({ at: t, label: `${DAYS[d.getDay()]} ${d.getDate()}` });
		const next = new Date(t);
		next.setDate(next.getDate() + 1);
		t = next.getTime();
	}
	return out;
}

// Drop per hour between consecutive points; rises (resets) count as 0.
export function drainSeries(points: ReadonlyArray<[number, number]>): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	for (let i = 1; i < points.length; i++) {
		const [t0, v0] = points[i - 1]!;
		const [t1, v1] = points[i]!;
		if (t1 <= t0) continue;
		out.push([t1, Math.max(0, ((v0 - v1) / (t1 - t0)) * H)]);
	}
	return out;
}

// Value at time t: recorded is a step line up to now, projected is linear.
export function valueAt(
	t: number,
	now: number,
	recorded: ReadonlyArray<[number, number]>,
	projected: ReadonlyArray<[number, number]>,
): { value: number; projected: boolean } | null {
	if (t <= now) {
		let v: number | null = null;
		for (const [pt, pv] of recorded) {
			if (pt > t) break;
			v = pv;
		}
		return v === null ? null : { value: v, projected: false };
	}
	for (let i = 1; i < projected.length; i++) {
		const [t0, v0] = projected[i - 1]!;
		const [t1, v1] = projected[i]!;
		if (t >= t0 && t <= t1) {
			const k = t1 === t0 ? 1 : (t - t0) / (t1 - t0);
			return { value: v0 + (v1 - v0) * k, projected: true };
		}
	}
	return null;
}
