// Per-attempt upstream deadlines and SSE keep-alives while awaiting headers.
import { formatMs, KEEP_ALIVE_MS } from "./stream.ts";

export type AttemptScope = {
	readonly signal: AbortSignal;
	readonly timeoutMessage: string | null;
	// For SSE, disarm once the first upstream event is parsed.
	markFirstByte(): void;
	// For successful non-stream responses, replace the header deadline.
	startBodyIdle(timeoutMs: number): () => void;
	dispose(): void;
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
	let timeoutMessage: string | null = null;
	let timer: NodeJS.Timeout | undefined;
	const clearDeadline = () => {
		clearTimeout(timer);
		timer = undefined;
	};
	const deadline = (ms: number, message: string) => setTimeout(() => {
		timeoutMessage = message;
		ctrl.abort(new Error(message));
	}, ms).unref();
	timer = deadline(options.timeoutMs, `no response within ${formatMs(options.timeoutMs)}`);

	return {
		signal,
		get timeoutMessage() { return timeoutMessage; },
		markFirstByte: clearDeadline,
		startBodyIdle(timeoutMs) {
			clearDeadline();
			if (!signal.aborted) timer = deadline(timeoutMs, `upstream stalled: no data for ${formatMs(timeoutMs)}`);
			return () => timer?.refresh();
		},
		dispose: clearDeadline,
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
