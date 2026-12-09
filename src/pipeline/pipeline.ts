// /v1 pipeline facade: prepares requests, delegates the attempt loop to
// loop.ts, and adapts outcomes to JSON or SSE responses.
import type { ProviderId } from "../domain/ids.ts";
import type { ClientProtocol } from "../protocols/types.ts";
import type { SseEvent } from "../protocols/sse.ts";
import { credentialFor } from "../credentials/store.ts";
import { getProvider, listProviderModels, listProviders } from "../storage/providers.ts";
import { responsesFailure } from "../protocols/openai-responses/failure.ts";
import { clientError, isCodexResponsesClient, streamErrorEvent } from "./errors.ts";
import { runAttempts, type LoopResult } from "./loop.ts";
import {
	message,
	parseJsonOrText,
	type AttemptExec,
	type AttemptOutcome,
} from "./outcomes.ts";
import {
	loadCandidates,
	prepareRequest,
	resolveProviderName,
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
import { mediaCapabilities } from "../providers/media.ts";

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
	capabilities?: readonly string[];
};

export type MediaOutcome =
	| { kind: "media"; status: number; contentType: string; body: Uint8Array }
	| JsonOutcome
	| { kind: "cancelled" };

export type Pipeline = {
	handleJson(input: PipelineInput): Promise<JsonOutcome | { kind: "cancelled" }>;
	handleMedia(input: PipelineInput): Promise<MediaOutcome>;
	handleStream(input: PipelineInput, sink: StreamSink): Promise<StreamResult>;
	listModels(signal?: AbortSignal): Promise<ModelListEntry[]>;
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
	type Discovery = { revision: string; at: number; entries: ModelListEntry[] };
	const modelsCache = new Map<ProviderId, Discovery>();

	return {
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
						return { kind: "http", status: failure.status, retryAfterMs: null, bodyText: failure.message, upstreamResponse: parsedBody };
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
			return toJsonOutcome(input.protocol, result, null);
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
			const idleMs = deps.streamIdleTimeoutMs ?? streamIdleTimeoutMs(db);
			let replaysLeft = MAX_STREAM_REPLAYS;
			let continuationsLeft = MAX_STREAM_CONTINUATIONS;
			const canRewrite = prepared.upstreamProtocol === "openai-chat";
			const upstreamResponses = prepared.upstreamProtocol === "openai-responses";
			const forwardUpstreamError = upstreamResponses && input.protocol === "openai-responses";
			let forwardedUpstreamError = false;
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
					idleTimeoutMs: idleMs,
					upstreamResponses,
					forwardUpstreamError,
					forwardFirstUpstreamError: input.codexSocket !== undefined,
				});
				if (pumped.clientGone || signal.aborted) return { kind: "cancelled" };
				if (pumped.upstreamErrorStatus !== null) {
					forwardedUpstreamError = pumped.forwardedUpstreamError;
					return {
						kind: "http",
						status: pumped.upstreamErrorStatus,
						retryAfterMs: null,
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
					const reason = message(pumped.readError);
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
				if (input.codexSocket !== undefined) return { kind: "error", status: result.status, message: result.message, retryAfterSeconds: result.retryAfterSeconds };
				const codex = isCodexResponsesClient(
					headerValue(prepared.headers, "user-agent"),
					headerValue(prepared.headers, "originator"),
				);
				await countingSink.write(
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

		async listModels(clientSignal) {
			const discovered = new Map<ProviderId, Discovery>();
			const providers = listProviders(db);
			const providerIds = new Set(providers.map(({ id }) => id));
			for (const provider of modelsCache.keys()) {
				if (!providerIds.has(provider)) modelsCache.delete(provider);
			}
			for (const { id: provider } of providers) {
				clientSignal?.throwIfAborted();
				const record = getProvider(db, provider);
				if (record === null || !record.enabled) continue;
				const candidates = loadCandidates(db, provider).filter((c) => c.account.enabled);
				if (candidates.length === 0) continue;
				const cached = modelsCache.get(provider);
				if (cached !== undefined && cached.revision === record.configRevision && now() - cached.at < MODELS_CACHE_TTL_MS) {
					discovered.set(provider, cached);
					continue;
				}
				try {
					const executor = deps.executors.get(provider);
					if (executor === undefined) continue;
					const account = candidates[0]!.account;
					const timeout = AbortSignal.timeout(MODELS_TIMEOUT_MS);
					const signal = clientSignal === undefined ? timeout : AbortSignal.any([clientSignal, timeout]);
					const ctx = {
						account,
						credential: credentialFor(
							{ db, secrets: deps.secrets, fetch: deps.oauthFetch, now },
							account,
							signal,
						),
						signal,
					};
					const ids = await executor.listModels(ctx);
					signal.throwIfAborted();
					if (getProvider(db, provider)?.configRevision !== record.configRevision) continue;
					const created = Math.floor(now() / 1000);
					const entries = ids.map((id) => {
						const capabilities = mediaCapabilities(provider, id);
						return {
							id: `${provider}/${id}`,
							object: "model" as const,
							created,
							owned_by: String(provider),
							...(capabilities.length === 0 ? {} : { capabilities }),
						};
					});
					const result = { revision: record.configRevision, at: now(), entries };
					modelsCache.set(provider, result);
					discovered.set(provider, result);
				} catch {
					// A provider whose model list fails is skipped, not fatal.
				}
			}
			clientSignal?.throwIfAborted();
			// Read switches after all discovery awaits: an earlier provider can
			// change while a later provider's upstream catalog is loading.
			const out: ModelListEntry[] = [];
			for (const [provider, { revision, entries }] of discovered) {
				if (resolveProviderName(db, provider) !== provider) continue;
				const current = getProvider(db, provider);
				if (current === null || !current.enabled || current.configRevision !== revision) continue;
				const disabled = new Set<string>();
				for (const { model, enabled } of listProviderModels(db, provider)) {
					if (!enabled) disabled.add(`${provider}/${model}`);
				}
				for (const entry of entries) {
					if (!disabled.has(entry.id)) out.push(entry);
				}
			}
			return out.sort((a, b) => a.id.localeCompare(b.id));
		},
	};
}
