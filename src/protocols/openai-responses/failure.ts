// Responses can report a terminal failure inside a successful HTTP exchange.
import { rec, str } from "./util.ts";

function statusFor(identifier: string): number | undefined {
	switch (identifier) {
		case "invalid_request":
		case "invalid_request_error":
		case "bad_request":
		case "bad_request_error":
		case "invalid_value":
		case "invalid_prompt":
			return 400;
		case "authentication_error":
		case "invalid_api_key":
		case "unauthorized":
			return 401;
		case "permission_error":
		case "forbidden":
		case "permission_denied":
			return 403;
		case "not_found_error":
		case "not_found":
		case "model_not_found":
			return 404;
		case "rate_limit_error":
		case "rate_limit_exceeded":
		case "insufficient_quota":
		case "usage_limit_reached":
			return 429;
		case "server_is_overloaded":
		case "service_unavailable_error":
			return 503;
	}
}

function httpStatus(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
}

// Inside a stream the HTTP headers are already sent, so OpenAI puts the retry
// hint in the error itself: {"headers":{"retry-after":"331","retry-after-ms":"331000"}}.
function retryHintMs(error: Record<string, unknown>): number | null {
	const headers = rec(error.headers);
	for (const [name, unit] of [["retry-after-ms", 1], ["retry-after", 1000]] as const) {
		const raw = headers[name];
		if (typeof raw !== "number" && (typeof raw !== "string" || raw.trim() === "")) continue;
		const ms = Math.round(Number(raw) * unit);
		if (Number.isSafeInteger(ms) && ms >= 0) return ms;
	}
	return null;
}

export type ResponsesFailure = {
	status: number;
	message: string;
	retryAfterMs: number | null;
	resetsAt?: number;
};

function resetAt(error: Record<string, unknown>, root: Record<string, unknown>): number | undefined {
	const value = error.resets_at ?? root.resets_at;
	const timestamp = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
	return Number.isFinite(timestamp) && timestamp > 0 ? Math.floor(timestamp) : undefined;
}

export function responsesFailure(body: unknown, event?: string | null): ResponsesFailure | null {
	const root = rec(body);
	const type = event === "response.failed" || event === "error" ? event : root.type;
	const response = rec(root.response);
	const error = rec(response.error ?? root.error ?? root);
	const code = str(error.code).toLowerCase();
	const rootCode = str(root.code).toLowerCase();
	const errorType = str(error.type).toLowerCase();
	const structuredError = root.error !== undefined && (statusFor(code) !== undefined || statusFor(errorType) !== undefined);
	if (type !== "response.failed" && type !== "error" && root.status !== "failed" && !structuredError) return null;
	// A missing continuation is request-scoped, not a missing model.
	const status = code === "previous_response_not_found" || rootCode === "previous_response_not_found"
		? 400
		: httpStatus(error.status_code) ?? httpStatus(error.status)
			?? httpStatus(root.status_code) ?? httpStatus(root.status)
			?? httpStatus(response.status_code) ?? httpStatus(response.status)
			?? statusFor(code) ?? statusFor(rootCode) ?? statusFor(errorType) ?? 502;
	const message = typeof error.message === "string" && error.message !== "" ? error.message : "upstream Responses request failed";
	const resetsAt = resetAt(error, root);
	return {
		status,
		message,
		retryAfterMs: retryHintMs(error),
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}
