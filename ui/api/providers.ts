import { del, get, patch, post, qs } from "./http.ts";
import type {
	AccountCheck,
	AccountResponse,
	AccountView,
	AccountsResponse,
	CatalogKeysResponse,
	CatalogResponse,
	ClearedResponse,
	CustomProviderResponse,
	DeletedResponse,
	ModelClearedResponse,
	OAuthCompleteResponse,
	OAuthImportResponse,
	OAuthPollResponse,
	OAuthStartResponse,
	ProviderEgressPatch,
	ProviderResponse,
	ProviderView,
	ProvidersResponse,
} from "./types.ts";

export function getProviders(signal?: AbortSignal): Promise<ProvidersResponse> {
	return get<ProvidersResponse>("/api/providers", signal);
}

export function getProviderCount(signal?: AbortSignal): Promise<{ total: number }> {
	return get("/api/providers?countOnly=true", signal);
}

export function getAccounts(signal?: AbortSignal): Promise<AccountsResponse> {
	return get<AccountsResponse>("/api/accounts", signal);
}

// GET /api/providers/strategies — the selectable account-fallback strategies
// with their descriptions, straight from src/routing/strategies.ts.
export function getStrategies(signal?: AbortSignal): Promise<{
	strategies: { name: string; description: string }[];
}> {
	return get("/api/providers/strategies", signal);
}

export function updateProvider(
	id: string,
	patchBody: Partial<
		Pick<ProviderView, "enabled" | "baseUrl" | "defaultProtocol" | "label" | "maxConcurrent"> & {
			strategy: string | null;
			egress: ProviderEgressPatch;
		}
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

export function syncProviderModels(id: string): Promise<ProviderResponse> {
	return post<ProviderResponse>(`/api/providers/${encodeURIComponent(id)}/models/sync`, {});
}

export function updateProviderModels(id: string, models: readonly string[], enabled: boolean): Promise<ProviderResponse> {
	return patch<ProviderResponse>(`/api/providers/${encodeURIComponent(id)}/models`, { models, enabled });
}

export function updateProviderModel(id: string, model: string, enabled: boolean): Promise<ProviderResponse> {
	return patch<ProviderResponse>(`/api/providers/${encodeURIComponent(id)}/models`, { model, enabled });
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

export function testAccount(id: string): Promise<{ check: AccountCheck }> {
	return post(`/api/accounts/${encodeURIComponent(id)}/test`, {});
}

export function deleteAccount(id: string): Promise<DeletedResponse> {
	return del<DeletedResponse>(`/api/accounts/${encodeURIComponent(id)}`);
}

export function clearAllAccountBenches(): Promise<ClearedResponse> {
	return post<ClearedResponse>("/api/accounts/clear", {});
}

export function clearAccountBench(id: string): Promise<ClearedResponse> {
	return post<ClearedResponse>(`/api/accounts/${encodeURIComponent(id)}/clear`, {});
}

export function clearModelBench(id: string, model: string): Promise<ModelClearedResponse> {
	return post<ModelClearedResponse>(
		`/api/accounts/${encodeURIComponent(id)}/models/clear${qs({ model })}`,
		{});
}

export function getCatalog(signal?: AbortSignal): Promise<CatalogResponse> {
	return get<CatalogResponse>("/api/providers/catalog", signal);
}

export function addCatalogKeys(providerId: string, keys: string[], label?: string): Promise<CatalogKeysResponse> {
	return post<CatalogKeysResponse>(`/api/providers/catalog/${encodeURIComponent(providerId)}/keys`, {
		keys,
		...(label === undefined ? {} : { label }),
	});
}

export function addCustomProvider(body: {
	id: string;
	name: string;
	baseUrl: string;
	protocol: string;
	keys?: string[];
	label?: string;
}): Promise<CustomProviderResponse> {
	return post<CustomProviderResponse>("/api/providers/custom", body);
}

export function oauthStart(providerId: string): Promise<OAuthStartResponse> {
	return post<OAuthStartResponse>(`/api/oauth/${encodeURIComponent(providerId)}/start`, {});
}

// `code` accepts a bare code, Claude's `code#state` paste, or the full
// redirect URL — the server extracts the state itself; pass `state` too when
// the paste carries none.
export function oauthComplete(providerId: string, code: string, state?: string): Promise<OAuthCompleteResponse> {
	return post<OAuthCompleteResponse>(`/api/oauth/${encodeURIComponent(providerId)}/complete`, {
		code,
		...(state === undefined ? {} : { state }),
	});
}

export function oauthPoll(providerId: string, state: string): Promise<OAuthPollResponse> {
	return post<OAuthPollResponse>(`/api/oauth/${encodeURIComponent(providerId)}/poll`, { state });
}

export function oauthImport(providerId: string, text: string): Promise<OAuthImportResponse> {
	return post<OAuthImportResponse>(`/api/oauth/${encodeURIComponent(providerId)}/import`, { text });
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
