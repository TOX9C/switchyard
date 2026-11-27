import { del, get, patch, post, qs } from "./http.ts";
import type {
	AccountResponse,
	AccountView,
	AccountsResponse,
	ClearedResponse,
	DeletedResponse,
	ModelClearedResponse,
	OAuthCompleteResponse,
	OAuthStartResponse,
	ProviderResponse,
	ProviderView,
	ProvidersResponse,
} from "./types.ts";

export function getProviders(signal?: AbortSignal): Promise<ProvidersResponse> {
	return get<ProvidersResponse>("/api/providers", signal);
}

export function getAccounts(signal?: AbortSignal): Promise<AccountsResponse> {
	return get<AccountsResponse>("/api/accounts", signal);
}

export function updateProvider(
	id: string,
	patchBody: Partial<
		Pick<ProviderView, "enabled" | "baseUrl" | "defaultProtocol" | "label"> & { strategy: string | null }
	>,
): Promise<ProviderResponse> {
	return patch<ProviderResponse>(`/api/providers/${encodeURIComponent(id)}`, patchBody);
}

export function updateAccount(
	id: string,
	patchBody: {
		enabled?: boolean;
		priority?: number;
		label?: string;
	},
): Promise<AccountResponse> {
	return patch<AccountResponse>(`/api/accounts/${encodeURIComponent(id)}`, patchBody);
}

export function addAccount(body: {
	provider: string;
	apiKey: string;
	label?: string;
	priority?: number;
	enabled?: boolean;
}): Promise<AccountResponse> {
	return post<AccountResponse>("/api/accounts", body);
}

export function deleteAccount(id: string): Promise<DeletedResponse> {
	return del<DeletedResponse>(`/api/accounts/${encodeURIComponent(id)}`);
}

export function clearAccountBench(id: string): Promise<ClearedResponse> {
	return post<ClearedResponse>(`/api/accounts/${encodeURIComponent(id)}/clear`, {});
}

export function clearModelBench(id: string, model: string): Promise<ModelClearedResponse> {
	return post<ModelClearedResponse>(
		`/api/accounts/${encodeURIComponent(id)}/models/clear${qs({ model })}`,
		{});
}

export function oauthStart(providerId: string): Promise<OAuthStartResponse> {
	return post<OAuthStartResponse>(`/api/oauth/${encodeURIComponent(providerId)}/start`, {});
}

// `code` accepts a bare code, Claude's `code#state` paste, or the full
// redirect URL — the server extracts the state itself.
export function oauthComplete(providerId: string, code: string): Promise<OAuthCompleteResponse> {
	return post<OAuthCompleteResponse>(`/api/oauth/${encodeURIComponent(providerId)}/complete`, { code });
}

// ---- AccountView display helpers ----

export function accountTitle(account: AccountView): string {
	return account.label !== "" ? account.label : account.id;
}

export function accountKeyTail(account: AccountView): string | null {
	return account.credential.kind === "api-key" ? account.credential.keyTail : null;
}

export function accountEmail(account: AccountView): string | null {
	return account.credential.kind === "oauth" ? account.credential.email : null;
}

export function accountTokenExpiresAt(account: AccountView): number | null {
	return account.credential.kind === "oauth" ? account.credential.expiresAt : null;
}
