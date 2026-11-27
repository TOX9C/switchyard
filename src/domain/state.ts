import { modelId, type ModelId } from "./ids.ts";

export type AccountReason = "unauthorized" | "payment_required";
export type ModelReason = "quota" | "not_found" | "forbidden" | "transient" | "stream_truncated";

export type ModelError = {
	status: number | null;
	summary: string;
};

export type ModelState = {
	retryAfter: number | null;
	backoffLevel: number;
	reason: ModelReason | null;
	lastError: ModelError | null;
};

export type AccountState = {
	accountRetryAfter: number | null;
	accountReason: AccountReason | null;
	models: ReadonlyMap<ModelId, ModelState>;
};

export type NewModelState = {
	retryAfter?: number | null;
	backoffLevel?: number;
	reason?: ModelReason | null;
	lastError?: ModelError | null;
};

export type NewAccountState = {
	accountRetryAfter?: number | null;
	accountReason?: AccountReason | null;
	models?: Iterable<readonly [ModelId, ModelState]>;
};

export const ACCOUNT_REASONS: ReadonlySet<string> = new Set<AccountReason>(["unauthorized", "payment_required"]);
export const MODEL_REASONS: ReadonlySet<string> = new Set<ModelReason>(["quota", "not_found", "forbidden", "transient", "stream_truncated"]);

function timestamp(value: number | null | undefined, name: string): number | null {
	if (value === undefined || value === null) return null;
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(`${name} must be a non-negative finite number or null`);
	}
	return value;
}

export function createModelState(input: NewModelState = {}): ModelState {
	const backoffLevel = input.backoffLevel ?? 0;
	if (!Number.isInteger(backoffLevel) || backoffLevel < 0) {
		throw new Error("model backoffLevel must be a non-negative integer");
	}
	if (input.reason !== undefined && input.reason !== null && !MODEL_REASONS.has(input.reason)) {
		throw new Error("model reason is invalid");
	}
	if (input.lastError !== undefined && input.lastError !== null) {
		if (typeof input.lastError.summary !== "string") {
			throw new Error("model lastError summary must be a string");
		}
		if (input.lastError.status !== null && (!Number.isInteger(input.lastError.status) || input.lastError.status < 100 || input.lastError.status > 599)) {
			throw new Error("model lastError status must be an HTTP status or null");
		}
	}
	return {
		retryAfter: timestamp(input.retryAfter, "model retryAfter"),
		backoffLevel,
		reason: input.reason ?? null,
		lastError: input.lastError === undefined || input.lastError === null
			? null
			: { status: input.lastError.status, summary: input.lastError.summary },
	};
}

export function createAccountState(input: NewAccountState = {}): AccountState {
	if (input.accountReason !== undefined && input.accountReason !== null && !ACCOUNT_REASONS.has(input.accountReason)) {
		throw new Error("account reason is invalid");
	}
	const models = new Map<ModelId, ModelState>();
	for (const [id, state] of input.models ?? []) {
		models.set(modelId(id), state);
	}
	return {
		accountRetryAfter: timestamp(input.accountRetryAfter, "account retryAfter"),
		accountReason: input.accountReason ?? null,
		models,
	};
}
