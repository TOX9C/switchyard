export function formatTokens(n: number | null | undefined): string {
	if (n === null || n === undefined) return "n/a";
	const abs = Math.abs(n);
	if (abs >= 1e9) return trim(n / 1e9) + "B";
	if (abs >= 1e6) return trim(n / 1e6) + "M";
	if (abs >= 1e3) return trim(n / 1e3) + "K";
	return String(Math.round(n));
}

function trim(v: number): string {
	const r = Math.round(v * 10) / 10;
	return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

export function formatLatency(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) return "n/a";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	return `${(ms / 1000).toFixed(1)} s`;
}

export function formatTps(tps: number | null | undefined): string {
	if (tps === null || tps === undefined) return "n/a";
	return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);
}

export function formatDuration(ms: number): string {
	if (ms === 0) return "0s";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const total = Math.round(ms / 1000);
	const m = Math.floor(total / 60);
	const s = total % 60;
	return m === 0 ? `${s}s` : `${m}m ${s}s`;
}

export function formatTime(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "--:--:--";
	const p = (x: number) => String(x).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
