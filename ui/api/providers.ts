import { del, get, patch, post } from "./http.ts";
import type {
	AccountView,
	AccountsResponse,
	OAuthCompleteResponse,
	OAuthStartResponse,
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
	patchBody: Partial<Pick<ProviderView, "enabled" | "strategy" | "baseUrl" | "defaultProtocol" | "label">>,
): Promise<unknown> {
	return patch(`/api/providers/${encodeURIComponent(id)}`, patchBody);
}

export function updateAccount(
	id: string,
	patchBody: {
		enabled?: boolean;
		priority?: number;
		label?: string;
		clearAccountBench?: boolean;
		clearModelBench?: string;
	},
): Promise<unknown> {
	return patch(`/api/accounts/${encodeURIComponent(id)}`, patchBody);
}

export function addAccount(body: {
	providerId: string;
	label?: string;
	secret: string;
	priority?: number;
}): Promise<unknown> {
	return post("/api/accounts", body);
}

export function deleteAccount(id: string): Promise<unknown> {
	return del(`/api/accounts/${encodeURIComponent(id)}`);
}

export function oauthStart(providerId: string): Promise<OAuthStartResponse> {
	return post<OAuthStartResponse>(`/api/oauth/${encodeURIComponent(providerId)}/start`, {});
}

export function oauthComplete(providerId: string, redirectUrl: string): Promise<OAuthCompleteResponse> {
	return post<OAuthCompleteResponse>(`/api/oauth/${encodeURIComponent(providerId)}/complete`, {
		redirectUrl,
	});
}

