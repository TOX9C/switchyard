// How long a request keeps retrying temporary upstream failures, and how it
// pauses between tries. Clients (OMP subagents) would rather wait minutes than
// get an error, so a request rotates keys and waits out benches until
// RETRY_BUDGET_MS has passed; only then does the last error reach the client.
import { arr, parseJson, rec } from "../protocols/openai-responses/util.ts";
import { KEEP_ALIVE_MS } from "./stream.ts";
import type { AttemptOutcome } from "./outcomes.ts";

// Total time one request may spend retrying before it fails.
export const RETRY_BUDGET_MS = 600_000;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 15_000;

// NVIDIA's inference router answers 503 when a model's shared request queue
// is full ("router policy class "default" queue max_wait_ms limit reached",
// or "... queue requests limit reached"). The queue belongs to the model, not
// the key: every key joins the same line, so the key is not benched and the
// retry pauses instead. Seen in prod from 2026-12-02; the wait limit dropped
// from 30 s to 15 s on 2026-12-03.
const QUEUE_FULL = /router policy class \S+ queue (?:max_wait_ms|requests) limit reached/;

export function isModelQueueFull(outcome: AttemptOutcome): boolean {
	return outcome.kind === "http" && outcome.status === 503 && QUEUE_FULL.test(outcome.bodyText);
}

export function isCodexAudioRejection(bodyText: string, request: unknown): boolean {
	const error = rec(parseJson(bodyText)?.error);
	if (error.type !== "invalid_request_error" || error.code !== "invalid_value" || error.param !== "input" ||
		error.message !== "Audio input is not supported by this model.") return false;
	return arr(rec(request).input).some(item => {
		const { content, output } = rec(item);
		return arr(content ?? output).some(part => rec(part).type === "input_audio");
	});
}

// Exponential backoff (2 s, 4 s, 8 s, capped at 15 s) with jitter between half
// and the full step, so parallel requests do not retry together.
export function retryDelayMs(retry: number, rng: () => number = Math.random): number {
	const step = Math.min(BACKOFF_BASE_MS * 2 ** retry, BACKOFF_MAX_MS);
	return Math.round(step * (0.5 + 0.5 * rng()));
}

// Resolves after ms, or early when signal aborts. Streaming callers pass
// keepAlive so the client connection stays open through the pause.
export function waitForRetry(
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

// One pipeline owns these deadlines. Only a confirmed router queue rejection
// delays other calls. Route revisions prevent a new endpoint inheriting a wait.
export class ModelBackoff {
	private readonly deadlines = new Map<string, number>();

	defer(key: string, until: number): void {
		if ((this.deadlines.get(key) ?? 0) >= until) return;
		this.deadlines.delete(key);
		if (this.deadlines.size >= 1024) this.deadlines.delete(this.deadlines.keys().next().value!);
		this.deadlines.set(key, until);
	}

	remaining(key: string, now: number): number {
		const until = this.deadlines.get(key);
		if (until === undefined) return 0;
		if (until > now) return Math.ceil(until - now);
		this.deadlines.delete(key);
		return 0;
	}
}
