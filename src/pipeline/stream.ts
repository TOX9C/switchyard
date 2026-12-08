// SSE forwarding for the /v1 pipeline: pulls upstream SSE events through the
// stream translator into the client sink, sends comment keep-alives while the
// stream is quiet, and accumulates capped copies for the call artifact.
import { formatSse, parseSse, type SseEvent } from "../protocols/sse.ts";
import type { RawUsage, StreamTranslator } from "../protocols/types.ts";

export const KEEP_ALIVE_MS = 15_000;
export const ARTIFACT_TEXT_LIMIT = 400_000;

// Where translated client events go. write() returns false once the client
// is gone; keepAlive() emits an SSE comment. The http layer commits the SSE
// response lazily on the first write.
export type StreamSink = {
	// True once SSE response headers have been committed to the client.
	readonly committed: boolean;
	write(event: SseEvent): boolean;
	keepAlive(): void;
	flush?(): void;
};

export type StreamPumpResult = {
	terminated: boolean;
	usage: RawUsage | null;
	// True once at least one client event was written to the sink.
	wroteClientEvent: boolean;
	// Client events actually written, capped for the call artifact.
	clientEvents: SseEvent[];
	// Raw upstream SSE text (re-encoded from parsed events), capped.
	rawText: string;
	// True when the sink reported the client as gone.
	clientGone: boolean;
	// Set when the upstream stream failed mid-read; partial data is still
	// returned so the caller can classify and record it.
	readError: unknown;
	upstreamErrorStatus: number | null;
};

function upstreamSseError(data: string, nativeSocket: boolean): { message: string; status?: number } | null {
	if (!data.includes('"error"') && !(nativeSocket && data.includes('"response.failed"'))) return null;
	try {
		const root = JSON.parse(data) as Record<string, unknown> | null;
		if (root === null || typeof root !== "object" || Array.isArray(root)) return null;
		if (nativeSocket) {
			if (root.type !== "error" && root.type !== "response.failed") return null;
			const detail = root.error;
			const code = detail !== null && typeof detail === "object" ? (detail as Record<string, unknown>).code : root.code;
			// A cache miss or malformed turn is not evidence that the model/account is unavailable.
			const status = code === "previous_response_not_found" ? 400 : root.status ?? root.status_code ?? 502;
			return { message: "Codex upstream rejected the WebSocket turn", ...(typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? { status } : {}) };
		}
		const error = root.error;
		if (typeof error !== "object" || error === null || Array.isArray(error)) return null;
		const message = (error as Record<string, unknown>).message;
		return typeof message === "string" && message !== "" ? { message } : null;
	} catch {
		return null;
	}
}

export async function pumpStream(options: {
	upstream: ReadableStream<Uint8Array>;
	translator: StreamTranslator;
	sink: StreamSink;
	signal: AbortSignal;
	keepAliveMs?: number;
	now?: () => number;
	artifactLimit?: number;
	onClientEvent?: () => void;
	// Called once, when the first upstream SSE event arrives.
	onFirstByte?: () => void;
	// After the first upstream event, a gap longer than this cancels the
	// upstream and reports a stall as readError. Unset never cuts.
	idleTimeoutMs?: number;
	forwardUpstreamError?: boolean;
}): Promise<StreamPumpResult> {
	const keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
	const now = options.now ?? (() => Date.now());
	const limit = options.artifactLimit ?? ARTIFACT_TEXT_LIMIT;
	const idleTimeoutMs = options.idleTimeoutMs;
	const stall = new AbortController();
	const iterator = parseSse(options.upstream, AbortSignal.any([options.signal, stall.signal]))[
		Symbol.asyncIterator
	]();
	const clientEvents: SseEvent[] = [];
	const rawParts: string[] = [];
	let rawLength = 0;
	let clientLength = 0;
	let wroteClientEvent = false;
	let clientGone = false;
	// Last write or keep-alive the client saw, so keep-alives stay one per
	// keepAliveMs even when the loop wakes more often for the idle deadline.
	let lastClientActivity = now();
	let lastUpstreamAt: number | null = null;
	let pending: Promise<IteratorResult<SseEvent>> | null = iterator.next();
	let readError: unknown = null;
	let upstreamErrorStatus: number | null = null;
	let firstByteSent = false;

	const writeClient = (event: SseEvent): void => {
		if (clientGone) return;
		if (!options.sink.write(event)) {
			clientGone = true;
			return;
		}
		wroteClientEvent = true;
		lastClientActivity = now();
		if (clientLength < limit) {
			const size = 1 + event.data.length + (event.event?.length ?? 0);
			if (size <= limit - clientLength) clientEvents.push(event);
			clientLength += size;
		}
		options.onClientEvent?.();
	};

	const timer = setInterval(
		() => {
			if (readError !== null) return;
			const time = now();
			if (
				idleTimeoutMs !== undefined &&
				lastUpstreamAt !== null &&
				time >= lastUpstreamAt + idleTimeoutMs
			) {
				readError = new Error(`upstream stalled: no data for ${formatMs(idleTimeoutMs)}`);
				stall.abort();
				return;
			}
			if (time >= lastClientActivity + keepAliveMs) {
				options.sink.keepAlive();
				lastClientActivity = now();
			}
		},
		Math.min(keepAliveMs, idleTimeoutMs ?? keepAliveMs),
	);
	timer.unref?.();

	try {
		for (;;) {
			if (pending === null) break;
			let result: IteratorResult<SseEvent>;
			try {
				result = await pending;
			} catch (error) {
				if (readError === null) readError = error;
				break;
			}
			// An idle abort can let parseSse drain buffered events; the old race
			// had already stopped by then, so do not forward those events.
			if (readError !== null) break;
			const done: boolean = result.done === true;
			pending = done ? null : iterator.next();
			if (done) break;
			const value = result.value as SseEvent;
			lastUpstreamAt = now();
			if (!firstByteSent) {
				firstByteSent = true;
				options.onFirstByte?.();
			}
			if (rawLength < limit) {
				const remaining = limit - rawLength;
				// Avoid formatting an event that cannot fit even without SSE prefixes.
				if (value.data.length + (value.event?.length ?? 0) > remaining) {
					rawLength = limit;
				} else {
					const raw = formatSse(value);
					if (raw.length <= remaining) rawParts.push(raw);
					rawLength = raw.length <= remaining ? rawLength + raw.length : limit;
				}
			}
			const upstreamError = upstreamSseError(value.data, options.forwardUpstreamError === true);
			if (upstreamError !== null) {
				if (options.forwardUpstreamError === true) writeClient(value);
				readError = new Error(upstreamError.message);
				upstreamErrorStatus = upstreamError.status ?? null;
				stall.abort();
				break;
			}
			for (const out of options.translator.push(value)) {
				writeClient(out);
				if (clientGone) break;
			}
			if (clientGone) break;
		}
	} finally {
		clearInterval(timer);
		if (pending !== null) {
			pending.catch(() => {});
			void iterator.return?.(undefined)?.catch(() => {});
		}
	}

	const end = options.translator.finish();
	for (const out of end.events) {
		writeClient(out);
		if (clientGone) break;
	}

	return {
		terminated: end.terminated,
		usage: end.usage,
		wroteClientEvent,
		clientEvents,
		rawText: rawParts.join(""),
		clientGone,
		readError,
		upstreamErrorStatus,
	};
}

function formatMs(ms: number): string {
	return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

// Reads a bounded non-stream binary body without UTF-8 conversion.
export async function readAllBytes(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	limit = 64 * 1024 * 1024,
): Promise<Uint8Array> {
	const reader = body.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel().catch(() => {});
				throw new Error(`upstream media body exceeds ${limit} bytes`);
			}
			chunks.push(value);
		}
		const out = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return out;
	} finally {
		signal.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
}

// Reads a non-stream upstream body to text. Aborts with the request signal.
export async function readAllText(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	limit = 64 * 1024 * 1024,
): Promise<string> {
	const reader = body.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const decoder = new TextDecoder();
	let out = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			out += decoder.decode(value, { stream: true });
			if (out.length > limit) {
				await reader.cancel().catch(() => {});
				break;
			}
		}
		out += decoder.decode();
		return out;
	} finally {
		signal.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
}
