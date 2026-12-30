// /v1 pipeline facade: prepares requests, delegates the attempt loop to
// loop.ts, and adapts outcomes to JSON or SSE responses.
import type { ClientProtocol } from "../protocols/types.ts";
import type { SseEvent } from "../protocols/sse.ts";
import { responsesFailure } from "../protocols/openai-responses/failure.ts";
import { clientError, isCodexResponsesClient, limitResetAt, streamErrorEvent } from "./errors.ts";
import { ModelBackoff } from "./retry-wait.ts";
import { PipelineTimings } from "./timings.ts";
import { ResponseProcessingError, runAttempts, type LoopResult } from "./loop.ts";
import {
	message,
	type AttemptExec,
	type AttemptOutcome,
} from "./outcomes.ts";
import {
	prepareRequest,
	type PipelineInput,
	type Prepared,
} from "./prepare.ts";
import { KEEP_ALIVE_MS, pumpStream, readAllBytes, readAllText, type StreamSink } from "./stream.ts";
import {
	createSelectorCache,
	firstByteTimeoutMs,
	MAX_STREAM_CONTINUATIONS,
	MAX_STREAM_REPLAYS,
	streamIdleTimeoutMs,
	type PipelineDeps,
} from "./deps.ts";
import { createUsageTracker } from "../routing/usage.ts";
import { createModelListing } from "./models.ts";

export type { PipelineInput } from "./prepare.ts";

export type JsonOutcome = {
	kind: "json";
	status: number;
	body: unknown;
	retryAfterSeconds: number | null;
	resetsAt?: number;
};

export type StreamResult =
	| { kind: "done" }
	| { kind: "error"; status: number; message: string; retryAfterSeconds: number | null; resetsAt?: number };

export type ModelListEntry = {
	id: string;
	object: "model";
	created: number;
	owned_by: string;
	capabilities?: readonly string[];
	input_modalities?: readonly string[];
};

export type MediaOutcome =
	| { kind: "media"; status: number; contentType: string; body: Uint8Array }
	| JsonOutcome
	| { kind: "cancelled" };

export type Pipeline = {
	timings?: PipelineTimings;
	handleJson(input: PipelineInput): Promise<JsonOutcome | { kind: "cancelled" }>;
	handleMedia(input: PipelineInput): Promise<MediaOutcome>;
	handleStream(input: PipelineInput, sink: StreamSink): Promise<StreamResult>;
	listModels(signal?: AbortSignal): Promise<ModelListEntry[]>;
};

const JSON_BODY_LIMIT = 64 * 1024 * 1024;

function headerValue(
	headers: Readonly<Record<string, string | readonly string[] | undefined>>,
	name: string,
): string | undefined {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== name || value === undefined) continue;
		return typeof value === "string" ? value : value[0];
	}
	return undefined;
}

function prepareOrError(
	deps: PipelineDeps,
	input: PipelineInput,
): { ok: true; prepared: Prepared } | { ok: false; status: number; message: string } {
	const result = prepareRequest(deps, input);
	if (result.ok) return { ok: true, prepared: result.prepared };
	return { ok: false, status: result.error.status, message: result.error.message };
}

function toJsonOutcome(
	protocol: ClientProtocol,
	result: LoopResult,
	successBody: unknown,
	codexClient: boolean,
): JsonOutcome | { kind: "cancelled" } {
	if (result.kind === "cancelled") return { kind: "cancelled" };
	if (result.kind === "success") {
		return { kind: "json", status: result.status, body: successBody, retryAfterSeconds: null };
	}
	const err = clientError(protocol, result.status, result.message, result.retryAfterSeconds, result.resetsAt, codexClient);
	return {
		kind: "json",
		status: err.status,
		body: err.body,
		retryAfterSeconds: err.retryAfterSeconds,
		...(result.resetsAt === undefined ? {} : { resetsAt: result.resetsAt }),
	};
}

export function createPipeline(deps: PipelineDeps): Pipeline {
	const now = deps.now ?? (() => Date.now());
	const { db } = deps;
	const usage = deps.usage ?? createUsageTracker();
	const backoff = new ModelBackoff();
	const timings = new PipelineTimings();
	const selectors = createSelectorCache(db, now, { usage, secrets: deps.secrets });

	return {
		timings,
		async handleJson(input) {
			const preparedResult = prepareOrError(deps, input);
			if (!preparedResult.ok) {
				const err = clientError(input.protocol, preparedResult.status, preparedResult.message, null);
				return { kind: "json", status: err.status, body: err.body, retryAfterSeconds: null };
			}
			const prepared = preparedResult.prepared;
			let successBody: unknown = null;
			const exec: AttemptExec = async ({ upstream, signal, onBodyProgress }) => {
				const text = upstream.body === null ? "" : await readAllText(upstream.body, signal, JSON_BODY_LIMIT, onBodyProgress);
				let parsedBody: unknown;
				try {
					parsedBody = JSON.parse(text);
				} catch {
					return { kind: "network", message: "upstream returned a non-JSON response" };
				}
				if (prepared.upstreamProtocol === "openai-responses") {
					const failure = responsesFailure(parsedBody);
					if (failure !== null) {
						const resetsAt = failure.resetsAt ?? limitResetAt(failure.status, failure.retryAfterMs, now());
						return {
							kind: "http",
							status: failure.status,
							retryAfterMs: failure.retryAfterMs,
							...(resetsAt === undefined ? {} : { resetsAt }),
							bodyText: failure.message,
							upstreamResponse: parsedBody,
						};
					}
				}
				try {
					const translated = prepared.translator.response(parsedBody, {
						model: prepared.parsed.model,
						stream: false,
						clientRequest: prepared.body,
					});
					successBody = translated.body;
					return {
						kind: "success",
						status: upstream.status,
						usage: translated.usage,
						clientResponse: translated.body,
						upstreamResponse: parsedBody,
					};
				} catch {
					throw new ResponseProcessingError();
				}
			};
			const result = await runAttempts({
				backoff, timings,
				deps,
				prepared,
				input,
				exec,
				selector: selectors.for(prepared.parsed.provider),
				usage,
				now,
				firstByteTimeoutMs: deps.firstByteTimeoutMs ?? firstByteTimeoutMs(db),
			});
			return toJsonOutcome(
				input.protocol,
				result,
				successBody,
				isCodexResponsesClient(headerValue(input.headers, "user-agent"), headerValue(input.headers, "originator")),
			);
		},

		async handleMedia(input) {
			const preparedResult = prepareOrError(deps, input);
			if (!preparedResult.ok) {
				const err = clientError(input.protocol, preparedResult.status, preparedResult.message, null);
				return { kind: "json", status: err.status, body: err.body, retryAfterSeconds: null };
			}
			const prepared = preparedResult.prepared;
			let media: Extract<MediaOutcome, { kind: "media" }> | null = null;
			const exec: AttemptExec = async ({ upstream, signal, onBodyProgress }) => {
				if (upstream.body === null) return { kind: "network", message: "upstream returned no body" };
				let bytes: Uint8Array;
				try {
					bytes = await readAllBytes(upstream.body, signal, deps.mediaBodyLimit ?? JSON_BODY_LIMIT, onBodyProgress);
				} catch (error) {
					return { kind: "network", message: message(error) };
				}
				const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
				media = { kind: "media", status: upstream.status, contentType, body: bytes };
				const artifact = { contentType, byteLength: bytes.byteLength };
				return {
					kind: "success",
					status: upstream.status,
					usage: null,
					clientResponse: artifact,
					upstreamResponse: artifact,
				};
			};
			const result = await runAttempts({
				backoff, timings,
				deps,
				prepared,
				input,
				exec,
				selector: selectors.for(prepared.parsed.provider),
				usage,
				now,
				firstByteTimeoutMs: deps.firstByteTimeoutMs ?? firstByteTimeoutMs(db),
			});
			if (result.kind === "success") {
				if (media === null) throw new Error("media attempt succeeded without a response");
				return media;
			}
			return toJsonOutcome(
				input.protocol,
				result,
				null,
				isCodexResponsesClient(headerValue(input.headers, "user-agent"), headerValue(input.headers, "originator")),
			);
		},

		async handleStream(input, sink) {
			const preparedResult = prepareOrError(deps, input);
			if (!preparedResult.ok) {
				return {
					kind: "error",
					status: preparedResult.status,
					message: preparedResult.message,
					retryAfterSeconds: null,
				};
			}
			const prepared = preparedResult.prepared;
			let eventSeq = 0;
			const countingSink: StreamSink = {
				get committed() {
					return sink.committed;
				},
				write(event) {
					eventSeq += 1;
					return sink.write(event);
				},
				keepAlive() {
					sink.keepAlive();
				},
				flush: () => sink.flush?.(),
			};
			const fbTimeoutMs = deps.firstByteTimeoutMs ?? firstByteTimeoutMs(db, prepared.parsed.provider);
			const kaMs = deps.keepAliveMs ?? KEEP_ALIVE_MS;
			const idleMs = deps.streamIdleTimeoutMs ?? streamIdleTimeoutMs(db);
			let replaysLeft = MAX_STREAM_REPLAYS;
			let continuationsLeft = MAX_STREAM_CONTINUATIONS;
			const canRewrite = prepared.upstreamProtocol === "openai-chat";
			const upstreamResponses = prepared.upstreamProtocol === "openai-responses";
			const forwardUpstreamError = upstreamResponses && input.protocol === "openai-responses";
			let forwardedUpstreamError = false;
			const exec: AttemptExec = async ({ upstream, signal, onClientEvent, onFirstByte, redact }) => {
				if (upstream.body === null) {
					return { kind: "network", message: "upstream returned no body" };
				}
				const streamTranslator = prepared.translator.stream({
					model: prepared.parsed.model,
					stream: true,
					clientRequest: prepared.body,
				});
				const pumped = await pumpStream({
					upstream: upstream.body,
					translator: streamTranslator,
					redact,
					sink: countingSink,
					signal,
					keepAliveMs: kaMs,
					now,
					onClientEvent,
					onFirstByte,
					idleTimeoutMs: idleMs,
					upstreamResponses,
					forwardUpstreamError,
					forwardFirstUpstreamError: input.codexSocket !== undefined,
					// A socket turn is pinned to its account, so it cannot swap.
					holdPreamble: upstreamResponses && input.codexSocket === undefined,
				});
				if (pumped.clientGone || (signal.aborted && !streamTranslator.complete && !pumped.forwardedUpstreamError)) return { kind: "cancelled" };
				if (pumped.upstreamErrorStatus !== null) {
					forwardedUpstreamError = pumped.forwardedUpstreamError;
					const resetsAt = pumped.upstreamResetsAt ?? limitResetAt(pumped.upstreamErrorStatus, pumped.upstreamRetryAfterMs, now());
					return {
						kind: "http",
						status: pumped.upstreamErrorStatus,
						retryAfterMs: pumped.upstreamRetryAfterMs,
						...(resetsAt === undefined ? {} : { resetsAt }),
						bodyText: input.codexSocket === undefined ? message(pumped.readError) : "Codex upstream rejected the WebSocket turn",
						upstreamResponse: pumped.rawText,
						clientResponse: pumped.wroteClientEvent ? pumped.clientEvents : undefined,
					};
				}
				const truncated = async (summary: string, reason: string): Promise<AttemptOutcome> => {
					const base = {
						kind: "stream_truncated" as const,
						summary,
						clientResponse: pumped.clientEvents as SseEvent[],
						upstreamResponse: pumped.rawText,
					};
					if (!pumped.wroteClientEvent) return { ...base, committed: false };
					// Reasoning only: a short notice bridges a replay.
					const notice = replaysLeft > 0 ? (streamTranslator.replayNotice?.(reason) ?? null) : null;
					if (notice !== null) {
						replaysLeft -= 1;
						for (const event of notice) {
							if (!await countingSink.write(event)) return { kind: "cancelled" };
						}
						return { ...base, committed: false, retryWith: canRewrite ? { assistantContent: null } : undefined };
					}
					// Answer text but no tool call: the next account continues
					// the turn with that text as the assistant's message.
					const partial =
						canRewrite && continuationsLeft > 0 ? (streamTranslator.continuation?.() ?? null) : null;
					if (partial !== null) {
						continuationsLeft -= 1;
						return { ...base, committed: false, retryWith: { assistantContent: partial.content } };
					}
					return { ...base, committed: true };
				};
				// The translator owns protocol completion, including recovery of
				// a complete tool call. EOF or a transport stall alone isn't terminal.
				if (pumped.readError !== null && !pumped.terminated) {
					if (!pumped.wroteClientEvent) return { kind: "network", message: message(pumped.readError) };
					const reason = redact(message(pumped.readError));
					return truncated(`upstream stream failed: ${reason}`, reason);
				}
				if (!pumped.terminated) {
					return truncated("upstream stream ended before the terminal frame", "upstream stream ended early");
				}
				return {
					kind: "success",
					status: upstream.status,
					usage: pumped.usage,
					clientResponse: pumped.clientEvents,
					upstreamResponse: pumped.rawText,
				};
			};
			const result = await runAttempts({
				backoff, timings,
				deps,
				prepared,
				input,
				exec,
				selector: selectors.for(prepared.parsed.provider),
				usage,
				now,
				keepAlive: () => countingSink.keepAlive(),
				firstByteTimeoutMs: fbTimeoutMs,
				keepAliveMs: kaMs,
			});
			if (result.kind === "cancelled" || result.kind === "success") return { kind: "done" };
			if (forwardedUpstreamError && input.codexSocket === undefined) {
				countingSink.flush?.();
				return { kind: "done" };
			}
			// Post-commit failures (keep-alive sent or client bytes written)
			// must end as an SSE error event, not an HTTP status.
			if (countingSink.committed || result.wroteClientEvent) {
				if (input.codexSocket !== undefined) {
					return {
						kind: "error",
						status: result.status,
						message: result.message,
						retryAfterSeconds: result.retryAfterSeconds,
						...(result.resetsAt === undefined ? {} : { resetsAt: result.resetsAt }),
					};
				}
				const codex = isCodexResponsesClient(
					headerValue(prepared.headers, "user-agent"),
					headerValue(prepared.headers, "originator"),
				);
				await countingSink.write(
					streamErrorEvent(input.protocol, result.status, result.message, eventSeq, codex, result.resetsAt),
				);
				countingSink.flush?.();
				return { kind: "done" };
			}
			const streamResult: Extract<StreamResult, { kind: "error" }> = {
				kind: "error",
				status: result.status,
				message: result.message,
				retryAfterSeconds: result.retryAfterSeconds,
			};
			if (result.resetsAt !== undefined) streamResult.resetsAt = result.resetsAt;
			return streamResult;
		},

		listModels: createModelListing(deps, now),
	};
}
