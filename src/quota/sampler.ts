// Background quota sampling for the Quotas history charts. Each tick asks
// the settings for the interval (0 = off) and refreshes every account when
// the interval has passed; the fetcher records history samples itself.
export function createQuotaSampler(deps: { refreshAll: () => Promise<unknown>; minutes: () => number }): {
	tick(now: number): Promise<void>;
	start(now: () => number): () => void;
} {
	let last: number | null = null;
	let running = false;
	const tick = async (now: number) => {
		const minutes = deps.minutes();
		if (minutes <= 0 || running) return;
		if (last !== null && now - last < minutes * 60_000) return;
		running = true;
		last = now;
		try {
			await deps.refreshAll();
		} catch {
			// A failed round is retried at the next interval.
		} finally {
			running = false;
		}
	};
	return {
		tick,
		start(now) {
			const id = setInterval(() => void tick(now()), 60_000);
			id.unref?.();
			return () => clearInterval(id);
		},
	};
}
