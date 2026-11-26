import { fetch, type Dispatcher } from "undici";
import { DirectError, type ErrorCode } from "../domain/errors.ts";
import type { Connection, Credential, UsageDelta } from "../domain/types.ts";
import { applyOutcome, classifyStatus, isRetryable, type KeyOutcome } from "../keys/outcome.ts";
import { selectKey, type KeyCandidate } from "../keys/select.ts";
import type { AttemptRecord, LogStore } from "../logs/store.ts";
import {
	codecs,
	type ChatRequest,
	type ProtocolCodec,
	type Usage,
} from "../protocols/index.ts";
import { arr, rec } from "../protocols/util.ts";
import type { ReasoningCache } from "../reasoning/cache.ts";
import {
	captureFromChat,
	modesActive,
	planForRoute,
	reasoningScope,
	type ReasoningReplayContext,
} from "../reasoning/replay.ts";
import { localDay, localHour } from "../usage/day.ts";
import { computeTps } from "../usage/tps.ts";
import { connectionKey, credentialKey, type Repo } from "../storage/repo.ts";
import type { AdapterRegistry, PreparedRequest } from "../providers/adapter.ts";
import { upstreamCodecFor } from "../providers/adapter.ts";
import { directDispatcher } from "../net/proxy.ts";
import { upstreamForConnection, type ResolvedRoute } from "./resolve.ts";
import type { AffinityStore } from "../routing/affinity.ts";
import { routeLabel, writeClientError, readBodyPrefix } from "./errors.ts";
import { sanitizeMessage } from "./sanitize.ts";
import { OAUTH_PROVIDER_IDS } from "../accounts/health.ts";
import { runUpstreamStream } from "./stream.ts";
import type { ClientSink } from "./sink.ts";

export type PipelineDeps = {
	repo: Repo;
	adapters: AdapterRegistry;
	dispatcher: (c: Connection) => Dispatcher | undefined;
	now: () => number;
	random: () => number;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	logs: LogStore;
	tz: string;
	usage: (d: UsageDelta, failed: boolean) => void;
	reasoning?: ReasoningCache;
	affinity?: AffinityStore;
	// Fire-and-forget account signals; they must never delay or change the
	// response. auth-failed only fires for OAuth provider connections.
	onAccountAuthFailed?: (providerId: string, connectionId: string) => void;
	onRateLimited?: (providerId: string, connectionId: string) => void;
};

export type PipelineRequest = {
	requestId: string;
	client: string;
	route: ResolvedRoute;
	body: unknown;
	stream: boolean;
	signal: AbortSignal;
	sink: ClientSink;
};

type AttemptResult = {
	outcome: KeyOutcome;
	httpStatus: number | null;
	kind: "ok" | "retry" | "fatal" | "committed-error" | "abort";
	error?: DirectError;
	code?: ErrorCode;
	message?: string;
	usage?: Usage | null;
	firstTokenAt?: number | null;
	assistant?: unknown;
};

const encoder = new TextEncoder();

export async function executeRequest(
	req: PipelineRequest,
	deps: PipelineDeps,
): Promise<void> {
	const { route, sink, signal } = req;
	const startedMs = deps.now();
	const clientCodec: ProtocolCodec = codecs[route.clientProtocol];
	const adapter = deps.adapters.forProvider(route.provider);
	const pooled = route.pool.length > 1;

	// The request walks route.pool in order. `pm` always describes the pool
	// member currently being attempted; per-connection fields (key policy,
	// upstream protocol/base URL, dispatcher, replay scope, log attribution)
	// are recomputed when the pool advances.
	type PoolMember = {
		conn: Connection;
		connKey: string;
		policy: Connection["keyPolicy"];
		route: ResolvedRoute;
		upCodec: ReturnType<typeof upstreamCodecFor>;
		sameProtocol: boolean;
		label: string;
	};
	const memberAt = (index: number): PoolMember => {
		const conn = route.pool[index] ?? route.connection;
		const connKey = connectionKey(route.providerId, conn.id);
		const up = upstreamForConnection(deps.repo, route.provider, conn, route.model);
		const view: ResolvedRoute = {
			...route,
			connectionId: conn.id,
			connection: conn,
			connectionKey: connKey,
			upstreamProtocol: up.upstreamProtocol,
			upstreamBaseUrl: up.upstreamBaseUrl,
		};
		return {
			conn,
			connKey,
			policy: conn.keyPolicy,
			route: view,
			upCodec: upstreamCodecFor(up.upstreamProtocol),
			sameProtocol: route.clientProtocol === up.upstreamProtocol,
			label: routeLabel(view),
		};
	};
	let poolIndex = 0;
	let pm = memberAt(0);

	// Reasoning replay: scope binds cache entries to the current connection +
	// stable session; transcript is the chat-pivot request messages used for
	// turn keys. The chat pivot is parsed lazily on the first attempt that
	// needs it.
	let replayChat: { chat: ChatRequest; transcript: unknown[] } | null = null;
	let replayParsed = false;
	const replayFor = (): { ctx: ReasoningReplayContext; transcript: unknown[] } | null => {
		if (deps.reasoning === undefined) return null;
		if (!replayParsed) {
			replayParsed = true;
			try {
				const chat: ChatRequest = codecs[route.clientProtocol].requestToChat(req.body);
				replayChat = { chat, transcript: arr(chat.messages) };
			} catch {
				replayChat = null;
			}
		}
		if (replayChat === null) return null;
		const modes = planForRoute(pm.route);
		if (!modesActive(modes)) return null;
		return {
			ctx: {
				cache: deps.reasoning,
				scope: reasoningScope(pm.connKey, replayChat.chat),
				modes,
			},
			transcript: replayChat.transcript,
		};
	};
	const replayState: {
		served: { ctx: ReasoningReplayContext; transcript: unknown[] } | null;
	} = { served: null };

	const seq = deps.logs.begin({
		requestId: req.requestId,
		startedAt: new Date(startedMs).toISOString(),
		finishedAt: null,
		client: req.client,
		clientProtocol: route.clientProtocol,
		upstreamProtocol: pm.route.upstreamProtocol,
		providerId: route.providerId,
		connectionId: pm.conn.id,
		credentialLabels: [],
		attempts: 0,
		model: route.model,
		status: "running",
		httpStatus: null,
		latencyMs: null,
		tps: null,
		error: null,
		attemptDetails: [],
	});

	// The conversation for the log viewer, in the chat format every client
	// protocol converts to. A body that does not convert is kept as sent.
	try {
		deps.logs.attach(seq, { request: codecs[route.clientProtocol].requestToChat(req.body) });
	} catch {
		deps.logs.attach(seq, { request: req.body });
	}

	const attempted = new Set<string>();
	const attemptDetails: AttemptRecord[] = [];
	const credentialLabels: string[] = [];
	let attempts = 0;
	let waitedForNext = 0;
	let lastOutcome: KeyOutcome | null = null;
	let lastHttpStatus: number | null = null;
	let lastReason: string | null = null;
	let usageAcc: Usage | null = null;
	let firstTokenAt: number | null = null;
	let lastHttp: number | null = null;
	let usageWritten = false;

	const publishAttempts = () => {
		deps.logs.update(seq, {
			credentialLabels: [...credentialLabels],
			attempts,
			attemptDetails: attemptDetails.map((a) => ({ ...a })),
		});
	};

	const finish = (
		status: "success" | "error" | "cancelled",
		err: { code: string; message: string; retryAfterMs?: number } | null,
	) => {
		const finishedMs = deps.now();
		deps.logs.update(seq, {
			status,
			finishedAt: new Date(finishedMs).toISOString(),
			latencyMs: finishedMs - startedMs,
			httpStatus: lastHttp,
			inputTokens: status === "success" ? (usageAcc?.inputTokens ?? null) : null,
			outputTokens: status === "success" ? (usageAcc?.outputTokens ?? null) : null,
			tps: computeTps(
				status === "success" ? (usageAcc?.outputTokens ?? null) : null,
				startedMs,
				firstTokenAt,
				finishedMs,
			),
			error: err,
		});
	};

	const writeUsage = (failed: boolean) => {
		if (usageWritten) return;
		usageWritten = true;
		const delta: UsageDelta = {
			day: localDay(deps.now(), deps.tz),
			hour: localHour(deps.now(), deps.tz),
			providerId: route.providerId,
			connectionId: pm.conn.id,
			providerLabel: route.provider.name,
			connectionLabel: pm.conn.label,
			model: route.model,
			clientProtocol: route.clientProtocol,
			inputTokens: failed ? null : (usageAcc?.inputTokens ?? null),
			outputTokens: failed ? null : (usageAcc?.outputTokens ?? null),
			cachedInputTokens: failed ? null : (usageAcc?.cachedInputTokens ?? null),
			reasoningTokens: failed ? null : (usageAcc?.reasoningTokens ?? null),
			...(failed ? {} : timingFor(startedMs, firstTokenAt, deps.now(), usageAcc?.outputTokens ?? null)),
		};
		deps.usage(delta, failed);
	};

	const cancelled = () => {
		finish("cancelled", { code: "CLIENT_CLOSED", message: "client closed the connection" });
		writeUsage(true);
	};

	// Per-key ledger: every attempt counts against the key that made it. A
	// client cancel is not the key's failure, so it only counts as an attempt.
	const recordKeyUsage = (cred: Credential, res: AttemptResult) => {
		const at = deps.now();
		const ok = res.kind === "ok";
		const out = ok ? (res.usage?.outputTokens ?? null) : null;
		const t = ok ? timingFor(startedMs, res.firstTokenAt ?? null, at, out) : null;
		try {
			deps.repo.addKeyUsage({
				day: localDay(at, deps.tz),
				at,
				providerId: route.providerId,
				connectionId: pm.conn.id,
				connectionLabel: pm.conn.label,
				credentialId: cred.id,
				credentialLabel: cred.label,
				failed: !ok && res.kind !== "abort",
				inputTokens: ok ? (res.usage?.inputTokens ?? null) : null,
				outputTokens: out,
				genMs: t?.genMs ?? null,
				genOutputTokens: t?.genOutputTokens ?? null,
			});
		} catch {
			// Usage bookkeeping must never fail a request.
		}
	};

	const performAttempt = async (
		cred: Credential,
		credentialId: string,
		attemptNo: number,
	): Promise<AttemptResult> => {
		let secretValue: string | null = null;
		const secret = () => {
			if (secretValue === null) secretValue = deps.repo.readSecret(credentialId);
			return secretValue;
		};

		const replayCtx = replayFor();
		replayState.served = replayCtx;

		let prepared: PreparedRequest;
		try {
			prepared = await adapter.prepareRequest({
				route: pm.route,
				credential: cred,
				secret,
				clientBody: req.body,
				stream: req.stream,
				attempt: attemptNo,
				reasoning: replayCtx?.ctx,
			});
		} catch (e) {
			if (signal.aborted) return { kind: "abort", outcome: { kind: "network-error" }, httpStatus: null };
			// UPSTREAM_ERROR from request preparation is a credential problem
			// (sign-in renewal failed, unreadable or incomplete OAuth state), so
			// it moves on to the next key or account instead of failing the
			// request. Renewal server errors do not count against the key.
			if (e instanceof DirectError && e.code === "UPSTREAM_ERROR") {
				const st = e.detail.upstreamStatus;
				const outcome: KeyOutcome =
					st !== undefined && (st >= 500 || st === 408)
						? { kind: "server-error" }
						: st === 429
							? { kind: "rate-limited", retryAfterMs: null }
							: { kind: "auth-failed" };
				return { kind: "retry", outcome, httpStatus: null, message: e.message };
			}
			if (e instanceof DirectError) {
				return { kind: "fatal", outcome: { kind: "client-error" }, httpStatus: null, error: e };
			}
			return {
				kind: "retry",
				outcome: { kind: "network-error" },
				httpStatus: null,
			};
		}

		// The exact credential sent upstream, used to literal-redact it from any
		// upstream-derived text before it can reach the client or the log.
		if (secretValue === null) {
			try {
				secretValue = deps.repo.readSecret(credentialId);
			} catch {
				// No readable secret: nothing was sent that needs redacting.
			}
		}
		const secrets = secretValue === null || secretValue === "" ? [] : [secretValue];

		let res;
		try {
			res = await fetch(prepared.url, {
				method: "POST",
				headers: prepared.headers,
				body: prepared.body,
				dispatcher: deps.dispatcher(pm.conn) ?? directDispatcher(),
				signal,
			});
		} catch {
			if (signal.aborted) {
				return { kind: "abort", outcome: { kind: "network-error" }, httpStatus: null };
			}
			return { kind: "retry", outcome: { kind: "network-error" }, httpStatus: null };
		}

		const status = res.status;
		lastHttp = status;
		if (signal.aborted) {
			void res.body?.cancel().catch(() => {});
			return { kind: "abort", outcome: { kind: "network-error" }, httpStatus: status };
		}

		if (status < 200 || status >= 300) {
			const retryAfter = res.headers.get("retry-after");
			const outcome = classifyStatus(status, retryAfter, deps.now());
			let text: string | null = null;
			try {
				text = await readBodyPrefix(
					res.body as ReadableStream<Uint8Array> | null,
					4096,
					secrets,
				);
			} catch {
				if (signal.aborted) {
					void res.body?.cancel().catch(() => {});
					return { kind: "abort", outcome: { kind: "network-error" }, httpStatus: status };
				}
				// The error body disconnected mid-read; report the status alone.
			}
			if (!isRetryable(outcome)) {
				const suffix = text === null || text === "" ? "" : `: ${text}`;
				const err = new DirectError(
					status,
					"UPSTREAM_ERROR",
					`${pm.label}: upstream returned ${status}${suffix}`,
					{
						providerId: route.providerId,
						connectionId: pm.conn.id,
						model: route.model,
						upstreamStatus: status,
					},
				);
				return { kind: "fatal", outcome, httpStatus: status, error: err };
			}
			return { kind: "retry", outcome, httpStatus: status, message: text ?? undefined };
		}

		if (req.stream) {
			if (res.body === null) {
				return {
					kind: "retry",
					outcome: { kind: "network-error" },
					httpStatus: status,
				};
			}
			const sr = await runUpstreamStream(res.body as ReadableStream<Uint8Array>, {
				sink,
				signal,
				upstreamCodec: pm.upCodec,
				clientCodec,
				sameProtocol: pm.sameProtocol,
				model: route.model,
				now: deps.now,
				secrets,
				hideUsageChunk: route.clientProtocol === "openai-chat" && !clientAskedForUsage(req.body),
			});
			switch (sr.kind) {
				case "success":
					return {
						kind: "ok",
						outcome: {
							kind: "success",
							inputTokens: sr.usage?.inputTokens ?? null,
							outputTokens: sr.usage?.outputTokens ?? null,
						},
						httpStatus: status,
						usage: sr.usage,
						firstTokenAt: sr.firstTokenAt,
						assistant: sr.assistant,
					};
				case "retryable":
					return { kind: "retry", outcome: sr.outcome, httpStatus: status };
				case "committed-error":
					return {
						kind: "committed-error",
						outcome: sr.outcome,
						httpStatus: status,
						code: sr.code,
						message: sr.message,
					};
				case "abort":
					return { kind: "abort", outcome: { kind: "network-error" }, httpStatus: status };
			}
		}

		// Non-streaming 2xx.
		let text: string;
		try {
			text = await res.text();
		} catch {
			if (signal.aborted) {
				return { kind: "abort", outcome: { kind: "network-error" }, httpStatus: status };
			}
			return { kind: "retry", outcome: { kind: "network-error" }, httpStatus: status };
		}
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			return {
				kind: "retry",
				outcome: { kind: "server-error" },
				httpStatus: status,
			};
		}
		let chat: Record<string, unknown>;
		let usage: Usage;
		try {
			const r = pm.upCodec.responseToChat(json);
			chat = r.chat;
			usage = r.usage;
		} catch {
			return {
				kind: "retry",
				outcome: { kind: "server-error" },
				httpStatus: status,
			};
		}
		const outBody = pm.sameProtocol
			? text
			: JSON.stringify(clientCodec.responseFromChat(chat, route.model));
		sink.start(200, {
			"content-type": res.headers.get("content-type") ?? "application/json",
		});
		sink.write(encoder.encode(outBody));
		sink.end();
		return {
			kind: "ok",
			outcome: {
				kind: "success",
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
			},
			httpStatus: status,
			usage,
			firstTokenAt: null,
			assistant: rec(arr(chat.choices)[0]).message,
		};
	};

	// Main key-attempt loop. Selection and the key-state write are synchronous
	// before any await so concurrent requests see each other.
	while (true) {
		if (signal.aborted) {
			cancelled();
			return;
		}

		const creds = deps.repo.listCredentials(pm.connKey);
		const cands: KeyCandidate[] = creds.map((credential) => ({
			credential,
			state: deps.repo.getKeyState(credentialKey(pm.connKey, credential.id)),
		}));
		const sel = selectKey(cands, pm.policy, {
			now: deps.now(),
			attempted,
			random: deps.random,
		});

		if (sel.kind === "unavailable") {
			// This account cannot serve right now; before writing any error,
			// hand the request to the next pool member. A committed response
			// can never move accounts.
			if (!sink.committed && poolIndex + 1 < route.pool.length) {
				poolIndex += 1;
				pm = memberAt(poolIndex);
				deps.logs.update(seq, { connectionId: pm.conn.id });
				continue;
			}
			let err: DirectError;
			let headers: Record<string, string> = {};
			const pairs = attemptDetails
				.map(
					(a) =>
						`${pooled && a.connectionId !== undefined ? `${a.connectionId}/` : ""}${a.credentialLabel}: ${a.httpStatus ?? a.outcome}`,
				)
				.join(", ");
			const subject = pooled
				? `${route.providerId}: all ${route.pool.length} accounts were tried`
				: pm.label;
			if (attempts === 0) {
				err = new DirectError(
					503,
					"KEYS_UNAVAILABLE",
					`${subject}: no eligible keys (all disabled, invalid, cooling, or exhausted)`,
					{
						providerId: route.providerId,
						connectionId: pm.conn.id,
						model: route.model,
						credentialLabels: creds.map((c) => c.label),
						attempts,
						retryAfterMs: sel.retryAfterMs ?? undefined,
					},
				);
				if (sel.retryAfterMs !== null) {
					headers = { "retry-after": String(Math.ceil(sel.retryAfterMs / 1000)) };
				}
			} else {
				const status = lastOutcome?.kind === "rate-limited" ? 429 : 502;
				err = new DirectError(
					status,
					"ALL_KEYS_FAILED",
					`${subject}: all ${attempts} keys failed${lastReason ? `; last ${lastHttpStatus ?? "error"}: ${lastReason.slice(0, 160)}` : ""} (${pairs})`,
					{
						providerId: route.providerId,
						connectionId: pm.conn.id,
						model: route.model,
						credentialLabels: [...credentialLabels],
						attempts,
						upstreamStatus: lastHttpStatus ?? undefined,
						retryAfterMs:
							lastOutcome?.kind === "rate-limited"
								? (lastOutcome.retryAfterMs ?? undefined)
								: undefined,
					},
				);
			}
			lastHttp = err.status;
			finish("error", {
				code: err.code,
				message: sanitizeMessage(err.message),
				retryAfterMs: err.detail.retryAfterMs,
			});
			writeClientError(sink, clientCodec, err, headers);
			writeUsage(true);
			return;
		}

		const cred = creds.find((c) => credentialKey(pm.connKey, c.id) === sel.credentialId);
		if (cred === undefined) continue;
		attempted.add(sel.credentialId);
		deps.repo.putKeyState(sel.next);
		attempts++;
		credentialLabels.push(cred.label);
		publishAttempts();
		const waitedMs = waitedForNext;
		waitedForNext = 0;

		const res = await performAttempt(cred, sel.credentialId, attempts);

		// Persist the outcome against a fresh read of the key state.
		const fresh = deps.repo.getKeyState(sel.credentialId);
		const newState = applyOutcome(fresh, res.outcome, pm.policy, deps.now());
		deps.repo.putKeyState(newState);
		attemptDetails.push({
			credentialLabel: cred.label,
			connectionId: pm.conn.id,
			outcome: res.outcome.kind,
			httpStatus: res.httpStatus,
			cooldownUntil: newState.cooldownUntil,
			waitedMs,
		});
		recordKeyUsage(cred, res);
		lastOutcome = res.outcome;
		lastHttpStatus = res.httpStatus;
		if (res.kind === "retry") lastReason = res.message ?? null;
		if (res.outcome.kind === "auth-failed" && OAUTH_PROVIDER_IDS.has(route.providerId)) {
			deps.onAccountAuthFailed?.(route.providerId, pm.conn.id);
		} else if (res.outcome.kind === "rate-limited") {
			deps.onRateLimited?.(route.providerId, pm.conn.id);
		}
		publishAttempts();

		if (res.kind === "abort") {
			cancelled();
			return;
		}
		if (res.kind === "ok") {
			if (route.affinityKey !== null && deps.affinity !== undefined) {
				deps.affinity.bind(route.affinityKey, pm.conn.id);
			}
			const served = replayState.served;
			if (served !== null && res.assistant !== undefined) {
				try {
					captureFromChat(
						served.ctx.cache,
						served.ctx.scope,
						res.assistant,
						served.transcript,
						served.ctx.modes,
					);
				} catch {
					// Cache writes must never fail a completed request.
				}
			}
			usageAcc = res.usage ?? null;
			firstTokenAt = res.firstTokenAt ?? null;
			if (res.assistant !== undefined) deps.logs.attach(seq, { response: res.assistant });
			finish("success", null);
			writeUsage(false);
			return;
		}
		if (res.kind === "committed-error") {
			finish("error", {
				code: res.code ?? "UPSTREAM_STREAM_ERROR",
				message: sanitizeMessage(res.message ?? "upstream stream error"),
			});
			writeUsage(true);
			return;
		}
		if (res.kind === "fatal") {
			const err = res.error;
			if (err === undefined) {
				cancelled();
				return;
			}
			finish("error", {
				code: err.code,
				message: sanitizeMessage(err.message),
				retryAfterMs: err.detail.retryAfterMs,
			});
			const headers: Record<string, string> = {};
			if (err.code === "KEYS_UNAVAILABLE" && err.detail.retryAfterMs != null) {
				headers["retry-after"] = String(Math.ceil(err.detail.retryAfterMs / 1000));
			}
			writeClientError(sink, clientCodec, err, headers);
			writeUsage(true);
			return;
		}

		// res.kind === "retry": retryable failure, loop for the next key.
		if (signal.aborted) {
			cancelled();
			return;
		}
		if (!isRetryable(res.outcome)) {
			// Defensive: a non-retryable outcome should have been fatal.
			finish("error", {
				code: "UPSTREAM_ERROR",
				message: sanitizeMessage(`${pm.label}: upstream request failed`),
			});
			writeUsage(true);
			return;
		}

		// Pause before the next attempt only when another attempt can succeed;
		// skip the wait when the pool is already exhausted.
		const peekCands: KeyCandidate[] = deps.repo
			.listCredentials(pm.connKey)
			.map((credential) => ({
				credential,
				state: deps.repo.getKeyState(credentialKey(pm.connKey, credential.id)),
			}));
		const peek = selectKey(peekCands, pm.policy, {
			now: deps.now(),
			attempted,
			random: deps.random,
		});
		if (peek.kind === "selected" && pm.policy.retryDelayMs > 0) {
			const w0 = deps.now();
			try {
				await deps.sleep(pm.policy.retryDelayMs, signal);
			} catch {
				cancelled();
				return;
			}
			waitedForNext = deps.now() - w0;
			if (signal.aborted) {
				cancelled();
				return;
			}
		}
	}
}

// Request time for every completed request; time to first token and
// generation time only when a first token was actually observed (streams).
export function timingFor(
	startedMs: number,
	firstTokenAt: number | null,
	finishedMs: number,
	outputTokens: number | null,
): { latencyMs: number; ttftMs: number | null; genMs: number | null; genOutputTokens: number | null } {
	const measured = firstTokenAt !== null && firstTokenAt >= startedMs;
	return {
		latencyMs: Math.max(0, finishedMs - startedMs),
		ttftMs: measured ? firstTokenAt - startedMs : null,
		genMs: measured && outputTokens !== null && outputTokens > 0 ? Math.max(0, finishedMs - firstTokenAt) : null,
		genOutputTokens: measured && outputTokens !== null && outputTokens > 0 ? outputTokens : null,
	};
}

function clientAskedForUsage(body: unknown): boolean {
	if (typeof body !== "object" || body === null) return false;
	const opts = (body as { stream_options?: unknown }).stream_options;
	return typeof opts === "object" && opts !== null && (opts as { include_usage?: unknown }).include_usage === true;
}
