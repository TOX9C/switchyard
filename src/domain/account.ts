import type { Brand } from "./ids.ts";
import { accountId, providerId, type AccountId, type ProviderId } from "./ids.ts";

export type SealedSecret = Brand<string, "SealedSecret">;

export type Account = {
	id: AccountId;
	provider: ProviderId;
	label: string;
	priority: number;
	enabled: boolean;
	secret: SealedSecret;
};

export type NewAccount = {
	id: string;
	provider: string;
	label: string;
	priority?: number;
	enabled?: boolean;
	secret: string;
};

export function sealedSecret(value: string): SealedSecret {
	if (typeof value !== "string" || value === "") {
		throw new Error("sealed secret must be a non-empty string");
	}
	return value as SealedSecret;
}

export function createAccount(input: NewAccount): Account {
	const priority = input.priority ?? 0;
	if (!Number.isFinite(priority)) {
		throw new Error("account priority must be a finite number");
	}
	if (typeof input.label !== "string" || input.label.trim() === "") {
		throw new Error("account label must be a non-empty string");
	}
	return {
		id: accountId(input.id),
		provider: providerId(input.provider),
		label: input.label,
		priority,
		enabled: input.enabled ?? true,
		secret: sealedSecret(input.secret),
	};
}
