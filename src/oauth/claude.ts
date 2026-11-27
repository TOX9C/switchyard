// Ported from cliproxy/internal/auth/claude/anthropic_auth.go @ 47f18e4
// and cliproxy/internal/auth/claude/pkce.go @ 47f18e4.
import { CLAUDE_CODE_CLIENT } from "./public-clients.ts";
import {
	getJson,
	parseTokenResponse,
	OAuthTokenError,
	type OAuthFetch,
	type OAuthTokenResponse,
} from "./http.ts";

export type ClaudeEndpoints = {
	authorizeUrl: string;
	tokenUrl: string;
	redirectUri: string;
};

export const CLAUDE_ENDPOINTS: ClaudeEndpoints = {
	authorizeUrl: CLAUDE_CODE_CLIENT.authorizeUrl,
	tokenUrl: CLAUDE_CODE_CLIENT.tokenUrl,
	redirectUri: CLAUDE_CODE_CLIENT.redirectUri,
};

// axios-style headers the Claude Code CLI sends on token requests.
const AXIOS_HEADERS = {
	accept: "application/json, text/plain, */*",
	"content-type": "application/json",
	"user-agent": "axios/1.15.2",
	"accept-encoding": "gzip, compress, deflate, br",
	connection: "close",
} as const;

export function claudeAuthorizeUrl(
	ep: ClaudeEndpoints,
	state: string,
	codeChallenge: string,
): string {
	const params = new URLSearchParams({
		code: "true",
		client_id: CLAUDE_CODE_CLIENT.clientId,
		response_type: "code",
		redirect_uri: ep.redirectUri,
		scope: CLAUDE_CODE_CLIENT.authorizeScope,
		code_challenge: codeChallenge,
		code_challenge_method: "S256",
		state,
	});
	return `${ep.authorizeUrl}?${params.toString()}`;
}

// cliproxy posts token requests as JSON with axios headers, not a form post.
async function postTokenJson(
	fetchImpl: OAuthFetch,
	ep: ClaudeEndpoints,
	body: Record<string, unknown>,
	what: string,
): Promise<OAuthTokenResponse> {
	const res = await fetchImpl(ep.tokenUrl, {
		method: "POST",
		headers: { ...AXIOS_HEADERS },
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		let oauthError: string | null = null;
		try {
			const parsed = JSON.parse(text) as { error?: unknown };
			if (typeof parsed.error === "string") oauthError = parsed.error;
		} catch {
			// body was not JSON
		}
		throw new OAuthTokenError(res.status, oauthError, `token ${what} failed (HTTP ${res.status})`);
	}
	return parseTokenResponse((await res.json()) as Record<string, unknown>, what);
}

export function exchangeClaudeCode(
	fetchImpl: OAuthFetch,
	ep: ClaudeEndpoints,
	args: { code: string; state: string; codeVerifier: string },
): Promise<OAuthTokenResponse> {
	return postTokenJson(
		fetchImpl,
		ep,
		{
			grant_type: "authorization_code",
			code: args.code,
			redirect_uri: ep.redirectUri,
			client_id: CLAUDE_CODE_CLIENT.clientId,
			code_verifier: args.codeVerifier,
			state: args.state,
		},
		"exchange",
	);
}

export function refreshClaudeCode(
	fetchImpl: OAuthFetch,
	ep: ClaudeEndpoints,
	args: { refreshToken: string },
): Promise<OAuthTokenResponse> {
	return postTokenJson(
		fetchImpl,
		ep,
		{
			client_id: CLAUDE_CODE_CLIENT.clientId,
			grant_type: "refresh_token",
			refresh_token: args.refreshToken,
			scope: CLAUDE_CODE_CLIENT.scope,
		},
		"refresh",
	);
}

// Account metadata from the OAuth profile endpoint (email, org, account ids).
export async function fetchClaudeProfile(
	fetchImpl: OAuthFetch,
	accessToken: string,
	signal?: AbortSignal,
): Promise<Record<string, string>> {
	const data = await getJson(
		fetchImpl,
		CLAUDE_CODE_CLIENT.profileUrl,
		{
			authorization: `Bearer ${accessToken}`,
			"anthropic-beta": "oauth-2025-04-20",
			accept: "application/json",
			"user-agent": "axios/1.15.2",
		},
		signal,
	);
	const meta: Record<string, string> = {};
	const account = (data.account ?? {}) as Record<string, unknown>;
	const organization = (data.organization ?? {}) as Record<string, unknown>;
	const put = (key: string, value: unknown) => {
		if (typeof value === "string" && value !== "") meta[key] = value;
	};
	put("email", data.email);
	put("account_uuid", account.uuid);
	put("organization_uuid", organization.uuid);
	put("organization_name", organization.name);
	return meta;
}
