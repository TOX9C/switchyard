import { DirectError } from "../domain/errors.ts";
import {
	ANTIGRAVITY_CLIENT,
	ANTIGRAVITY_GOOG_API_CLIENT,
	ANTIGRAVITY_ONBOARD_USER_AGENT,
	ANTIGRAVITY_USER_AGENT,
} from "./public-clients.ts";
import type { TokenResponse } from "./claude.ts";
import type { OAuthHttp } from "./service.ts";
import { rec, str, type Rec } from "../protocols/util.ts";

// Google issues one-hour access tokens; used when expires_in is absent.
const DEFAULT_EXPIRES_IN_S = 3600;

export type AntigravityEndpoints = {
	authorizeUrl: string;
	tokenUrl: string;
	apiUrl: string;
	redirectUri: string;
};

const ONBOARD_MAX_ATTEMPTS = 5;
const ONBOARD_POLL_MS = 2_000;
const ANTIGRAVITY_VERSION = "2.34.0";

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

async function postTokenForm(
	http: OAuthHttp,
	ep: AntigravityEndpoints,
	fields: Record<string, string>,
	what: string,
	label: string,
): Promise<TokenResponse> {
	const res = await http(ep.tokenUrl, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(fields).toString(),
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

export function exchangeAntigravityCode(
	http: OAuthHttp,
	ep: AntigravityEndpoints,
	args: { code: string; codeVerifier: string; label: string },
): Promise<TokenResponse> {
	return postTokenForm(
		http,
		ep,
		{
			code: args.code,
			client_id: ANTIGRAVITY_CLIENT.clientId,
			client_secret: ANTIGRAVITY_CLIENT.clientSecret,
			redirect_uri: ep.redirectUri,
			grant_type: "authorization_code",
			code_verifier: args.codeVerifier,
		},
		"exchange",
		args.label,
	);
}

export function refreshAntigravityToken(
	http: OAuthHttp,
	ep: AntigravityEndpoints,
	args: { refreshToken: string; label: string },
): Promise<TokenResponse> {
	return postTokenForm(
		http,
		ep,
		{
			client_id: ANTIGRAVITY_CLIENT.clientId,
			client_secret: ANTIGRAVITY_CLIENT.clientSecret,
			grant_type: "refresh_token",
			refresh_token: args.refreshToken,
		},
		"refresh",
		args.label,
	);
}

function extractProjectId(data: unknown): string {
	const d = rec(data);
	for (const key of ["cloudaicompanionProject", "projectId", "project"]) {
		const v = d[key];
		if (typeof v === "string" && v.trim() !== "") return v.trim();
		if (typeof v === "object" && v !== null) {
			const id = str(rec(v).id);
			if (id !== "") return id;
		}
	}
	return "";
}

function defaultTierId(loadResp: Rec): string {
	for (const raw of Array.isArray(loadResp.allowedTiers) ? loadResp.allowedTiers : []) {
		const tier = rec(raw);
		if (tier.isDefault === true) {
			const id = str(tier.id);
			if (id !== "") return id;
		}
	}
	const current = str(rec(loadResp.currentTier).id);
	return current !== "" ? current : "free-tier";
}

// Project discovery per the reference: loadCodeAssist first, then poll
// onboardUser until the operation reports done.
export async function discoverAntigravityProject(
	http: OAuthHttp,
	ep: AntigravityEndpoints,
	args: { accessToken: string; label: string },
): Promise<string> {
	const base = ep.apiUrl.replace(/\/+$/, "");
	const load = await postJsonRaw(
		http,
		`${base}/v1internal:loadCodeAssist`,
		args.accessToken,
		{ metadata: { ideType: "ANTIGRAVITY" } },
		{ "user-agent": ANTIGRAVITY_USER_AGENT },
		args.label,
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
	const onboardHeaders = {
		accept: "*/*",
		"user-agent": ANTIGRAVITY_ONBOARD_USER_AGENT,
		"x-goog-api-client": ANTIGRAVITY_GOOG_API_CLIENT,
	};
	for (let attempt = 1; attempt <= ONBOARD_MAX_ATTEMPTS; attempt++) {
		const res = await postJsonRaw(
			http,
			`${base}/v1internal:onboardUser`,
			args.accessToken,
			onboardBody,
			onboardHeaders,
			args.label,
		);
		if (res.done === true) {
			const projectId = extractProjectId(res.response);
			if (projectId !== "") return projectId;
			throw new DirectError(
				400,
				"UPSTREAM_ERROR",
				`${args.label}: Google returned no Antigravity project for this account; open Antigravity once with it or sign in again`,
				{ upstreamStatus: 400 },
			);
		}
		if (attempt < ONBOARD_MAX_ATTEMPTS) {
			await new Promise((r) => setTimeout(r, ONBOARD_POLL_MS));
		}
	}
	throw new DirectError(
		502,
		"UPSTREAM_ERROR",
		`${args.label}: project discovery did not complete`,
	);
}

// postJsonRaw returns the parsed body even for non-2xx so callers can inspect
// operation errors; it still throws on transport-level failure via http().
async function postJsonRaw(
	http: OAuthHttp,
	url: string,
	accessToken: string,
	body: unknown,
	headers: Record<string, string>,
	label: string,
): Promise<Rec> {
	const res = await http(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${accessToken}`,
			...headers,
		},
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		throw new DirectError(
			502,
			"UPSTREAM_ERROR",
			`${label}: control-plane request failed (HTTP ${res.status})`,
			{ upstreamStatus: res.status },
		);
	}
	return rec(await res.json());
}
