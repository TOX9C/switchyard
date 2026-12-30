// Attempt-outcome taxonomy and the pure helpers that map outcomes onto
// classify()/CallOutcome, client-facing errors, and attempt-row fields.
import type { FailureCode } from "../domain/call.ts";
import type { ModelId } from "../domain/ids.ts";
import type { AccountState } from "../domain/state.ts";
import type { RawUsage } from "../protocols/types.ts";
import type { CallOutcome } from "../accounts/classify.ts";
import type { UpstreamResponse } from "../providers/types.ts";
import type { Account } from "../domain/account.ts";
import type { RetryWith } from "./continuation.ts";

export const REQUEST_SCOPED = new Set([400, 413, 422]);
const SUMMARY_LIMIT = 300;

export function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function summarize(text: string): string {
	return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT)}…` : text;
}

export type AttemptOutcome =
	| {
			kind: "success";
			status: number;
			usage: RawUsage | null;
			clientResponse: unknown;
			upstreamResponse: unknown;
	  }
	| {
			kind: "http";
			status: number;
			retryAfterMs: number | null;
			resetsAt?: number;
			bodyText: string;
			upstreamResponse: unknown;
			// Present when a terminal SSE failure followed committed client events.
			clientResponse?: unknown;
	  }
	| { kind: "invalid_grant"; summary: string }
	| {
			kind: "stream_truncated";
			summary: string;
			committed: boolean;
			clientResponse: unknown;
			upstreamResponse: unknown;
			// Set on an uncommitted truncation: the next attempt's request
			// gets the size note (and the partial answer, if any).
			retryWith?: RetryWith;
	  }
	| { kind: "network"; message: string }
	| { kind: "cancelled" };

export type AttemptExec = (args: {
	upstream: UpstreamResponse;
	account: Account;
	signal: AbortSignal;
	redact: (text: string) => string;
	onClientEvent: () => void;
	// First parsed SSE event; disarms the first-byte deadline for streams.
	onFirstByte: () => void;
	// Refreshes the non-stream body idle deadline after a non-empty read.
	onBodyProgress?: () => void;
}) => Promise<AttemptOutcome>;

export type Bench = { scope: "account" | "model"; until: number; reason: string } | null;

export function toCallOutcome(outcome: AttemptOutcome, model: ModelId): CallOutcome | null {
	switch (outcome.kind) {
		case "success":
			return { kind: "success", model };
		case "http":
			return {
				kind: "http",
				model,
				status: outcome.status,
				retryAfterMs: outcome.retryAfterMs,
				...(outcome.resetsAt === undefined ? {} : { resetsAt: outcome.resetsAt }),
				bodySummary: summarize(outcome.bodyText),
			};
		case "invalid_grant":
			return { kind: "invalid_grant", model, bodySummary: outcome.summary };
		case "stream_truncated":
			return { kind: "stream_truncated", model };
		case "network":
			return { kind: "network", model, message: outcome.message };
		case "cancelled":
			return null;
	}
}

export function benchDelta(prev: AccountState, next: AccountState, model: ModelId, at: number): Bench {
	if (
		next.accountRetryAfter !== null &&
		next.accountRetryAfter > at &&
		next.accountRetryAfter !== prev.accountRetryAfter
	) {
		return { scope: "account", until: next.accountRetryAfter, reason: next.accountReason ?? "account" };
	}
	const m = next.models.get(model);
	const p = prev.models.get(model);
	if (m !== undefined && m.retryAfter !== null && m.retryAfter > at && m.retryAfter !== p?.retryAfter) {
		return { scope: "model", until: m.retryAfter, reason: m.reason ?? "transient" };
	}
	return null;
}

export function outcomeStatus(outcome: AttemptOutcome, responseStatus: number | null): number | null {
	if (outcome.kind === "success") return outcome.status;
	if (outcome.kind === "http") return outcome.status;
	return responseStatus;
}

export function outcomeFailure(outcome: AttemptOutcome): FailureCode | null {
	switch (outcome.kind) {
		case "success":
		case "cancelled":
			return null;
		case "http":
		case "invalid_grant":
			return "upstream_http";
		case "stream_truncated":
			return "stream_truncated";
		case "network":
			return "network";
	}
}

export function outcomeSummary(outcome: AttemptOutcome): string | null {
	switch (outcome.kind) {
		case "success":
		case "cancelled":
			return null;
		case "http":
			return summarize(outcome.bodyText);
		case "invalid_grant":
		case "stream_truncated":
			return summarize(outcome.summary);
		case "network":
			return summarize(outcome.message);
	}
}

export function outcomeArtifact(outcome: AttemptOutcome): unknown {
	switch (outcome.kind) {
		case "success":
		case "http":
		case "stream_truncated":
			return outcome.upstreamResponse;
		default:
			return null;
	}
}

// Client-facing status/message/retryAfter/failure for a failed attempt.
export function outcomeError(
	outcome: Exclude<AttemptOutcome, { kind: "success" | "cancelled" }>,
): { status: number; message: string; retryAfterSeconds: number | null; failure: FailureCode; resetsAt?: number } {
	switch (outcome.kind) {
		case "http": {
			const result: { status: number; message: string; retryAfterSeconds: number | null; failure: FailureCode; resetsAt?: number } = {
				status: outcome.status,
				message: outcome.bodyText,
				retryAfterSeconds:
					outcome.retryAfterMs === null ? null : Math.max(0, Math.ceil(outcome.retryAfterMs / 1000)),
				failure: outcome.status === 400 ? "bad_request" : "upstream_http",
			};
			if (outcome.resetsAt !== undefined) result.resetsAt = outcome.resetsAt;
			return result;
		}
		case "invalid_grant":
			return { status: 401, message: outcome.summary, retryAfterSeconds: null, failure: "upstream_http" };
		case "stream_truncated":
			return { status: 502, message: outcome.summary, retryAfterSeconds: null, failure: "stream_truncated" };
		case "network":
			return { status: 502, message: outcome.message, retryAfterSeconds: null, failure: "network" };
	}
}
