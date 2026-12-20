// The per-request attempt loop: pick → execute → classify → record → retry,
// ported from cliproxy's conductor execution/selection loops
// (sdk/cliproxy/auth/conductor_execution.go, conductor_selection.go,
// conductor_cooldown.go @ 47f18e4).
import { isDeepStrictEqual } from "node:util";
import type { Account } from "../domain/account.ts";
import type { CallArtifact, FailureCode, StickyTag } from "../domain/call.ts";
import type { AccountId } from "../domain/ids.ts";
import { CredentialTimeoutError, InvalidGrantError, credentialFor, parseCredential } from "../credentials/store.ts";
import { createArtifactCapture, MAX_ARTIFACT_ATTEMPTS } from "../logs/capture.ts";
import { OAuthTokenError } from "../oauth/http.ts";
import { EgressUnavailableError } from "../net/egress.ts";
import { getAccount, loadAccountState, saveAccountState } from "../storage/accounts.ts";
import { getProvider, providerModelEnabled } from "../storage/providers.ts";
import { getSetting } from "../storage/settings.ts";
import { resolve, normalizeRebindOn } from "../routing/bindings.ts";
import type { Selector } from "../routing/selector.ts";
import { redactDiagnostic } from "../credentials/redact.ts";
import type { Credential, UpstreamCall } from "../providers/types.ts";
import { classify } from "../accounts/classify.ts";
import { blockReason } from "../accounts/blocked.ts";
import { createAttemptScope } from "./attempt.ts";
import { withTruncationNote } from "./continuation.ts";
import { withoutRepeatedAssistantText } from "./repetition.ts";
import { finishCall } from "./finish.ts";
import { firstByteTimeoutMs, MAX_ATTEMPTS, maxConcurrent, streamIdleTimeoutMs, type PipelineDeps } from "./deps.ts";
import { retryAfterMs, upstreamErrorMessage } from "./errors.ts";
import {
	enabledAccountCount,
	findAccount,
	loadCandidates,
	providerEnabled,
	withUpstreamModel,
	type PipelineInput,
	type Prepared,
} from "./prepare.ts";
import type { PipelineTimings } from "./timings.ts";
import { isCodexAudioRejection, isModelQueueFull, type ModelBackoff, RETRY_BUDGET_MS, retryDelayMs, waitForRetry } from "./retry-wait.ts";
import { KEEP_ALIVE_MS, readAllText } from "./stream.ts";
import { checkpointAudio, recoverAudio } from "./astra-audio.ts";
import {
	benchDelta,
	message,
	outcomeArtifact,
	outcomeError,
	outcomeFailure,
	outcomeStatus,
	outcomeSummary,
	REQUEST_SCOPED,
	summarize,
	toCallOutcome,
	type AttemptExec,
	type AttemptOutcome,
	type Bench,
} from "./outcomes.ts";

export class ResponseProcessingError extends Error {}

export type LoopResult =
	| { kind: "success"; status: number }
	| {
			kind: "error";
			status: number;
			message: string;
			retryAfterSeconds: number | null;
			failure: FailureCode;
			wroteClientEvent: boolean;
	  }
	| { kind: "cancelled" };
const ERROR_BODY_LIMIT = 256 * 1024;
const ASTRA_AUDIO_TOO_LARGE = "The combined audio input is too large.";
const ASTRA_AUDIO_RECOVERY_FAILED =
	"Astra audio history is too large to recover safely; retry with a shorter audio history.";

function isAstraAudioGuardTarget(
	deps: PipelineDeps,
	prepared: Prepared,
	input: PipelineInput,
	body: unknown,
): body is Record<string, unknown> {
	if (deps.astraAudioGuard !== true || input.codexSocket !== undefined || input.protocol !== "openai-responses") return false;
	if (prepared.parsed.provider !== "codex" || prepared.parsed.model !== "gpt-6.3-astra" || prepared.upstreamProtocol !== "openai-responses") return false;
	if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
	return !("previous_response_id" in body) || body.previous_response_id == null;
}

function isAstraAudioTooLarge(bodyText: string): boolean {
	if (bodyText.trim() === ASTRA_AUDIO_TOO_LARGE) return true;
	try {
		const body: unknown = JSON.parse(bodyText);
		if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
		const error = (body as Record<string, unknown>).error;
		return typeof error === "object" && error !== null && !Array.isArray(error) &&
			(error as Record<string, unknown>).message === ASTRA_AUDIO_TOO_LARGE;
	} catch {
		return false;
	}
}

export async function runAttempts(options: {
	backoff: ModelBackoff;
	timings: PipelineTimings;
	deps: PipelineDeps;
	prepared: Prepared;
	input: PipelineInput;
	exec: AttemptExec;
	selector: Selector;
	usage?: PipelineDeps["usage"];
	now: () => number;
	keepAlive?: () => void;
	firstByteTimeoutMs?: number;
	keepAliveMs?: number;
}): Promise<LoopResult> {
	const { backoff, timings, deps, prepared, input, exec, selector, now } = options;
	const { db } = deps;
	const { call, parsed, executor, upstreamProtocol, translator, sessionId, stream, body } = prepared;
	const provider = parsed.provider;
	const socket = input.codexSocket;
	const model = parsed.model;
	const rejectDisabled = (message: string): LoopResult => {
		finishCall(deps, prepared, "failed", { status: 404, failure: "unknown_model", errorSummary: message }, null, { raw: null, account: null, firstByteAt: null });
		return {
			kind: "error", status: 404, message, retryAfterSeconds: null,
			failure: "unknown_model", wroteClientEvent: false,
		};
	};
	if (!providerModelEnabled(db, provider, model)) {
		deps.recorder.begin(call);
		return rejectDisabled(`model ${provider}/${model} is disabled`);
	}

	let upstreamBody: unknown;
	try {
		const translated = withUpstreamModel(translator.request(body, { model, stream, clientRequest: body }), upstreamProtocol, model);
		upstreamBody = upstreamProtocol === "openai-chat" ? withoutRepeatedAssistantText(translated) : translated;
	} catch (error) {
		return {
			kind: "error",
			status: 400,
			message: `invalid request: ${message(error)}`,
			retryAfterSeconds: null,
			failure: "bad_request",
			wroteClientEvent: false,
		};
	}
	const astraAudioGuardTarget = isAstraAudioGuardTarget(deps, prepared, input, upstreamBody);
	if (astraAudioGuardTarget) upstreamBody = checkpointAudio(upstreamBody);

	const media = prepared.operation !== undefined;
	const capture = createArtifactCapture();
	const redactAudioArtifact = media || astraAudioGuardTarget;
	const artifactBody = redactAudioArtifact ? capture(body, true) : body;
	const initialUpstreamArtifact = redactAudioArtifact ? capture(upstreamBody, true) : upstreamBody;
	deps.recorder.begin(call);
	if (input.signal.aborted) {
		finishCall(deps, prepared, "cancelled", {}, null, { raw: null, account: null, firstByteAt: null });
		return { kind: "cancelled" };
	}
	const initialCandidates = loadCandidates(db, provider, model);
	const maxAttempts = Math.min(enabledAccountCount(initialCandidates), MAX_ATTEMPTS);
	if (maxAttempts === 0) {
		finishCall(deps, prepared, "failed", { status: 503, failure: "no_account", errorSummary: "no enabled accounts" }, null, { raw: null, account: null, firstByteAt: null });
		return {
			kind: "error",
			status: 503,
			message: `no enabled accounts for provider ${provider}`,
			retryAfterSeconds: null,
			failure: "no_account",
			wroteClientEvent: false,
		};
	}

	const fbTimeoutMs = options.firstByteTimeoutMs ?? firstByteTimeoutMs(db);
	const bodyIdleMs = stream ? undefined : deps.streamIdleTimeoutMs ?? streamIdleTimeoutMs(db);
	const slotLimit = maxConcurrent(db, provider);
	const usage = options.usage;
	const slotFull = slotLimit > 0 && usage !== undefined
		? (id: AccountId) => usage.stats(id).inFlight >= slotLimit
		: undefined;

	const attempted = new Set<AccountId>();
	const rejectedAudio = new Set<AccountId>();
	let astraRecoveryAccount: AccountId | null = null;
	let astraRecoveryAvailable = astraAudioGuardTarget;
	const artifactAttempts: CallArtifact["attempts"][number][] = [];
	let firstByteAt: number | null = null;
	let wroteClientEvent = false;
	const onClientEvent = () => {
		wroteClientEvent = true;
		if (firstByteAt === null) {
			firstByteAt = now();
			timings.observe("firstClientEvent", firstByteAt - call.startedAt);
			// A progress update is best effort. The terminal transaction also
			// persists firstByteAt, and a local write must never replay output.
			try {
				deps.recorder.update(call.id, { state: "streaming", firstByteAt });
			} catch {
				console.error("[logs] failed to record first client event");
			}
		}
	};

	let sticky: StickyTag | null = null;
	let lastAccount: Account | null = null;
	let lastFailure: {
		status: number;
		message: string;
		retryAfterSeconds: number | null;
		failure: FailureCode;
		account: Account | null;
	} | null = null;

	const failNow = (
		failure: FailureCode,
		status: number,
		msg: string,
		retryAfterSeconds: number | null,
		account: Account | null,
		clientResponse: unknown,
	): LoopResult => {
		finishCall(
			deps,
			prepared,
			"failed",
			{
				status,
				failure,
				errorSummary: summarize(msg),
				accountId: account?.id ?? null,
				accountLabel: account?.label ?? null,
				sticky,
				firstByteAt,
			},
			{ clientRequest: artifactBody, attempts: artifactAttempts, clientResponse },
			{ raw: null, account, firstByteAt },
		);
		return {
			kind: "error",
			status,
			message: msg,
			retryAfterSeconds,
			failure,
			wroteClientEvent,
		};
	};

	const applyOutcome = (outcome: AttemptOutcome, account: Account, secret: Account["secret"]): Bench => {
		const callOutcome = toCallOutcome(outcome, model);
		if (callOutcome === null) return null;
		const current = getAccount(db, account.id);
		if (!current?.enabled || current.provider !== account.provider || current.secret !== secret) return null;
		const at = now();
		const prev = loadAccountState(db, account.id);
		const prevModel = prev.models.get(model);
		const next = classify(callOutcome, at, prevModel, prev);
		if (next === prev || isDeepStrictEqual(prev, next)) return null;
		// Check the route inside the write transaction as well as on retry
		// admission: an importer on another DB connection can edit it here.
		return saveAccountState(db, account.id, next, at, { provider, revision: prepared.providerRevision })
			? benchDelta(prev, next, model, at) : null;
	};

	// The retry budget gates admission and waits, never an active attempt.
	// Zero is the test helper's immediate first sweep, with no waits.
	const budget = deps.retryBudgetMs ?? RETRY_BUDGET_MS;
	const retryNow = deps.now ?? monotonicNow;
	const deadline = retryNow() + budget;
	const queueKey = provider === "nvidia" && budget > 0 ? JSON.stringify([provider, prepared.providerRevision, model]) : null;
	const delayFor = deps.retryDelayMs ?? ((retry: number) => retryDelayMs(retry));
	let pauses = 0;
	let attempts = 0;
	let blockedRetryAfterMs: number | null = null;
	let slotKeepAliveAt: number | undefined;
	let retryRoundAt: number | undefined;
	const cancelled = (account: Account | null): LoopResult => {
		finishCall(
			deps,
			prepared,
			"cancelled",
			{ accountId: account?.id ?? null, accountLabel: account?.label ?? null, sticky, firstByteAt },
			null,
			{ raw: null, account, firstByteAt },
		);
		return { kind: "cancelled" };
	};
	const pause = async (ms: number): Promise<"resumed" | "over" | "cancelled"> => {
		if (input.signal.aborted) return "cancelled";
		if (budget === 0 || ms >= deadline - retryNow()) return "over";
		pauses += 1;
		const start = retryNow();
		await waitForRetry(ms, input.signal, stream ? options.keepAlive : undefined, options.keepAliveMs);
		timings.observe("backoff", retryNow() - start);
		return input.signal.aborted ? "cancelled" : retryNow() >= deadline ? "over" : "resumed";
	};

	let useInitialCandidates = true;
	for (;;) {
		if (input.signal.aborted || (budget === 0 ? attempts >= maxAttempts : retryNow() >= deadline)) break;
		if (!useInitialCandidates) {
			const disabled = !providerEnabled(db, provider) ? `unknown provider: ${provider}`
				: !providerModelEnabled(db, provider, model) ? `model ${provider}/${model} is disabled` : null;
			if (disabled !== null) {
				return artifactAttempts.length === 0 ? rejectDisabled(disabled)
					: failNow("unknown_model", 404, disabled, null, null, null);
			}
			if ((getProvider(db, provider)?.configRevision ?? null) !== prepared.providerRevision) {
				return failNow("no_account", 503, `provider ${provider} configuration changed; retry the request`, null, null, null);
			}
		}
		if (queueKey !== null) {
			const wait = backoff.remaining(queueKey, retryNow());
			if (wait > 0) {
				// Spread followers after the shared minimum. Do not hold a slot
				// or commit affinity while waiting. Recheck after every wakeup.
				const jitter = deps.retryDelayMs ? 0 : Math.floor(Math.random() * Math.min(500, wait));
				timings.sharedWaits++;
				const waited = await pause(wait + Math.min(jitter, Math.max(0, deadline - retryNow() - wait - 1)));
				if (waited === "cancelled") return cancelled(lastAccount);
				if (waited === "over") {
					return failNow("upstream_http", 503, "Model queue is full", Math.ceil(wait / 1000), lastAccount, null);
				}
				useInitialCandidates = false;
				continue;
			}
		}
		let all = useInitialCandidates ? initialCandidates : loadCandidates(db, provider, model);
		useInitialCandidates = false;
		const at = now();
		if (socket?.accountId != null) {
			const pinned = all.find((candidate) => candidate.account.id === socket.accountId);
			if (pinned === undefined || pinned.account.secret !== socket.accountSecret || blockReason(pinned.account, pinned.state, model, at) !== null) break;
			all = [pinned];
		}
		if (astraRecoveryAccount !== null) {
			const recovery = all.find(({ account }) => account.id === astraRecoveryAccount);
			if (recovery !== undefined) all = [recovery];
			astraRecoveryAccount = null;
		}
		if (rejectedAudio.size) all = all.filter(({ account }) => !rejectedAudio.has(account.id));
		const boundSession = socket?.accountId != null ? null : sessionId;
		const pick = resolve({
			sessionId: boundSession,
			provider,
			model,
			candidates: all,
			attempted,
			slotFull,
			deferBinding: true,
			now: at,
			rebindOn: boundSession === null ? "any" : normalizeRebindOn(getSetting<string>(db, "routing.rebindOn")),
			selector,
			bindings: deps.bindings,
		});
		const benchWait = pick.retryAfterMs;
		blockedRetryAfterMs = benchWait;
		if (pick.accountId === null) {
			const waitingAt = retryNow();
			const remaining = deadline - waitingAt;
			if (remaining <= 0) break;
			// Do not reset an armed retry when this key briefly runs out of slots.
			if (pick.retryRound && retryRoundAt === undefined) retryRoundAt = waitingAt + delayFor(pauses);
			const roundWait = retryRoundAt === undefined ? Infinity : retryRoundAt - waitingAt;
			const retryWait = Math.min(roundWait, benchWait ?? Infinity);
			if (pick.waitingForSlot && usage !== undefined && budget > 0) {
				let wait = Math.min(remaining, retryWait);
				if (stream && options.keepAlive !== undefined) {
					const interval = options.keepAliveMs ?? KEEP_ALIVE_MS;
					slotKeepAliveAt ??= waitingAt + interval;
					if (waitingAt >= slotKeepAliveAt) {
						try { options.keepAlive(); } catch { /* best effort, as in attempt.ts */ }
						slotKeepAliveAt = waitingAt + interval;
					}
					wait = Math.min(wait, slotKeepAliveAt - waitingAt);
				}
				const stop = new AbortController();
				const signal = AbortSignal.any([input.signal, stop.signal]);
				try {
					await Promise.race([
						usage.waitForFinish(signal),
						waitForRetry(Math.ceil(wait), signal),
					]);
				} finally {
					stop.abort();
					timings.observe("slotWait", retryNow() - waitingAt);
				}
				const backoffElapsed = retryRoundAt !== undefined && retryNow() >= retryRoundAt;
				if (backoffElapsed) pauses += 1;
				if (backoffElapsed || (benchWait !== null && now() >= at + benchWait)) {
					retryRoundAt = undefined;
					attempted.clear();
				}
				continue;
			}
			slotKeepAliveAt = undefined;
			if (retryWait === Infinity) break;
			const waited = await pause(retryWait);
			if (waited === "cancelled") return cancelled(lastAccount);
			if (waited === "over") break;
			retryRoundAt = undefined;
			attempted.clear();
			continue;
		}

		slotKeepAliveAt = undefined;
		retryRoundAt = undefined;
		const account = findAccount(all, pick.accountId);
		if (account === null) break;
		if (budget > 0 && retryNow() >= deadline) break;
		if (input.signal.aborted) return cancelled(lastAccount);
		pick.commitBinding?.();
		sticky ??= pick.tag;
		attempted.add(account.id);
		lastAccount = account;
		options.usage?.notePick(account.id, at);

		const upstreamCall: UpstreamCall = {
			protocol: upstreamProtocol,
			model,
			body: upstreamBody,
			stream,
			sessionId,
			operation: prepared.operation,
			codexSocket: socket,
		};
		// Per-attempt abort scope: client signal + first-byte timeout, with
		// SSE keep-alives while execute() waits on upstream headers.
		const scope = createAttemptScope({
			clientSignal: input.signal,
			timeoutMs: fbTimeoutMs,
			keepAliveMs: options.keepAliveMs,
			keepAlive: options.keepAlive,
			stream,
		});
		let loadedSecret: Account["secret"] | undefined;
		let timedOutWaitingForCredential = false;
		let credential: Credential | undefined;
		const redact = (text: string) => {
			// A follow-up WebSocket turn reuses the authenticated connection
			// without invoking ctx.credential(). Only open its version on error.
			if (credential === undefined && socket?.accountSecret) {
				try {
					credential = parseCredential(deps.secrets.open(socket.accountSecret), account.id);
				} catch {
					return "Codex WebSocket request failed";
				}
			}
			return redactDiagnostic(text, credential);
		};
		const loadCredential = credentialFor(
			{
				db,
				secrets: deps.secrets,
				now,
				fetch: deps.oauthFetch ?? deps.oauthFetchFor?.(account.provider),
				onVersion: (secret) => { loadedSecret = secret; },
			},
			account,
			scope.signal,
		);
		const ctx = {
			account,
			...(socket === undefined ? {} : { currentAccount: () => getAccount(db, account.id), loadedSecret: () => loadedSecret }),
			async credential(reason?: "unauthorized") {
				try {
					credential = await loadCredential(reason);
					return credential;
				} catch (error) {
					if (error instanceof CredentialTimeoutError || (scope.timeoutMessage !== null && error === scope.signal.reason)) {
						timedOutWaitingForCredential = true;
					}
					if (
						error instanceof EgressUnavailableError ||
						error instanceof InvalidGrantError ||
						error instanceof OAuthTokenError ||
						timedOutWaitingForCredential
					) throw error;
					throw new Error("Credential update failed");
				}
			},
			signal: scope.signal,
		};

		const attemptStart = now();
		let outcome: AttemptOutcome;
		let responseStatus: number | null = null;
		// Nodes egress is down for this provider: no key is at fault and no
		// other key can get out either, so the request fails as it stands.
		let egressDown = false;
		let processingStream = false;
		try {
			const response = await scope.execute(() => executor.execute(upstreamCall, ctx));
			responseStatus = response.status;
			timings.observe("upstreamHeaders", now() - attemptStart);
			if (response.status < 200 || response.status >= 300) {
				const text =
					response.body === null
						? ""
						: await readAllText(response.body, scope.signal, ERROR_BODY_LIMIT);
				scope.markFirstByte();
				outcome = {
					kind: "http",
					status: response.status,
					retryAfterMs: retryAfterMs(response.headers, now()),
					bodyText: text,
					upstreamResponse: null,
				};
			} else {
				const onBodyProgress = bodyIdleMs === undefined ? undefined : scope.startBodyIdle(bodyIdleMs);
				processingStream = stream;
				outcome = await exec({
					upstream: response,
					account,
					signal: scope.signal,
					redact,
					onClientEvent,
					onFirstByte: scope.markFirstByte,
					onBodyProgress,
				});
			}
		} catch (error) {
			if (input.signal.aborted) {
				outcome = { kind: "cancelled" };
			} else if ((processingStream || error instanceof ResponseProcessingError) && scope.timeoutMessage === null) {
				// Transport read errors are handled inside pumpStream. Exceptions
				// escaping translation or delivery cannot safely be retried.
				deps.recorder.addAttempt(call.id, {
					accountId: account.id, accountLabel: account.label, startedAt: attemptStart,
					endedAt: now(), status: responseStatus, failure: "internal",
					errorSummary: "Response processing failed", benched: null,
				});
				return failNow("internal", 500, "Response processing failed", null, account, null);
			} else if (error instanceof InvalidGrantError) {
				outcome = { kind: "invalid_grant", summary: `Sign in again: OAuth refresh rejected (${error.code})` };
			} else if (error instanceof OAuthTokenError) {
				outcome = { kind: "network", message: "OAuth refresh failed (HTTP " + error.status + ")" };
			} else if (error instanceof EgressUnavailableError) {
				egressDown = true;
				outcome = { kind: "network", message: message(error) };
			} else {
				outcome = { kind: "network", message: socket === undefined ? message(error) : "Codex WebSocket connection failed" };
			}
		} finally {
			scope.dispose();
			options.usage?.noteFinish(account.id);
		}
		const attemptEnd = now();

		if (scope.timeoutMessage !== null && !input.signal.aborted) {
			outcome = { kind: "network", message: scope.timeoutMessage };
		}

		const delivered = stream && (outcome.kind === "success" ||
			(outcome.kind === "http" && outcome.clientResponse !== undefined));
		if (outcome.kind === "cancelled" || (input.signal.aborted && !delivered)) {
			deps.recorder.addAttempt(call.id, {
				accountId: account.id,
				accountLabel: account.label,
				startedAt: attemptStart,
				endedAt: attemptEnd,
				status: responseStatus,
				failure: null,
				errorSummary: null,
				benched: null,
			});
			finishCall(
				deps,
				prepared,
				"cancelled",
				{ accountId: account.id, accountLabel: account.label, sticky, firstByteAt },
				null,
				{ raw: null, account, firstByteAt },
			);
			return { kind: "cancelled" };
		}

		// Codex accounts can advertise the same audio model but disagree at inference.
		const audioRejected = provider === "codex" && !socket && responseStatus === 400 && outcome.kind === "http" &&
			isCodexAudioRejection(outcome.bodyText, upstreamBody);
		if (audioRejected) rejectedAudio.add(account.id);
		const requestError =
			outcome.kind === "http" &&
			(REQUEST_SCOPED.has(outcome.status) ||
				/\bno (?:accounts? (?:are |is )?enabled|enabled accounts?)\b/i.test(outcome.bodyText));
		// The queue is the model's, not the key's: do not bench the key.
		const queueFull = provider === "nvidia" && isModelQueueFull(outcome);

		if (outcome.kind === "http") {
			// Do not store arbitrary response bodies on the error path.
			const diagnostic = redact(upstreamErrorMessage(outcome.bodyText, outcome.status));
			const bodyText = diagnostic.length > 500 ? diagnostic.slice(0, 500) + "…" : diagnostic;
			outcome = { ...outcome, bodyText, upstreamResponse: { status: outcome.status, message: bodyText } };
		} else if (outcome.kind === "network") {
			outcome.message = redact(outcome.message);
		} else if (outcome.kind === "stream_truncated") {
			outcome.summary = redact(outcome.summary);
		}

		const version = socket?.accountSecret ?? loadedSecret ?? account.secret;
		// A credential deadline says nothing about model availability.
		const benched = requestError || queueFull || egressDown || timedOutWaitingForCredential
			? null : applyOutcome(outcome, account, version);
		if (artifactAttempts.length < MAX_ARTIFACT_ATTEMPTS) {
			artifactAttempts.push({
				upstreamRequest: astraAudioGuardTarget ? capture(upstreamBody, true) : initialUpstreamArtifact,
				upstreamResponse: capture(outcomeArtifact(outcome)),
			});
		}
		deps.recorder.addAttempt(call.id, {
			accountId: account.id,
			accountLabel: account.label,
			startedAt: attemptStart,
			endedAt: attemptEnd,
			status: outcomeStatus(outcome, responseStatus),
			failure: outcomeFailure(outcome),
			errorSummary: outcomeSummary(outcome),
			benched,
		});

		if (outcome.kind === "success") {
			finishCall(
				deps,
				prepared,
				"done",
				{
					status: outcome.status,
					accountId: account.id,
					accountLabel: account.label,
					sticky,
					firstByteAt,
					failure: null,
					errorSummary: null,
				},
				{ clientRequest: artifactBody, attempts: artifactAttempts, clientResponse: outcome.clientResponse },
				{ raw: outcome.usage, account, firstByteAt },
			);
			return { kind: "success", status: outcome.status };
		}

		const clientErr = outcomeError(outcome);
		if (astraRecoveryAvailable && outcome.kind === "http" && outcome.status === 400 &&
			isAstraAudioTooLarge(outcome.bodyText) && !wroteClientEvent && !input.signal.aborted) {
			astraRecoveryAvailable = false;
			let recovered: unknown | null;
			try {
				recovered = recoverAudio(upstreamBody);
			} catch {
				recovered = null;
			}
			if (recovered === null || isDeepStrictEqual(recovered, upstreamBody)) {
				return failNow("bad_request", 400, ASTRA_AUDIO_RECOVERY_FAILED, null, account, null);
			}
			upstreamBody = recovered;
			attempted.delete(account.id);
			astraRecoveryAccount = account.id;
			continue;
		}
		// Do not retry a request-scoped failure or a terminal response already shown to the client.
		if ((requestError && !audioRejected) || (outcome.kind === "http" && outcome.clientResponse !== undefined)) {
			return failNow(
				clientErr.failure,
				clientErr.status,
				clientErr.message,
				clientErr.retryAfterSeconds,
				account,
				outcome.kind === "http" ? outcome.clientResponse ?? null : null,
			);
		}
		if (egressDown) {
			return failNow(clientErr.failure, 503, clientErr.message, null, account, null);
		}
		// Once client bytes were written a truncated stream cannot be
		// retried; the caller emits the protocol error event.
		if (outcome.kind === "stream_truncated" && outcome.committed) {
			return failNow(
				"stream_truncated",
				502,
				outcome.summary,
				null,
				account,
				outcome.clientResponse,
			);
		}

		if (outcome.kind === "stream_truncated" && outcome.retryWith !== undefined && upstreamProtocol === "openai-chat") {
			upstreamBody = withTruncationNote(upstreamBody, outcome.retryWith);
		}
		// An account that may still take the audio has the more useful error.
		if (!audioRejected || lastFailure?.account == null || rejectedAudio.has(lastFailure.account.id)) {
			lastFailure = { ...clientErr, account };
		}
		attempts += 1;

		if (socket?.accountId != null) break;
		if (queueFull) {
			// The key is not at fault, so it may be picked again after a pause.
			timings.queueRejections++;
			const hint = outcome.kind === "http" ? outcome.retryAfterMs ?? 0 : 0;
			const delay = Math.max(hint, delayFor(pauses));
			if (queueKey !== null && delay > 0) backoff.defer(queueKey, retryNow() + delay);
			const waited = await pause(delay);
			if (waited === "over" && budget > 0) break;
			if (waited === "cancelled") return cancelled(account);
			if (waited === "resumed") {
				attempted.delete(account.id);
				continue;
			}
		}
	}
	if (input.signal.aborted) return cancelled(lastAccount);
	if ((getProvider(db, provider)?.configRevision ?? null) !== prepared.providerRevision) {
		return failNow("no_account", 503, `provider ${provider} configuration changed; retry the request`, null, null, null);
	}

	if (lastFailure !== null) {
		return failNow(
			lastFailure.failure,
			lastFailure.status,
			lastFailure.message,
			lastFailure.retryAfterSeconds,
			lastFailure.account ?? lastAccount,
			null,
		);
	}
	const retryAfterSeconds = blockedRetryAfterMs !== null && blockedRetryAfterMs > 0 ? Math.ceil(blockedRetryAfterMs / 1000) : null;
	return failNow("all_blocked", 429, `all accounts for ${provider}/${model} are blocked`, retryAfterSeconds, null, null);
}

const monotonicNow = performance.now.bind(performance);
