export type ErrorCode =
	| "INVALID_REQUEST"
	| "ROUTE_REQUIRED"
	| "INVALID_ROUTE"
	| "PROVIDER_NOT_FOUND"
	| "CONNECTION_NOT_FOUND"
	| "CONNECTION_REQUIRED"
	| "KEYS_UNAVAILABLE"
	| "ALL_KEYS_FAILED"
	| "UPSTREAM_ERROR"
	| "UPSTREAM_STREAM_ERROR"
	| "CLIENT_CLOSED";

export type DirectErrorDetail = {
	providerId?: string;
	connectionId?: string;
	model?: string;
	credentialLabels?: string[];
	attempts?: number;
	upstreamStatus?: number;
	retryAfterMs?: number;
};

export class DirectError extends Error {
	status: number;
	code: ErrorCode;
	detail: DirectErrorDetail;

	constructor(status: number, code: ErrorCode, message: string, detail: DirectErrorDetail = {}) {
		super(message);
		this.name = "DirectError";
		this.status = status;
		this.code = code;
		this.detail = detail;
	}
}
