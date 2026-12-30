// SSE forwarding for the /v1 pipeline: pulls upstream SSE events through the
// stream translator into the client sink, sends comment keep-alives while the
// stream is quiet, and accumulates capped copies for the call artifact.
import { redactDiagnostic } from "../credentials/redact.ts";
import { formatSse, parseSse, type SseEvent } from "../protocols/sse.ts";
import type { RawUsage, StreamTranslator } from "../protocols/types.ts";
import { responsesFailure } from "../protocols/openai-responses/failure.ts";

export const KEEP_ALIVE_MS = 15_000;
export const ARTIFACT_TEXT_LIMIT = 400_000;

// write() returns false only when the client is gone, and may wait for
// downstream drain. The HTTP sink commits lazily on the first write/comment.
export type StreamSink = {
	// True once SSE response headers have been committed to the client.
	readonly committed: boolean;
	write(event: SseEvent): boolean | Promise<boolean>;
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
	upstreamRetryAfterMs: number | null;
	upstreamResetsAt?: number;
	forwardedUpstreamError: boolean;
};

// Events that open a Responses stream before the model has produced anything.
const RESPONSES_PREAMBLE: ReadonlySet<unknown> = new Set([
	"response.created",
	"response.queued",
	"response.in_progress",
	"response.metadata",
	"codex.response.metadata",
	"codex.rate_limits",
]);

function isResponsesPreamble(event: SseEvent): boolean {
	try {
		const root = JSON.parse(event.data) as { type?: unknown } | null;
		return RESPONSES_PREAMBLE.has(root?.type ?? event.event);
	} catch {
		return false;
	}
}

// Rate limits and overloads pass on another account or after a pause. Other
// failures, such as a context overflow, would only fail again.
function isRetryableUpstreamStatus(status: number | undefined): boolean {
	return status === 429 || status === 503;
}

function upstreamSseError(event: SseEvent, upstreamResponses: boolean): { message: string; status?: number; retryAfterMs?: number | null; resetsAt?: number; root: unknown } | null {
	const { data } = event;
	if (!data.includes('"error"') && !(upstreamResponses && (event.event === "response.failed" || event.event === "error" || data.includes('"response.failed"')))) return null;
	try {
		const root = JSON.parse(data) as Record<string, unknown> | null;
		if (root === null || typeof root !== "object" || Array.isArray(root)) return null;
		if (upstreamResponses) {
			const failure = responsesFailure(root, event.event);
			if (failure !== null) return { ...failure, root };
		}
		const error = root.error;
		if (typeof error !== "object" || error === null || Array.isArray(error)) return null;
		const message = (error as Record<string, unknown>).message;
		return typeof message === "string" && message !== "" ? { message, root } : null;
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
	redact?: (text: string) => string;
	onClientEvent?: () => void;
	// Called once, when the first upstream SSE event arrives.
	onFirstByte?: () => void;
	// After the first parsed SSE event, bound gaps between upstream bytes
	// while reading, not time spent waiting for the downstream sink.
	idleTimeoutMs?: number;
	upstreamResponses?: boolean;
	forwardUpstreamError?: boolean;
	// Socket clients need the native frame even if it is the first event.
	forwardFirstUpstreamError?: boolean;
	// Keep the opening Responses events back until output follows, so that a
	// failure before any output can still move to another account unseen.
	holdPreamble?: boolean;
}): Promise<StreamPumpResult> {
	const keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
	const now = options.now ?? (() => Date.now());
	const limit = options.artifactLimit ?? ARTIFACT_TEXT_LIMIT;
	const idleTimeoutMs = options.idleTimeoutMs;
	const stall = new AbortController();
	let waitingSince: number | null = null;
	const readSignal = AbortSignal.any([options.signal, stall.signal]);
	const iterator = parseSse(options.upstream, readSignal, () => {
		if (waitingSince !== null) waitingSince = now();
	})[Symbol.asyncIterator]();
	const clientEvents: SseEvent[] = [];
	const rawParts: string[] = [];
	let rawLength = 0;
	let clientLength = 0;
	let wroteClientEvent = false;
	let clientGone = false;
	// Last write or keep-alive the client saw, so keep-alives stay one per
	// keepAliveMs even when the loop wakes more often for the idle deadline.
	let lastClientActivity = now();
	let reachedEof = false;
	let readError: unknown = null;
	let upstreamErrorStatus: number | null = null;
	let upstreamRetryAfterMs: number | null = null;
	let upstreamResetsAt: number | undefined;
	let forwardedUpstreamError = false;
	let firstByteSent = false;

	let holding = options.holdPreamble === true;
	const held: SseEvent[] = [];

	const releaseHeld = async (): Promise<void> => {
		holding = false;
		for (const event of held.splice(0)) await writeClient(event);
	};

	const writeClient = async (event: SseEvent): Promise<void> => {
		if (clientGone || options.signal.aborted) {
			clientGone = true;
			return;
		}
		const write = options.sink.write(event);
		if (!(typeof write === "boolean" ? write : await write)) {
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
			if (readError !== null || options.signal.aborted) return;
			const time = now();
			if (
				idleTimeoutMs !== undefined &&
				waitingSince !== null &&
				time >= waitingSince + idleTimeoutMs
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
			let result: IteratorResult<SseEvent>;
			waitingSince = firstByteSent ? now() : null;
			try {
				result = await iterator.next();
			} catch (error) {
				if (readError === null) readError = error;
				break;
			} finally {
				waitingSince = null;
			}
			if (result.done) reachedEof = true;
			if (readError !== null || options.signal.aborted || result.done) break;
			let value = result.value;
			const upstreamError = upstreamSseError(value, options.upstreamResponses === true);
			if (upstreamError !== null) {
				const redact = options.redact ?? redactDiagnostic;
				const data = JSON.stringify(upstreamError.root, (key, entry) => {
					if (/^(?:(?:proxy[-_]?)?authorization|(?:x[-_])?(?:goog[-_])?api[-_]?key|(?:access|refresh|id)[-_]?token|client[-_]?secret|(?:set[-_]?)?cookie)$/i.test(key)) return "[REDACTED]";
					return typeof entry === "string" ? redact(entry) : entry;
				});
				value = { ...value, data };
				upstreamError.message = redact(upstreamError.message);
			}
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
			if (holding && !(upstreamError === null
				? isResponsesPreamble(value)
				: isRetryableUpstreamStatus(upstreamError.status))) await releaseHeld();
			if (upstreamError !== null) {
				if (upstreamError.status !== undefined && options.forwardUpstreamError && (wroteClientEvent || options.forwardFirstUpstreamError)) {
					await writeClient(value);
					forwardedUpstreamError = !clientGone;
				}
				readError = new Error(upstreamError.message);
				upstreamErrorStatus = upstreamError.status ?? null;
				upstreamRetryAfterMs = upstreamError.retryAfterMs ?? null;
				upstreamResetsAt = upstreamError.resetsAt;
				break;
			}
			for (const out of options.translator.push(value)) {
				if (holding) {
					held.push(out);
					continue;
				}
				await writeClient(out);
				if (clientGone) break;
			}
			if (clientGone || options.signal.aborted || options.translator.complete) break;
		}
	} finally {
		clearInterval(timer);
		if (!reachedEof) {
			stall.abort();
			await iterator.return?.(undefined).catch(() => {});
		}
	}

	const end = options.translator.finish();
	if (upstreamErrorStatus === null) {
		if (end.events.length > 0) await releaseHeld();
		for (const out of end.events) {
			await writeClient(out);
			if (clientGone) break;
		}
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
		upstreamRetryAfterMs,
		...(upstreamResetsAt === undefined ? {} : { upstreamResetsAt }),
		forwardedUpstreamError,
	};
}

export function formatMs(ms: number): string {
	return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

// Reads a bounded non-stream binary body without UTF-8 conversion.
export async function readAllBytes(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	limit = 64 * 1024 * 1024,
	onProgress?: () => void,
): Promise<Uint8Array> {
	const reader = body.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		if (signal.aborted) onAbort();
		signal.throwIfAborted();
		for (;;) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			if (value.byteLength > 0) onProgress?.();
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
	onProgress?: () => void,
): Promise<string> {
	const reader = body.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const decoder = new TextDecoder();
	let out = "";
	try {
		if (signal.aborted) onAbort();
		signal.throwIfAborted();
		for (;;) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			if (value.byteLength > 0) onProgress?.();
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
