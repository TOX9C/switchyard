// Per-attempt upstream scope: combines the client abort signal with a
// first-byte timeout, and emits SSE keep-alives while the attempt waits on
// executor.execute for a streaming request.
import { KEEP_ALIVE_MS } from "./stream.ts";

export type AttemptScope = {
	// Client signal OR first-byte timeout, whichever fires first.
	readonly signal: AbortSignal;
	// True once the first-byte timeout aborted this attempt.
	timedOut(): boolean;
	// Client-facing summary used when timedOut() is true.
	readonly timeoutMessage: string;
	// Disarms the first-byte timer (first SSE event or full body seen).
	markFirstByte(): void;
	// Runs fn with SSE keep-alive comments while it is pending (stream only).
	execute<T>(fn: () => Promise<T>): Promise<T>;
};

export function createAttemptScope(options: {
	clientSignal: AbortSignal;
	timeoutMs: number;
	keepAliveMs?: number;
	keepAlive?: () => void;
	stream: boolean;
}): AttemptScope {
	const ctrl = new AbortController();
	const signal = AbortSignal.any([options.clientSignal, ctrl.signal]);
	const keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
	const timeoutMessage = `no response within ${
		options.timeoutMs % 1000 === 0 ? `${options.timeoutMs / 1000}s` : `${options.timeoutMs}ms`
	}`;
	let timedOutFlag = false;
	let firstByteTimer: ReturnType<typeof setTimeout> | undefined;

	const markFirstByte = (): void => {
		if (firstByteTimer !== undefined) {
			clearTimeout(firstByteTimer);
			firstByteTimer = undefined;
		}
	};

	firstByteTimer = setTimeout(() => {
		timedOutFlag = true;
		ctrl.abort();
	}, options.timeoutMs);
	firstByteTimer.unref?.();

	return {
		signal,
		timedOut: () => timedOutFlag,
		timeoutMessage,
		markFirstByte,
		async execute(fn) {
			if (!options.stream || options.keepAlive === undefined) return fn();
			const keepAliveTimer = setInterval(() => {
				try {
					options.keepAlive?.();
				} catch {
					// best effort
				}
			}, keepAliveMs);
			keepAliveTimer.unref?.();
			try {
				return await fn();
			} finally {
				clearInterval(keepAliveTimer);
			}
		},
	};
}
