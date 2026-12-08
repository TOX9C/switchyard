// The per-request attempt loop: pick → execute → classify → record → retry,
// ported from cliproxy's conductor execution/selection loops
// (sdk/cliproxy/auth/conductor_execution.go, conductor_selection.go,
// conductor_cooldown.go @ 47f18e4).
import { isDeepStrictEqual } from "node:util";
import type { Account } from "../domain/account.ts";
import type { CallArtifact, FailureCode, StickyTag } from "../domain/call.ts";
import type { AccountId } from "../domain/ids.ts";
import { InvalidGrantError, credentialFor } from "../credentials/store.ts";
import { EgressUnavailableError } from "../net/egress.ts";
import { defaultOAuthFetch } from "../oauth/http.ts";
import { getAccount, loadAccountState, saveAccountState } from "../storage/accounts.ts";
import { getProvider, providerModelEnabled } from "../storage/providers.ts";
import { getSetting } from "../storage/settings.ts";
import { resolve, normalizeRebindOn } from "../routing/bindings.ts";
import type { Selector } from "../routing/selector.ts";
import type { UpstreamCall } from "../providers/types.ts";
import { classify } from "../accounts/classify.ts";
import { blockReason } from "../accounts/blocked.ts";
import { createAttemptScope } from "./attempt.ts";
import { withTruncationNote } from "./continuation.ts";
import { withoutRepeatedAssistantText } from "./repetition.ts";
import { finishCall } from "./finish.ts";
import { firstByteTimeoutMs, MAX_ATTEMPTS, maxConcurrent, type PipelineDeps } from "./deps.ts";
import { retryAfterMs } from "./errors.ts";
import {
	enabledAccountCount,
	findAccount,
	loadCandidates,
	withUpstreamModel,
	type PipelineInput,
	type Prepared,
} from "./prepare.ts";
import { isModelQueueFull, RETRY_BUDGET_MS, retryDelayMs, waitForRetry } from "./retry-wait.ts";
import { KEEP_ALIVE_MS, readAllText } from "./stream.ts";
import {
	benchDelta,
	message,
	outcomeArtifact,
	outcomeError,
	outcomeFailure,
	outcomeStatus,
	outcomeSummary,
	parseJsonOrText,
	REQUEST_SCOPED,
	summarize,
	toCallOutcome,
	type AttemptExec,
	type AttemptOutcome,
	type Bench,
} from "./outcomes.ts";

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

function withoutMediaBytes(value: unknown, key = ""): unknown {
	if (typeof value === "string") {
		return key === "audio" || value.startsWith("data:") ? `[omitted ${value.length} base64 chars]` : value;
	}
	if (Array.isArray(value)) return value.map((entry) => withoutMediaBytes(entry));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, withoutMediaBytes(entry, name)]));
}

export async function runAttempts(options: {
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
	const { deps, prepared, input, exec, selector, now } = options;
	const { db } = deps;
	const { call, parsed, executor, upstreamProtocol, translator, sessionId, stream, body } = prepared;
	const provider = parsed.provider;
	const socket = input.codexSocket;
	const model = parsed.model;
	const rejectDisabled = (firstByteAt: number | null): LoopResult => {
		const message = `model ${provider}/${model} is disabled`;
		finishCall(deps, prepared, "failed", { status: 404, failure: "unknown_model", errorSummary: message, firstByteAt }, null, { raw: null, account: null, firstByteAt });
		return {
			kind: "error", status: 404, message, retryAfterSeconds: null,
			failure: "unknown_model", wroteClientEvent: firstByteAt !== null,
		};
	};
	if (!providerModelEnabled(db, provider, model)) {
		deps.recorder.begin(call);
		return rejectDisabled(null);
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

	const artifactBody = prepared.operation === undefined ? body : withoutMediaBytes(body);
	const upstreamArtifact = prepared.operation === undefined ? upstreamBody : withoutMediaBytes(upstreamBody);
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
	const slotLimit = maxConcurrent(db, provider);
	const usage = options.usage;
	// Accounts at the per-key ceiling sit out the pick; when that leaves no
	// one to pick, the request waits for any slot to free and picks again.
	const withFreeSlot = (all: ReturnType<typeof loadCandidates>) =>
		slotLimit > 0 && usage !== undefined
			? all.filter((c) => usage.stats(c.account.id).inFlight < slotLimit)
			: all;

	const attempted = new Set<AccountId>();
	const artifactAttempts: CallArtifact["attempts"][number][] = [];
	let firstByteAt: number | null = null;
	let wroteClientEvent = false;
	const onClientEvent = () => {
		wroteClientEvent = true;
		if (firstByteAt === null) {
			firstByteAt = now();
			deps.recorder.update(call.id, { state: "streaming", firstByteAt });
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

	const applyOutcome = (outcome: AttemptOutcome, account: Account): Bench => {
		const callOutcome = toCallOutcome(outcome, model);
		if (callOutcome === null) return null;
		if (socket !== undefined) {
			const current = getAccount(db, account.id);
			if (!current?.enabled || current.secret !== (socket.accountSecret ?? account.secret)) return null;
		}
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
	const delayFor = deps.retryDelayMs ?? ((retry: number) => retryDelayMs(retry));
	let pauses = 0;
	let attempts = 0;
	let blockedRetryAfterMs: number | null = null;
	let slotKeepAliveAt: number | undefined;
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
		await waitForRetry(ms, input.signal, stream ? options.keepAlive : undefined, options.keepAliveMs);
		return input.signal.aborted ? "cancelled" : retryNow() >= deadline ? "over" : "resumed";
	};

	let useInitialCandidates = true;
	for (;;) {
		if (input.signal.aborted || (budget === 0 ? attempts >= maxAttempts : retryNow() >= deadline)) break;
		if (!useInitialCandidates && (getProvider(db, provider)?.configRevision ?? null) !== prepared.providerRevision) {
			return failNow("no_account", 503, `provider ${provider} configuration changed; retry the request`, null, null, null);
		}
		let all = useInitialCandidates ? initialCandidates : loadCandidates(db, provider, model);
		if (!useInitialCandidates && all.length === 0 && !providerModelEnabled(db, provider, model)) {
			if (artifactAttempts.length > 0) {
				return failNow("unknown_model", 404, `model ${provider}/${model} is disabled`, null, null, null);
			}
			return rejectDisabled(firstByteAt);
		}
		useInitialCandidates = false;
		if (socket?.accountId != null) {
			const pinned = all.find((candidate) => candidate.account.id === socket.accountId);
			if (pinned === undefined || pinned.account.secret !== socket.accountSecret || blockReason(pinned.account, pinned.state, model, now()) !== null) break;
			all = [pinned];
		}
		const untried = all.filter((c) => !attempted.has(c.account.id));
		const candidates = withFreeSlot(untried);
		const at = now();
		let accountToTry: AccountId | null = null;
		let tag: StickyTag | null = null;
		blockedRetryAfterMs = null;
		if (sessionId === null || socket?.accountId != null) {
			const pick = selector.pick(provider, model, candidates, at);
			if (pick.kind === "picked") accountToTry = pick.account.id;
			else blockedRetryAfterMs = pick.retryAfterMs;
		} else {
			const res = resolve({
				sessionId,
				provider,
				model,
				candidates,
				now: at,
				rebindOn: normalizeRebindOn(getSetting<string>(db, "routing.rebindOn")),
				selector,
				bindings: deps.bindings,
			});
			accountToTry = res.accountId;
			tag = res.tag;
			blockedRetryAfterMs = res.retryAfterMs;
		}

		const benchWait = blockedRetryAfterMs !== null && blockedRetryAfterMs > 0 ? blockedRetryAfterMs : null;
		if (accountToTry === null && usage !== undefined && candidates.length < untried.length && budget > 0) {
			const waitingAt = retryNow();
			const remaining = deadline - waitingAt;
			if (remaining <= 0) break;
			let wait = Math.min(remaining, benchWait ?? remaining);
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
			}
			continue;
		}
		slotKeepAliveAt = undefined;

		if (accountToTry === null && all.length > 0) {
			// Every key was tried this round, or every key is benched: wait
			// (for the earliest bench to lift, or a backoff step) and go again.
			const everyoneTried = untried.length === 0;
			if (everyoneTried || benchWait !== null) {
				const waited = await pause(everyoneTried ? delayFor(pauses) : (benchWait ?? 0));
				if (waited === "cancelled") return cancelled(lastAccount);
				if (waited === "resumed") {
					if (everyoneTried) attempted.clear();
					continue;
				}
			}
		}

		if (accountToTry === null) break;

		sticky ??= tag;
		const account = findAccount(candidates, accountToTry);
		if (account === null) break;
		if (input.signal.aborted) return cancelled(lastAccount);
		if (budget > 0 && retryNow() >= deadline) break;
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
		const ctx = {
			account,
			...(socket === undefined ? {} : { currentAccount: () => getAccount(db, account.id), loadedSecret: () => loadedSecret }),
			credential: credentialFor(
				{ db, secrets: deps.secrets, now, fetch: socket === undefined ? deps.oauthFetch : (url, init) =>
					(deps.oauthFetch ?? defaultOAuthFetch)(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, scope.signal]) : scope.signal }),
				  onLoaded: socket === undefined ? undefined : (secret) => { loadedSecret = secret; } },
				account,
			),
			signal: scope.signal,
		};

		const attemptStart = now();
		let outcome: AttemptOutcome;
		let responseStatus: number | null = null;
		// Nodes egress is down for this provider: no key is at fault and no
		// other key can get out either, so the request fails as it stands.
		let egressDown = false;
		try {
			const response = await scope.execute(() => executor.execute(upstreamCall, ctx));
			responseStatus = response.status;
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
					upstreamResponse: parseJsonOrText(text),
				};
			} else {
				outcome = await exec({
					upstream: response,
					account,
					signal: scope.signal,
					onClientEvent,
					onFirstByte: scope.markFirstByte,
				});
			}
		} catch (error) {
			if (input.signal.aborted) {
				outcome = { kind: "cancelled" };
			} else if (error instanceof InvalidGrantError) {
				outcome = { kind: "invalid_grant", summary: socket === undefined ? message(error) : "Codex credential refresh rejected" };
			} else if (error instanceof EgressUnavailableError) {
				egressDown = true;
				outcome = { kind: "network", message: message(error) };
			} else {
				outcome = { kind: "network", message: socket === undefined ? message(error) : "Codex WebSocket connection failed" };
			}
		}
		scope.markFirstByte();
		const attemptEnd = now();
		options.usage?.noteFinish(account.id);

		if (scope.timedOut() && !input.signal.aborted) {
			outcome = { kind: "network", message: scope.timeoutMessage };
		}

		if (outcome.kind === "cancelled" || input.signal.aborted) {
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

		const terminalHttpError =
			outcome.kind === "http" &&
			(REQUEST_SCOPED.has(outcome.status) ||
				/\bno (?:accounts? (?:are |is )?enabled|enabled accounts?)\b/i.test(outcome.bodyText));
		// The queue is the model's, not the key's: do not bench the key.
		const queueFull = isModelQueueFull(outcome);
		const benched = terminalHttpError || queueFull || egressDown ? null : applyOutcome(outcome, account);
		artifactAttempts.push({
			upstreamRequest: upstreamArtifact,
			upstreamResponse: outcomeArtifact(outcome),
		});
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
		// Request-scoped statuses and disabled-account errors are returned
		// immediately: retrying another account cannot fix the request.
		if (terminalHttpError) {
			return failNow(
				clientErr.failure,
				clientErr.status,
				clientErr.message,
				clientErr.retryAfterSeconds,
				account,
				null,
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
		lastFailure = { ...clientErr, account };
		attempts += 1;

		if (socket?.accountId != null) break;
		if (queueFull) {
			// The key is not at fault, so it may be picked again after a pause.
			const waited = await pause(delayFor(pauses));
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
