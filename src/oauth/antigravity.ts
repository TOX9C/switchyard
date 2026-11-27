// Ported from cliproxy/internal/auth/antigravity/auth.go @ 47f18e4
// and cliproxy/internal/auth/antigravity/constants.go @ 47f18e4.
import {
	ANTIGRAVITY_CLIENT,
	ANTIGRAVITY_GOOG_API_CLIENT,
	ANTIGRAVITY_ONBOARD_USER_AGENT,
	ANTIGRAVITY_USER_AGENT,
	ANTIGRAVITY_VERSION,
} from "./public-clients.ts";
import {
	defaultOAuthFetch,
	getJson,
	parseTokenResponse,
	postForm,
	postJson,
	type OAuthFetch,
	type OAuthTokenResponse,
} from "./http.ts";

export type AntigravityEndpoints = {
	authorizeUrl: string;
	tokenUrl: string;
	apiUrl: string;
	redirectUri: string;
};

export const ANTIGRAVITY_ENDPOINTS: AntigravityEndpoints = {
	authorizeUrl: ANTIGRAVITY_CLIENT.authorizeUrl,
	tokenUrl: ANTIGRAVITY_CLIENT.tokenUrl,
	apiUrl: ANTIGRAVITY_CLIENT.apiUrl,
	redirectUri: ANTIGRAVITY_CLIENT.redirectUri,
};

export type AntigravityDiscoveryOptions = {
	fetch?: OAuthFetch;
	// Poll interval between onboardUser attempts; injectable for tests.
	sleep?: (ms: number) => Promise<void>;
};

const ONBOARD_MAX_ATTEMPTS = 5;
const ONBOARD_POLL_MS = 2_000;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function antigravityAuthorizeUrl(
	ep: AntigravityEndpoints,
	state: string,
	codeChallenge: string,
): string {
	const params = new URLSearchParams({
		access_type: "offline",
		client_id: ANTIGRAVITY_CLIENT.clientId,
		prompt: "consent",
		redirect_uri: ep.redirectUri,
		response_type: "code",
		scope: ANTIGRAVITY_CLIENT.scopes.join(" "),
		state,
		code_challenge: codeChallenge,
		code_challenge_method: "S256",
	});
	return `${ep.authorizeUrl}?${params.toString()}`;
}

export function exchangeAntigravityCode(
	fetchImpl: OAuthFetch,
	ep: AntigravityEndpoints,
	args: { code: string; codeVerifier: string },
): Promise<OAuthTokenResponse> {
	return postForm(fetchImpl, ep.tokenUrl, {
		code: args.code,
		client_id: ANTIGRAVITY_CLIENT.clientId,
		client_secret: ANTIGRAVITY_CLIENT.clientSecret,
		redirect_uri: ep.redirectUri,
		grant_type: "authorization_code",
		code_verifier: args.codeVerifier,
	}).then((data) => parseTokenResponse(data, "exchange"));
}

export function refreshAntigravityToken(
	fetchImpl: OAuthFetch,
	ep: AntigravityEndpoints,
	args: { refreshToken: string },
): Promise<OAuthTokenResponse> {
	return postForm(fetchImpl, ep.tokenUrl, {
		client_id: ANTIGRAVITY_CLIENT.clientId,
		client_secret: ANTIGRAVITY_CLIENT.clientSecret,
		grant_type: "refresh_token",
		refresh_token: args.refreshToken,
	}).then((data) => parseTokenResponse(data, "refresh"));
}

// Account metadata: email from the Google userinfo endpoint.
export async function fetchAntigravityUserInfo(
	fetchImpl: OAuthFetch,
	accessToken: string,
): Promise<Record<string, string>> {
	const data = await getJson(fetchImpl, ANTIGRAVITY_CLIENT.userinfoUrl, {
		authorization: `Bearer ${accessToken}`,
	});
	const meta: Record<string, string> = {};
	for (const key of ["email", "name", "sub"]) {
		const value = data[key];
		if (typeof value === "string" && value !== "") meta[key] = value;
	}
	return meta;
}

function extractProjectId(data: unknown): string {
	if (typeof data !== "object" || data === null) return "";
	const d = data as Record<string, unknown>;
	for (const key of ["cloudaicompanionProject", "projectId", "project"]) {
		const v = d[key];
		if (typeof v === "string" && v.trim() !== "") return v.trim();
		if (typeof v === "object" && v !== null) {
			const id = (v as Record<string, unknown>).id;
			if (typeof id === "string" && id.trim() !== "") return id.trim();
		}
	}
	return "";
}

function defaultTierId(loadResp: Record<string, unknown>): string {
	const tiers = loadResp.allowedTiers;
	if (Array.isArray(tiers)) {
		for (const raw of tiers) {
			const tier = raw as Record<string, unknown>;
			if (tier.isDefault === true) {
				const id = tier.id;
				if (typeof id === "string" && id !== "") return id;
			}
		}
	}
	const current = loadResp.currentTier as Record<string, unknown> | undefined;
	const id = current?.id;
	return typeof id === "string" && id !== "" ? id : "free-tier";
}

function onboardHeaders(accessToken: string): Record<string, string> {
	return {
		authorization: `Bearer ${accessToken}`,
		accept: "*/*",
		"user-agent": ANTIGRAVITY_ONBOARD_USER_AGENT,
		"x-goog-api-client": ANTIGRAVITY_GOOG_API_CLIENT,
	};
}

// Project discovery per the reference: loadCodeAssist first, then poll
// onboardUser until the operation reports done (max 5 attempts, 2s apart).
export async function discoverAntigravityProject(
	accessToken: string,
	ep: AntigravityEndpoints = ANTIGRAVITY_ENDPOINTS,
	options: AntigravityDiscoveryOptions = {},
): Promise<string> {
	const fetchImpl = options.fetch ?? defaultOAuthFetch;
	const sleep = options.sleep ?? defaultSleep;
	const base = ep.apiUrl.replace(/\/+$/, "");
	const auth = { authorization: `Bearer ${accessToken}`, "user-agent": ANTIGRAVITY_USER_AGENT };

	const load = await postJson(
		fetchImpl,
		`${base}/v1internal:loadCodeAssist`,
		auth,
		{ metadata: { ideType: "ANTIGRAVITY" } },
	);
	const direct = extractProjectId(load);
	if (direct !== "") return direct;

	const tierId = defaultTierId(load);
	const onboardBody = {
		tier_id: tierId,
		metadata: {
			ide_type: "ANTIGRAVITY",
			ide_version: ANTIGRAVITY_VERSION,
			ide_name: "antigravity",
		},
	};
	for (let attempt = 1; attempt <= ONBOARD_MAX_ATTEMPTS; attempt++) {
		const res = await postJson(
			fetchImpl,
			`${base}/v1internal:onboardUser`,
			onboardHeaders(accessToken),
			onboardBody,
		);
		if (res.done === true) {
			const projectId = extractProjectId(res.response);
			if (projectId !== "") return projectId;
			throw new Error(
				"Google returned no Antigravity project for this account; open Antigravity once with it or sign in again",
			);
		}
		if (attempt < ONBOARD_MAX_ATTEMPTS) await sleep(ONBOARD_POLL_MS);
	}
	throw new Error("project discovery did not complete");
}
