// SSE forwarding for the /v1 pipeline: pulls upstream SSE events through the
// stream translator into the client sink, sends comment keep-alives while the
// stream is quiet, and accumulates capped copies for the call artifact.
import { encodeSse, parseSse, type SseEvent } from "../protocols/sse.ts";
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
};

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
}): Promise<StreamPumpResult> {
	const keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
	const now = options.now ?? (() => Date.now());
	const limit = options.artifactLimit ?? ARTIFACT_TEXT_LIMIT;
	const decoder = new TextDecoder();
	const iterator = parseSse(options.upstream, options.signal)[Symbol.asyncIterator]();
	const clientEvents: SseEvent[] = [];
	const rawParts: string[] = [];
	let rawLength = 0;
	let clientLength = 0;
	let wroteClientEvent = false;
	let clientGone = false;
	let lastClientWrite = now();
	let pending: Promise<IteratorResult<SseEvent>> | null = iterator.next();
	let readError: unknown = null;
	let firstByteSent = false;

	const writeClient = (event: SseEvent): void => {
		if (clientGone) return;
		if (!options.sink.write(event)) {
			clientGone = true;
			return;
		}
		wroteClientEvent = true;
		lastClientWrite = now();
		if (clientLength < limit) {
			clientEvents.push(event);
			clientLength += event.data.length + (event.event?.length ?? 0);
		}
		options.onClientEvent?.();
	};

	try {
		for (;;) {
			if (pending === null) break;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const tick = new Promise<{ kind: "tick" }>((resolve) => {
				timer = setTimeout(() => resolve({ kind: "tick" }), keepAliveMs);
				timer.unref?.();
			});
			let winner: { kind: "next"; result: IteratorResult<SseEvent> } | { kind: "tick" };
			try {
				winner = await Promise.race([
					pending.then((result) => ({ kind: "next" as const, result })),
					tick,
				]);
			} catch (error) {
				readError = error;
				break;
			}
			clearTimeout(timer);
			if (winner.kind === "tick") {
				if (!wroteClientEvent || now() - lastClientWrite >= keepAliveMs) {
					options.sink.keepAlive();
				}
				continue;
			}
			if (winner.kind !== "next") continue;
			const result: IteratorResult<SseEvent> = winner.result;
			const done: boolean = result.done === true;
			pending = done ? null : iterator.next();
			if (done) break;
			const value = result.value as SseEvent;
			if (!firstByteSent) {
				firstByteSent = true;
				options.onFirstByte?.();
			}
			if (rawLength < limit) {
				const raw = decoder.decode(encodeSse(value));
				rawParts.push(raw);
				rawLength += raw.length;
			}
			for (const out of options.translator.push(value)) {
				writeClient(out);
				if (clientGone) break;
			}
			if (clientGone) break;
		}
	} finally {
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
	};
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
