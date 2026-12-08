export type Brand<T, B extends string> = T & { readonly __brand: B };

export type ProviderId = Brand<string, "ProviderId">;
export type AccountId = Brand<string, "AccountId">;
export type ModelId = Brand<string, "ModelId">;

function requireNonEmpty(value: string, name: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`${name} must be a non-empty string`);
	}
	return value.trim();
}

export function providerId(value: string): ProviderId {
	return requireNonEmpty(value, "provider id") as ProviderId;
}

export function accountId(value: string): AccountId {
	return requireNonEmpty(value, "account id") as AccountId;
}

export function modelId(value: string): ModelId {
	return requireNonEmpty(value, "model id") as ModelId;
}

export function qualifiedModelName(provider: string, model: string): string {
	return `${provider}/${model}`;
}

// Calls store the client-facing router name; daily usage stores the upstream ID.
export function upstreamModelFromCall(provider: string, model: string): string {
	const prefix = `${provider}/`;
	return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}
