// /v1 pipeline facade: prepares requests, delegates the attempt loop to
// loop.ts, and adapts outcomes to JSON or SSE responses.
import type { ProviderId } from "../domain/ids.ts";
import type { ClientProtocol } from "../protocols/types.ts";
import type { SseEvent } from "../protocols/sse.ts";
import { credentialFor } from "../credentials/store.ts";
import { getProvider } from "../storage/providers.ts";
import { clientError, isCodexResponsesClient, streamErrorEvent } from "./errors.ts";
import { runAttempts, type LoopResult } from "./loop.ts";
import {
	message,
	parseJsonOrText,
	type AttemptExec,
} from "./outcomes.ts";
import {
	loadCandidates,
	prepareRequest,
	type PipelineInput,
	type Prepared,
} from "./prepare.ts";
import { KEEP_ALIVE_MS, pumpStream, readAllText, type StreamSink } from "./stream.ts";
import { createSelectorCache, firstByteTimeoutMs, type PipelineDeps } from "./deps.ts";
import { createUsageTracker } from "../routing/usage.ts";

export type { PipelineInput } from "./prepare.ts";

export type JsonOutcome = {
	kind: "json";
	status: number;
	body: unknown;
	retryAfterSeconds: number | null;
};

export type StreamResult =
	| { kind: "done" }
	| { kind: "error"; status: number; message: string; retryAfterSeconds: number | null };

export type ModelListEntry = {
	id: string;
	object: "model";
	created: number;
	owned_by: string;
};

export type Pipeline = {
	handleJson(input: PipelineInput): Promise<JsonOutcome | { kind: "cancelled" }>;
	handleStream(input: PipelineInput, sink: StreamSink): Promise<StreamResult>;
	listModels(): Promise<ModelListEntry[]>;
};

const MODELS_CACHE_TTL_MS = 10 * 60_000;
const MODELS_TIMEOUT_MS = 30_000;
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

function toJsonOutcome(protocol: ClientProtocol, result: LoopResult, successBody: unknown): JsonOutcome | { kind: "cancelled" } {
	if (result.kind === "cancelled") return { kind: "cancelled" };
	if (result.kind === "success") {
		return { kind: "json", status: result.status, body: successBody, retryAfterSeconds: null };
	}
	const err = clientError(protocol, result.status, result.message, result.retryAfterSeconds);
	return { kind: "json", status: err.status, body: err.body, retryAfterSeconds: err.retryAfterSeconds };
}

export function createPipeline(deps: PipelineDeps): Pipeline {
	const now = deps.now ?? (() => Date.now());
	const { db } = deps;
	const usage = deps.usage ?? createUsageTracker();
	const selectors = createSelectorCache(db, now, { usage, secrets: deps.secrets });
	const modelsCache = new Map<ProviderId, { at: number; entries: ModelListEntry[] }>();

	return {
		async handleJson(input) {
			const preparedResult = prepareOrError(deps, input);
			if (!preparedResult.ok) {
				const err = clientError(input.protocol, preparedResult.status, preparedResult.message, null);
				return { kind: "json", status: err.status, body: err.body, retryAfterSeconds: null };
			}
			const prepared = preparedResult.prepared;
			let successBody: unknown = null;
			const exec: AttemptExec = async ({ upstream, signal, onFirstByte }) => {
				// Headers arrived, so the upstream is answering. A long non-stream
				// generation is legitimate; only the wait for headers is timed.
				onFirstByte();
				const text = upstream.body === null ? "" : await readAllText(upstream.body, signal, JSON_BODY_LIMIT);
				let parsedBody: unknown;
				try {
					parsedBody = JSON.parse(text);
				} catch {
					return { kind: "network", message: "upstream returned a non-JSON response" };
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
				} catch (error) {
					return { kind: "network", message: `response translation failed: ${message(error)}` };
				}
			};
			const result = await runAttempts({
				deps,
				prepared,
				input,
				exec,
				selector: selectors.for(prepared.parsed.provider),
				usage,
				now,
				firstByteTimeoutMs: deps.firstByteTimeoutMs ?? firstByteTimeoutMs(db),
			});
			return toJsonOutcome(input.protocol, result, successBody);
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
			const fbTimeoutMs = deps.firstByteTimeoutMs ?? firstByteTimeoutMs(db);
			const kaMs = deps.keepAliveMs ?? KEEP_ALIVE_MS;
			const exec: AttemptExec = async ({ upstream, signal, onClientEvent, onFirstByte }) => {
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
					sink: countingSink,
					signal,
					keepAliveMs: kaMs,
					now,
					onClientEvent,
					onFirstByte,
				});
				if (pumped.clientGone || signal.aborted) return { kind: "cancelled" };
				const base = {
					clientResponse: pumped.clientEvents as SseEvent[],
					upstreamResponse: pumped.rawText,
				};
				if (pumped.readError !== null) {
					if (pumped.wroteClientEvent) {
						return {
							kind: "stream_truncated",
							summary: `upstream stream failed: ${message(pumped.readError)}`,
							committed: true,
							...base,
						};
					}
					return { kind: "network", message: message(pumped.readError) };
				}
				if (!pumped.terminated) {
					return {
						kind: "stream_truncated",
						summary: "upstream stream ended before the terminal frame",
						committed: pumped.wroteClientEvent,
						...base,
					};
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
			// Post-commit failures (keep-alive sent or client bytes written)
			// must end as an SSE error event, not an HTTP status.
			if (countingSink.committed || result.wroteClientEvent) {
				const codex = isCodexResponsesClient(
					headerValue(prepared.headers, "user-agent"),
					headerValue(prepared.headers, "originator"),
				);
				countingSink.write(
					streamErrorEvent(input.protocol, result.status, result.message, eventSeq, codex),
				);
				countingSink.flush?.();
				return { kind: "done" };
			}
			return {
				kind: "error",
				status: result.status,
				message: result.message,
				retryAfterSeconds: result.retryAfterSeconds,
			};
		},

		async listModels() {
			const out: ModelListEntry[] = [];
			for (const [provider, executor] of deps.executors) {
				const record = getProvider(db, provider);
				if (record !== null && !record.enabled) continue;
				const candidates = loadCandidates(db, provider).filter((c) => c.account.enabled);
				if (candidates.length === 0) continue;
				const cached = modelsCache.get(provider);
				if (cached !== undefined && now() - cached.at < MODELS_CACHE_TTL_MS) {
					out.push(...cached.entries);
					continue;
				}
				try {
					const account = candidates[0]!.account;
					const ctx = {
						account,
						credential: credentialFor(
							{ db, secrets: deps.secrets, fetch: deps.oauthFetch, now },
							account,
						),
						signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
					};
					const ids = await executor.listModels(ctx);
					const created = Math.floor(now() / 1000);
					const entries = ids.map((id) => ({
						id: `${provider}/${id}`,
						object: "model" as const,
						created,
						owned_by: String(provider),
					}));
					modelsCache.set(provider, { at: now(), entries });
					out.push(...entries);
				} catch {
					// A provider whose model list fails is skipped, not fatal.
				}
			}
			return out.sort((a, b) => a.id.localeCompare(b.id));
		},
	};
}
