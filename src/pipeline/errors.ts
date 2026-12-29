// Client-protocol error shapes, ported from
// cliproxy/sdk/api/handlers/handlers.go @ 47f18e4
// (BuildErrorResponseBodyWithError) and
// cliproxy/sdk/api/handlers/claude/code_handlers.go @ 47f18e4
// (claudeErrorTypeFromStatus / claudeErrorDetailFromText), plus the stream
// terminal events from openai_responses_stream_error.go.
import type { ClientProtocol } from "../protocols/types.ts";
import type { SseEvent } from "../protocols/sse.ts";

export type ClientError = {
	status: number;
	body: unknown;
	retryAfterSeconds: number | null;
};

/** Headers Codex app-server reads to build its account/rateLimits snapshot. */
export function codexRateLimitHeaders(resetsAt: number | undefined): Record<string, string> {
	if (resetsAt === undefined) return {};
	return {
		"x-codex-active-limit": "codex",
		"x-codex-primary-used-percent": "100",
		"x-codex-primary-reset-at": String(Math.floor(resetsAt)),
	};
}

// T3 uses an absolute Unix timestamp to arm usage-limit recovery. Keep this
// signal limited to rate-limit responses so ordinary transient failures do not
// become resumable usage-limit failures.
export function limitResetAt(status: number, retryAfterMs: number | null, now: number): number | undefined {
	if (status !== 429 || retryAfterMs === null || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return undefined;
	return Math.floor((now + retryAfterMs) / 1000);
}

export function resetAtFromBody(bodyText: string, status: number): number | undefined {
	if (status !== 429) return undefined;
	try {
		const parsed: unknown = JSON.parse(bodyText);
		if (!isRecord(parsed)) return undefined;
		const nested = isRecord(parsed.error) ? parsed.error.resets_at : undefined;
		const value = nested ?? parsed.resets_at;
		const timestamp = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
		return Number.isFinite(timestamp) && timestamp > 0 ? Math.floor(timestamp) : undefined;
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Extract a human-readable message from an upstream error payload.
export function upstreamErrorMessage(bodyText: string, status: number): string {
	const trimmed = bodyText.trim();
	if (trimmed !== "") {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isRecord(parsed)) {
				const err = parsed["error"];
				if (isRecord(err) && typeof err["message"] === "string" && err["message"] !== "") {
					return err["message"];
				}
				if (typeof parsed["message"] === "string" && parsed["message"] !== "") {
					return parsed["message"];
				}
			}
		} catch {
			// not JSON; fall through to the raw text
		}
		return trimmed;
	}
	return status > 0 ? `upstream HTTP ${status}` : "upstream request failed";
}

// Parse Retry-After as delta-seconds or an HTTP date. Ported behavior from
// cliproxy retryAfterFromError consumers.
export function retryAfterMs(headers: Headers, now: number): number | null {
	const raw = headers.get("retry-after");
	if (raw === null) return null;
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Number.MAX_SAFE_INTEGER, Math.round(seconds * 1000));
	const date = Date.parse(trimmed);
	if (!Number.isNaN(date)) return Math.max(0, date - now);
	return null;
}

function openAIErrorTypeAndCode(status: number): { type: string; code: string } {
	switch (status) {
		case 401:
			return { type: "authentication_error", code: "invalid_api_key" };
		case 403:
			return { type: "permission_error", code: "insufficient_quota" };
		case 429:
			return { type: "rate_limit_error", code: "rate_limit_exceeded" };
		case 404:
			return { type: "invalid_request_error", code: "model_not_found" };
		case 408:
			return { type: "server_error", code: "request_timeout" };
		// OMP's error classifier knows service_unavailable as a retryable 503.
		case 503:
			return { type: "server_error", code: "service_unavailable" };
		default:
			if (status >= 500) return { type: "server_error", code: "internal_server_error" };
			return { type: "invalid_request_error", code: "" };
	}
}

export function openAIErrorBody(status: number, message: string, resetsAt?: number, codexClient = false): unknown {
	const { type, code } = openAIErrorTypeAndCode(status);
	const error: Record<string, unknown> = { message, type };
	if (codexClient && status === 429) {
		error["type"] = "usage_limit_reached";
	} else if (code !== "") {
		error["code"] = code;
	}
	if (status === 429 && resetsAt !== undefined) error["resets_at"] = resetsAt;
	return { error };
}

function claudeErrorTypeFromStatus(status: number): string {
	switch (status) {
		case 401:
			return "authentication_error";
		case 402:
			return "billing_error";
		case 403:
			return "permission_error";
		case 404:
			return "not_found_error";
		case 409:
			return "conflict_error";
		case 413:
			return "request_too_large";
		case 429:
			return "rate_limit_error";
		case 408:
		case 504:
			return "timeout_error";
		case 529:
			return "overloaded_error";
		default:
			return status >= 500 ? "api_error" : "invalid_request_error";
	}
}

// Port of claudeErrorDetailFromText: prefer type/message fields embedded in
// the upstream error payload, else classify by status.
export function claudeErrorDetail(status: number, message: string): { type: string; message: string } {
	let errType = claudeErrorTypeFromStatus(status);
	let text = message.trim() === "" ? statusText(status) : message;
	const trimmed = text.trim();
	if (trimmed !== "") {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isRecord(parsed)) {
				const err = parsed["error"];
				if (isRecord(err)) {
					if (typeof err["type"] === "string" && err["type"].trim() !== "") errType = err["type"].trim();
					if (typeof err["message"] === "string" && err["message"].trim() !== "") text = err["message"].trim();
					else if (typeof err["code"] === "string" && err["code"].trim() !== "") text = err["code"].trim();
				} else if (typeof parsed["type"] === "string" && parsed["type"].trim() !== "" && parsed["type"] !== "error") {
					errType = parsed["type"].trim();
				}
				if (isRecord(parsed) && typeof parsed["message"] === "string" && parsed["message"].trim() !== "") {
					text = parsed["message"].trim();
				}
			}
		} catch {
			// plain text message
		}
	}
	return { type: errType, message: text };
}

export function anthropicErrorBody(status: number, message: string): unknown {
	const detail = claudeErrorDetail(status, message);
	return { type: "error", error: detail };
}

export function statusText(status: number): string {
	const texts: Record<number, string> = {
		400: "Bad Request",
		401: "Unauthorized",
		402: "Payment Required",
		403: "Forbidden",
		404: "Not Found",
		408: "Request Timeout",
		413: "Payload Too Large",
		422: "Unprocessable Entity",
		429: "Too Many Requests",
		500: "Internal Server Error",
		502: "Bad Gateway",
		503: "Service Unavailable",
		504: "Gateway Timeout",
		529: "Overloaded",
	};
	return texts[status] ?? "Error";
}

export function clientError(
	protocol: ClientProtocol,
	status: number,
	message: string,
	retryAfterSeconds: number | null,
	resetsAt?: number,
	codexClient = false,
): ClientError {
	const body =
		protocol === "anthropic"
			? anthropicErrorBody(status, message)
			: openAIErrorBody(status, message, resetsAt, codexClient && protocol === "openai-responses");
	return { status, body, retryAfterSeconds };
}

// --- Stream terminal events ---

function responsesStreamErrorClass(status: number): { code: string; errorType: string } {
	switch (status) {
		case 401:
			return { code: "invalid_api_key", errorType: "invalid_request_error" };
		case 403:
			return { code: "insufficient_quota", errorType: "invalid_request_error" };
		case 429:
			return { code: "rate_limit_exceeded", errorType: "invalid_request_error" };
		case 404:
			return { code: "model_not_found", errorType: "invalid_request_error" };
		case 408:
			return { code: "request_timeout", errorType: "server_error" };
		default:
			return status >= 500
				? { code: "internal_server_error", errorType: "server_error" }
				: status >= 400
					? { code: "invalid_request_error", errorType: "invalid_request_error" }
					: { code: "unknown_error", errorType: "invalid_request_error" };
	}
}

export function isCodexResponsesClient(userAgent: string | undefined, originator: string | undefined): boolean {
	const ua = (userAgent ?? "").toLowerCase();
	if (ua.includes("codex-desktop") || ua.includes("codex desktop") || ua.includes("codex-rs") || ua.includes("codex_cli_rs") || ua.includes("codex_exec")) {
		return true;
	}
	const originatorValue = (originator ?? "").trim().toLowerCase();
	return (
		originatorValue === "codex desktop" ||
		originatorValue === "codex-tui" ||
		originatorValue === "codex_cli_rs" ||
		originatorValue.startsWith("codex desktop/") ||
		originatorValue.startsWith("codex-tui/") ||
		originatorValue.startsWith("codex_cli_rs/")
	);
}

// Terminal SSE event written to the client when a stream fails after commit.
export function streamErrorEvent(
	protocol: ClientProtocol,
	status: number,
	message: string,
	sequenceNumber: number,
	codexClient: boolean,
	resetsAt?: number,
): SseEvent {
	if (protocol === "anthropic") {
		const detail = claudeErrorDetail(status, message);
		return { event: "error", data: JSON.stringify({ type: "error", error: detail }) };
	}
	if (protocol === "openai-responses") {
		const cls = responsesStreamErrorClass(status);
		const error: Record<string, unknown> = { type: cls.errorType, code: cls.code, message, param: null };
		if (codexClient && status === 429) {
			error.type = "usage_limit_reached";
			delete error.code;
		}
		if (status === 429 && resetsAt !== undefined) error["resets_at"] = resetsAt;
		if (codexClient) {
			return {
				event: "response.failed",
				data: JSON.stringify({
					type: "response.failed",
					sequence_number: sequenceNumber,
					response: { status: "failed", error },
				}),
			};
		}
		return {
			event: "error",
			data: JSON.stringify({ type: "error", error, sequence_number: sequenceNumber }),
		};
	}
	// The numeric status lets clients (OMP) tell a transient upstream failure
	// from a permanent one; inside a 200 stream it is the only status they see.
	const body = openAIErrorBody(status, message, resetsAt) as { error: Record<string, unknown> };
	return { event: null, data: JSON.stringify({ error: { ...body.error, status } }) };
}
