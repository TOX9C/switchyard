import { DirectError } from "../domain/errors.ts";
import { CLAUDE_CODE_CLIENT } from "./public-clients.ts";
import type { OAuthHttp } from "./service.ts";

// Anthropic and Google issue one-hour access tokens; used when expires_in is absent.
const DEFAULT_EXPIRES_IN_S = 3600;

export type ClaudeEndpoints = {
	authorizeUrl: string;
	tokenUrl: string;
	redirectUri: string;
};

export type TokenResponse = {
	accessToken: string;
	refreshToken: string | null;
	expiresIn: number;
};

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

async function postToken(
	http: OAuthHttp,
	ep: ClaudeEndpoints,
	body: Record<string, unknown>,
	what: string,
	label: string,
): Promise<TokenResponse> {
	const res = await http(ep.tokenUrl, {
		method: "POST",
		headers: { ...AXIOS_HEADERS },
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		await res.body?.cancel();
		throw new DirectError(
			502,
			"UPSTREAM_ERROR",
			`${label}: token ${what} failed (HTTP ${res.status})`,
			{ upstreamStatus: res.status },
		);
	}
	const data = (await res.json()) as {
		access_token?: unknown;
		refresh_token?: unknown;
		expires_in?: unknown;
	};
	if (typeof data.access_token !== "string" || data.access_token === "") {
		throw new DirectError(502, "UPSTREAM_ERROR", `${label}: token ${what} returned no access token`);
	}
	return {
		accessToken: data.access_token,
		refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : null,
		expiresIn: typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : DEFAULT_EXPIRES_IN_S,
	};
}

export function exchangeClaudeCode(
	http: OAuthHttp,
	ep: ClaudeEndpoints,
	args: { code: string; state: string; codeVerifier: string; label: string },
): Promise<TokenResponse> {
	return postToken(
		http,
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
		args.label,
	);
}

export function refreshClaudeCode(
	http: OAuthHttp,
	ep: ClaudeEndpoints,
	args: { refreshToken: string; label: string },
): Promise<TokenResponse> {
	return postToken(
		http,
		ep,
		{
			client_id: CLAUDE_CODE_CLIENT.clientId,
			grant_type: "refresh_token",
			refresh_token: args.refreshToken,
			scope: CLAUDE_CODE_CLIENT.scope,
		},
		"refresh",
		args.label,
	);
}
