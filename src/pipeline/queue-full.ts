// NVIDIA's inference router answers 503 when a model's shared request queue
// is full ("router policy class "default" queue max_wait_ms limit reached",
// or "... queue requests limit reached"). The queue belongs to the model, not
// the key: every key joins the same line, so the key is not at fault and a
// retry needs a pause, not a different key. Seen in prod from 2026-12-02; the
// wait limit dropped from 30 s to 15 s on 2026-12-03.
import { KEEP_ALIVE_MS } from "./stream.ts";
import type { AttemptOutcome } from "./outcomes.ts";

// Total time one request may spend retrying full queues before NVIDIA's 503
// goes back to the client. Sits under the 5 min first-byte budget.
export const QUEUE_RETRY_BUDGET_MS = 240_000;
const QUEUE_BACKOFF_BASE_MS = 2_000;
const QUEUE_BACKOFF_MAX_MS = 15_000;

const QUEUE_FULL = /router policy class \S+ queue (?:max_wait_ms|requests) limit reached/;

export function isModelQueueFull(outcome: AttemptOutcome): boolean {
	return outcome.kind === "http" && outcome.status === 503 && QUEUE_FULL.test(outcome.bodyText);
}

// Exponential backoff (2 s, 4 s, 8 s, capped at 15 s) with jitter between half
// and the full step, so parallel requests do not rejoin the queue together.
export function queueRetryDelayMs(retry: number, rng: () => number = Math.random): number {
	const step = Math.min(QUEUE_BACKOFF_BASE_MS * 2 ** retry, QUEUE_BACKOFF_MAX_MS);
	return Math.round(step * (0.5 + 0.5 * rng()));
}

// Resolves after ms, or early when signal aborts. Streaming callers pass
// keepAlive so the client connection stays open through the pause.
export function waitForQueue(
	ms: number,
	signal: AbortSignal,
	keepAlive?: () => void,
	keepAliveMs: number = KEEP_ALIVE_MS,
): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const ticker = keepAlive === undefined
			? undefined
			: setInterval(() => {
					try {
						keepAlive();
					} catch {
						// best effort, as in attempt.ts
					}
				}, keepAliveMs);
		const done = () => {
			clearTimeout(timer);
			if (ticker !== undefined) clearInterval(ticker);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}
