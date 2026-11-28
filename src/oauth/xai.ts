// Ported from cliproxy/internal/auth/xai/{types,xai,token}.go @ 47f18e4.
// xAI Grok subscription sign-in is RFC 8628 device authorization against
// https://auth.x.ai (OIDC discovery), with tokens usable on both the official
// API (api.x.ai) and the Grok CLI chat proxy (cli-chat-proxy.grok.com).
import { requireTrustedHttpsUrl } from "../net/trusted-url.ts";
import { providerId } from "../domain/ids.ts";
import {
	defaultOAuthFetch,
	getJson,
	OAuthTokenError,
	parseTokenResponse,
	postForm,
	type OAuthFetch,
	type OAuthTokenResponse,
} from "./http.ts";
import type {
	FlowDeps,
	OAuthCredential,
	Pending,
	SignInFlow,
	SignInStart,
	SignedIn,
} from "./flow.ts";

export const XAI_ISSUER = "https://auth.x.ai";
export const XAI_DISCOVERY_URL = `${XAI_ISSUER}/.well-known/openid-configuration`;
export const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export const XAI_SCOPE = "openid profile email offline_access grok-cli:access api:access";
export const XAI_DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

// Default poll interval when the device endpoint omits `interval`
// (xai.go defaultPollInterval = 5s).
export const XAI_DEFAULT_POLL_MS = 5_000;

export type XaiEndpoints = {
	deviceAuthorizationEndpoint: string;
	tokenEndpoint: string;
};

function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

// ValidateOAuthEndpoint: discovery endpoints must be https on *.x.ai.
export const XAI_TRUSTED_HOSTS: readonly string[] = [".x.ai", ".grok.com"];

function validateOAuthEndpoint(rawURL: string, field: string): string {
	const url = str(rawURL);
	if (url === "") throw new Error(`xai discovery ${field} is empty`);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`xai discovery ${field} is invalid: ${url}`);
	}
	if (parsed.protocol !== "https:") {
		throw new Error(`xai discovery ${field} must use https: ${JSON.stringify(url)}`);
	}
	const host = parsed.hostname.toLowerCase();
	if (host !== "x.ai" && !host.endsWith(".x.ai")) {
		throw new Error(`xai discovery ${field} host ${JSON.stringify(host)} is not on x.ai`);
	}
	return url;
}

// Discover resolves xAI OAuth endpoints through OIDC discovery.
export async function discoverXaiEndpoints(fetchImpl: OAuthFetch): Promise<XaiEndpoints> {
	const doc = await getJson(fetchImpl, XAI_DISCOVERY_URL, { accept: "application/json" });
	return {
		deviceAuthorizationEndpoint: validateOAuthEndpoint(
			str(doc["device_authorization_endpoint"]),
			"device_authorization_endpoint",
		),
		tokenEndpoint: validateOAuthEndpoint(str(doc["token_endpoint"]), "token_endpoint"),
	};
}

// parseJWTIdentity decodes the payload of an OIDC id_token without verifying
// the signature (identity hint only; the token itself is never trusted data).
export function parseXaiJwtIdentity(token: string): { email: string; subject: string } {
	const parts = token.split(".");
	if (parts.length < 2) return { email: "", subject: "" };
	try {
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
		return { email: str(payload["email"]), subject: str(payload["sub"]) };
	} catch {
		return { email: "", subject: "" };
	}
}

export type XaiTokenData = OAuthTokenResponse & {
	idToken: string | null;
	email: string;
	subject: string;
};

function buildTokenData(data: Record<string, unknown>): XaiTokenData {
	const parsed = parseTokenResponse(data, "xai");
	const idToken = str(data["id_token"]);
	const identity = idToken === "" ? { email: "", subject: "" } : parseXaiJwtIdentity(idToken);
	return { ...parsed, idToken: idToken === "" ? null : idToken, ...identity };
}

const DEVICE_HEADERS = { accept: "application/json" } as const;

export async function requestXaiDeviceCode(
	fetchImpl: OAuthFetch,
	ep: XaiEndpoints,
): Promise<{ deviceCode: string; userCode: string; verificationUri: string; intervalMs: number; expiresInS: number }> {
	const res = await fetchImpl(ep.deviceAuthorizationEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", ...DEVICE_HEADERS },
		body: new URLSearchParams({ client_id: XAI_CLIENT_ID, scope: XAI_SCOPE }).toString(),
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new OAuthTokenError(res.status, null, `xai device code request failed with status ${res.status}${text === "" ? "" : `: ${text.slice(0, 300)}`}`);
	}
	const data = (await res.json()) as Record<string, unknown>;
	const deviceCode = str(data["device_code"]);
	const userCode = str(data["user_code"]);
	const verificationUri = str(data["verification_uri_complete"]) || str(data["verification_uri"]);
	if (deviceCode === "" || userCode === "" || verificationUri === "") {
		throw new Error("xai device code response missing required fields");
	}
	const intervalS = typeof data["interval"] === "number" && data["interval"] > 0 ? data["interval"] : 0;
	const expiresInS = typeof data["expires_in"] === "number" && data["expires_in"] > 0 ? data["expires_in"] : 1800;
	return {
		deviceCode,
		userCode,
		verificationUri,
		intervalMs: intervalS > 0 ? intervalS * 1000 : XAI_DEFAULT_POLL_MS,
		expiresInS,
	};
}

// exchangeDeviceCode posts one device-code poll. Returns null while the owner
// has not finished (authorization_pending / slow_down), throws on terminal
// errors. Mirrors exchangeDeviceCode in xai.go.
async function pollXaiDeviceToken(
	fetchImpl: OAuthFetch,
	tokenEndpoint: string,
	deviceCode: string,
): Promise<XaiTokenData | null> {
	const res = await fetchImpl(tokenEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", ...DEVICE_HEADERS },
		body: new URLSearchParams({
			grant_type: XAI_DEVICE_GRANT,
			device_code: deviceCode,
			client_id: XAI_CLIENT_ID,
		}).toString(),
	});
	let payload: Record<string, unknown>;
	try {
		payload = (await res.json()) as Record<string, unknown>;
	} catch {
		payload = {};
	}
	const error = str(payload["error"]);
	if (error !== "") {
		if (error === "authorization_pending" || error === "slow_down") return null;
		if (error === "expired_token") throw new OAuthTokenError(res.status, error, "xai device code expired");
		if (error === "access_denied") throw new OAuthTokenError(res.status, error, "xai device authorization denied");
		const desc = str(payload["error_description"]);
		throw new OAuthTokenError(res.status, error, `xai device token error: ${error}${desc === "" ? "" : `: ${desc}`}`);
	}
	if (!res.ok) {
		throw new OAuthTokenError(res.status, null, `xai device token request failed with status ${res.status}`);
	}
	return buildTokenData(payload);
}

export async function refreshXaiToken(
	fetchImpl: OAuthFetch,
	tokenEndpoint: string,
	refreshToken: string,
): Promise<XaiTokenData> {
	const data = await postForm(
		fetchImpl,
		tokenEndpoint,
		{ grant_type: "refresh_token", client_id: XAI_CLIENT_ID, refresh_token: refreshToken },
		DEVICE_HEADERS,
	);
	return buildTokenData(data);
}

function signedInFromToken(token: XaiTokenData, now: number, base: Record<string, string>): SignedIn {
	const meta: Record<string, string> = { ...base };
	if (token.idToken !== null) meta["id_token"] = token.idToken;
	if (token.email !== "") meta["email"] = token.email;
	if (token.subject !== "") meta["sub"] = token.subject;
	const identity = token.email !== "" ? token.email : token.subject !== "" ? token.subject : "account";
	return {
		credential: {
			kind: "oauth",
			accessToken: token.accessToken,
			refreshToken: token.refreshToken,
			expiresAt: now + token.expiresIn * 1000,
			meta,
		},
		identity,
		label: `xAI (${identity})`,
		email: token.email === "" ? null : token.email,
	};
}

// TokenStorage JSON written by CLIProxyAPI's xai auth files (token.go).
// importToken accepts that file verbatim, or a bare access token is rejected —
// the flow requires refresh-capable material.
function parseTokenStorage(raw: string): { accessToken: string; refreshToken: string | null; expiresIn: number; meta: Record<string, string> } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("xai token import: expected the xAI auth JSON file contents");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("xai token import: expected a JSON object");
	}
	const data = parsed as Record<string, unknown>;
	const accessToken = str(data["access_token"]);
	if (accessToken === "") throw new Error("xai token import: missing access_token");
	const meta: Record<string, string> = {};
	for (const key of ["id_token", "token_type", "base_url", "token_endpoint", "using_api", "auth_kind"] as const) {
		const value = str(data[key]);
		if (value !== "") meta[key] = value;
	}
	// The token is sent to both of these later, so they must be xAI's own hosts.
	if (meta["token_endpoint"] !== undefined) validateOAuthEndpoint(meta["token_endpoint"], "token_endpoint");
	if (meta["base_url"] !== undefined) requireTrustedHttpsUrl(meta["base_url"], XAI_TRUSTED_HOSTS, "xai base_url");
	const email = str(data["email"]);
	const subject = str(data["sub"]);
	if (email !== "") meta["email"] = email;
	if (subject !== "") meta["sub"] = subject;
	const expiresIn = typeof data["expires_in"] === "number" && data["expires_in"] > 0 ? data["expires_in"] : 0;
	const refreshToken = str(data["refresh_token"]);
	return { accessToken, refreshToken: refreshToken === "" ? null : refreshToken, expiresIn, meta };
}

export function createXaiFlow(): SignInFlow {
	return {
		provider: providerId("xai"),

		async start(deps: FlowDeps): Promise<{ start: SignInStart; pending: Pending }> {
			const ep = await discoverXaiEndpoints(deps.fetch ?? defaultOAuthFetch);
			const code = await requestXaiDeviceCode(deps.fetch ?? defaultOAuthFetch, ep);
			const pending: Pending = {
				deviceCode: code.deviceCode,
				tokenEndpoint: ep.tokenEndpoint,
				expiresAt: deps.now() + code.expiresInS * 1000,
			};
			return {
				start: {
					kind: "device",
					verificationUri: code.verificationUri,
					userCode: code.userCode,
					intervalMs: code.intervalMs,
					expiresAt: deps.now() + code.expiresInS * 1000,
				},
				pending,
			};
		},

		async pollDevice(deps: FlowDeps, pending: Pending): Promise<SignedIn | "pending"> {
			const fetchImpl = deps.fetch ?? defaultOAuthFetch;
			if (deps.now() > Number(pending["expiresAt"])) {
				throw new OAuthTokenError(400, "expired_token", "xai device code expired");
			}
			const tokenEndpoint = str(pending["tokenEndpoint"]);
			const deviceCode = str(pending["deviceCode"]);
			if (tokenEndpoint === "" || deviceCode === "") {
				throw new Error("xai device poll: pending state is incomplete");
			}
			const token = await pollXaiDeviceToken(fetchImpl, tokenEndpoint, deviceCode);
			if (token === null) return "pending";
			return signedInFromToken(token, deps.now(), { token_endpoint: tokenEndpoint });
		},

		async importToken(deps: FlowDeps, raw: string): Promise<SignedIn> {
			const stored = parseTokenStorage(raw);
			const now = deps.now();
			const identity = stored.meta["email"] ?? stored.meta["sub"] ?? "account";
			const meta: Record<string, string> = { ...stored.meta };
			// refresh() falls back to OIDC discovery when this is empty.
			if (meta["token_endpoint"] === undefined) meta["token_endpoint"] = "";
			return {
				credential: {
					kind: "oauth",
					accessToken: stored.accessToken,
					refreshToken: stored.refreshToken,
					expiresAt: stored.expiresIn > 0 ? now + stored.expiresIn * 1000 : null,
					meta,
				},
				identity,
				label: `xAI (${identity})`,
				email: stored.meta["email"] === undefined ? null : stored.meta["email"],
			};
		},

		async refresh(deps: FlowDeps, credential: OAuthCredential): Promise<OAuthCredential> {
			const fetchImpl = deps.fetch ?? defaultOAuthFetch;
			if (credential.refreshToken === null || credential.refreshToken === "") {
				throw new OAuthTokenError(400, "invalid_grant", "xai credential has no refresh token");
			}
			const storedEndpoint = credential.meta["token_endpoint"];
			const tokenEndpoint =
				storedEndpoint !== undefined && storedEndpoint !== ""
					? validateOAuthEndpoint(storedEndpoint, "token_endpoint")
					: (await discoverXaiEndpoints(fetchImpl)).tokenEndpoint;
			const token = await refreshXaiToken(fetchImpl, tokenEndpoint, credential.refreshToken);
			const meta: Record<string, string> = { ...credential.meta, token_endpoint: tokenEndpoint };
			if (token.idToken !== null) meta["id_token"] = token.idToken;
			if (token.email !== "") meta["email"] = token.email;
			if (token.subject !== "") meta["sub"] = token.subject;
			return {
				kind: "oauth",
				accessToken: token.accessToken,
				refreshToken: token.refreshToken ?? credential.refreshToken,
				expiresAt: deps.now() + token.expiresIn * 1000,
				meta,
			};
		},
	};
}
