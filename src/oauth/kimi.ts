// Ported from cliproxy/internal/auth/kimi/kimi.go @ 47f18e4
// and cliproxy/internal/auth/kimi/token.go @ 47f18e4.
// RFC 8628-style device flow against auth.kimi.com (Kimi Code's OAuth
// client). The token endpoint answers 200 for pending states and carries the
// error in the body; refresh is a refresh_token grant on the same endpoint.
import { createHash, randomUUID } from "node:crypto";
import { hostname, platform, arch } from "node:os";
import { providerId } from "../domain/ids.ts";
import type { OAuthCredential, Pending, SignInFlow, SignInStart, SignedIn } from "./flow.ts";
import { OAuthTokenError, type OAuthFetch } from "./http.ts";

const KIMI_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
export const KIMI_DEFAULT_DOMAIN = "kimi.com";
export const KIMI_DEFAULT_OAUTH_HOST = "https://auth.kimi.com";
export const KIMI_API_BASE_URL = "https://api.kimi.com/coding";
export const KIMI_AI_API_BASE_URL = "https://api.kimi.ai/coding";
const DEFAULT_POLL_INTERVAL_MS = 5000;
const MAX_POLL_MS = 15 * 60_000;
const VERSION = "0.1.0";

export function isKimiAIDomain(domain: string): boolean {
	const d = domain.trim().toLowerCase();
	return d === "kimi.ai" || d === "ai" || d === "kimi-ai" || d.endsWith(".kimi.ai");
}

// The access token is sent to whatever base URL the account stores, and an
// imported auth file can carry its own, so only Kimi's own API hosts pass.
export function trustedKimiApi(raw: string): boolean {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
	if (url.search !== "" || url.hash !== "" || url.port !== "") return false;
	return url.hostname === "api.kimi.com" || url.hostname === "api.kimi.ai";
}

export function kimiApiBaseUrl(domain: string): string {
	return isKimiAIDomain(domain) ? KIMI_AI_API_BASE_URL : KIMI_API_BASE_URL;
}

function kimiOAuthHost(domain: string): string {
	return isKimiAIDomain(domain) ? "https://auth.kimi.ai" : KIMI_DEFAULT_OAUTH_HOST;
}

// auth/kimi.go getDeviceModel: friendly OS name + arch ("macOS arm64").
function deviceModel(): string {
	const osName = platform();
	const name =
		osName === "darwin" ? "macOS" : osName === "win32" ? "Windows" : osName === "linux" ? "Linux" : osName;
	return `${name} ${arch()}`;
}

function commonHeaders(deviceId: string): Record<string, string> {
	return {
		"x-msh-platform": "CLIProxyAPI",
		"x-msh-version": VERSION,
		"x-msh-device-name": hostname() || "unknown",
		"x-msh-device-model": deviceModel(),
		"x-msh-device-id": deviceId,
	};
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function postTokenForm(
	fetchImpl: OAuthFetch,
	url: string,
	deviceId: string,
	fields: Record<string, string>,
): Promise<Rec> {
	const res = await fetchImpl(url, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			accept: "application/json",
			...commonHeaders(deviceId),
		},
		body: new URLSearchParams(fields).toString(),
	});
	const text = await res.text();
	let data: unknown = null;
	try {
		data = JSON.parse(text) as unknown;
	} catch {
		data = null;
	}
	// Kimi answers 200 for pending states; real failures come with a status.
	if (res.status === 401 || res.status === 403) {
		throw new OAuthTokenError(res.status, "invalid_grant", `kimi: request rejected (HTTP ${res.status})`);
	}
	if (res.status < 200 || res.status >= 300) {
		throw new OAuthTokenError(res.status, null, `kimi: request failed (HTTP ${res.status})`);
	}
	if (!isRecord(data)) {
		throw new OAuthTokenError(502, null, "kimi: invalid JSON response");
	}
	return data;
}

export type KimiDeviceCode = {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	expiresIn: number; // seconds
	interval: number; // seconds
};

export async function startKimiDeviceFlow(
	fetchImpl: OAuthFetch,
	domain: string,
	deviceId: string,
): Promise<KimiDeviceCode> {
	const data = await postTokenForm(
		fetchImpl,
		`${kimiOAuthHost(domain)}/api/oauth/device_authorization`,
		deviceId,
		{ client_id: KIMI_CLIENT_ID },
	);
	const deviceCode = typeof data.device_code === "string" ? data.device_code : "";
	const userCode = typeof data.user_code === "string" ? data.user_code : "";
	const verificationUri =
		(typeof data.verification_uri_complete === "string" && data.verification_uri_complete !== ""
			? data.verification_uri_complete
			: typeof data.verification_uri === "string"
				? data.verification_uri
				: "");
	const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 0;
	const interval = typeof data.interval === "number" ? data.interval : 0;
	if (deviceCode === "" || userCode === "" || verificationUri === "") {
		throw new OAuthTokenError(502, null, "kimi: invalid device authorization response");
	}
	return { deviceCode, userCode, verificationUri, expiresIn, interval };
}

export type KimiTokenData = {
	accessToken: string;
	refreshToken: string | null;
	expiresAt: number | null; // unix ms
	tokenType: string | null;
	scope: string | null;
};

// One poll tick. Kimi returns 200 with an `error` field while pending.
export async function pollKimiDeviceCode(
	fetchImpl: OAuthFetch,
	tokenUrl: string,
	deviceId: string,
	deviceCode: string,
	now: number,
): Promise<KimiTokenData | "pending"> {
	const data = await postTokenForm(fetchImpl, tokenUrl, deviceId, {
		client_id: KIMI_CLIENT_ID,
		device_code: deviceCode,
		grant_type: "urn:ietf:params:oauth:grant-type:device_code",
	});
	const error = typeof data.error === "string" ? data.error : "";
	if (error !== "") {
		switch (error) {
			case "authorization_pending":
			case "slow_down":
				return "pending";
			case "expired_token":
				throw new OAuthTokenError(400, "expired_token", "kimi: device code expired");
			case "access_denied":
				throw new OAuthTokenError(400, "access_denied", "kimi: access denied by user");
			default: {
				const desc = typeof data.error_description === "string" ? data.error_description : "";
				throw new OAuthTokenError(400, error, `kimi: OAuth error: ${error}${desc === "" ? "" : ` - ${desc}`}`);
			}
		}
	}
	return kimiTokenFromResponse(data, now);
}

function kimiTokenFromResponse(data: Rec, now: number): KimiTokenData {
	const accessToken = typeof data.access_token === "string" ? data.access_token : "";
	if (accessToken === "") {
		throw new OAuthTokenError(502, null, "kimi: empty access token in response");
	}
	const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 0;
	return {
		accessToken,
		refreshToken: typeof data.refresh_token === "string" && data.refresh_token !== "" ? data.refresh_token : null,
		expiresAt: expiresIn > 0 ? now + Math.floor(expiresIn * 1000) : null,
		tokenType: typeof data.token_type === "string" && data.token_type !== "" ? data.token_type : null,
		scope: typeof data.scope === "string" && data.scope !== "" ? data.scope : null,
	};
}

export async function refreshKimiToken(
	fetchImpl: OAuthFetch,
	tokenUrl: string,
	deviceId: string,
	refreshToken: string,
	now: number,
): Promise<KimiTokenData> {
	const data = await postTokenForm(fetchImpl, tokenUrl, deviceId, {
		client_id: KIMI_CLIENT_ID,
		grant_type: "refresh_token",
		refresh_token: refreshToken,
	});
	const error = typeof data.error === "string" ? data.error : "";
	if (error !== "") {
		throw new OAuthTokenError(400, error, `kimi: refresh failed: ${error}`);
	}
	return kimiTokenFromResponse(data, now);
}

function stableIdentity(seed: string): string {
	return `kimi-${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}

function signedInFrom(
	token: KimiTokenData,
	meta: Record<string, string>,
): SignedIn {
	// Kimi exposes no user-info endpoint in CLIProxy's flow; the refresh token
	// (or access token as fallback) identifies the grant stably.
	const identity = stableIdentity(token.refreshToken ?? token.accessToken);
	return {
		credential: {
			kind: "oauth",
			accessToken: token.accessToken,
			refreshToken: token.refreshToken,
			expiresAt: token.expiresAt,
			meta,
		},
		identity,
		label: "Kimi User",
		email: null,
	};
}

function baseMeta(domain: string, deviceId: string, token: KimiTokenData | null): Record<string, string> {
	const meta: Record<string, string> = {
		base_url: kimiApiBaseUrl(domain),
		domain,
		type: isKimiAIDomain(domain) ? "kimi-ai" : "kimi",
		device_id: deviceId,
	};
	if (token?.tokenType != null) meta.token_type = token.tokenType;
	if (token?.scope != null) meta.scope = token.scope;
	return meta;
}

// KimiTokenStorage (token.go): the vendor CLI's auth JSON.
function credentialFromImport(data: Rec): SignedIn {
	const accessToken = typeof data.access_token === "string" ? data.access_token : "";
	if (accessToken === "") throw new Error("kimi: token import has no access_token");
	const domainRaw = typeof data.domain === "string" && data.domain !== "" ? data.domain
		: typeof data.type === "string" && data.type !== "" ? data.type
		: KIMI_DEFAULT_DOMAIN;
	const domain = isKimiAIDomain(domainRaw) ? "kimi.ai" : KIMI_DEFAULT_DOMAIN;
	const deviceId = typeof data.device_id === "string" ? data.device_id : "";
	const baseUrl = typeof data.base_url === "string" && data.base_url !== ""
		? data.base_url
		: kimiApiBaseUrl(domain);
	if (!trustedKimiApi(baseUrl)) throw new Error("kimi: token import base_url is not a Kimi API host");
	const expiredRaw = typeof data.expired === "string" ? data.expired : "";
	const expiredMs = expiredRaw === "" ? null : Date.parse(expiredRaw);
	const token: KimiTokenData = {
		accessToken,
		refreshToken: typeof data.refresh_token === "string" && data.refresh_token !== "" ? data.refresh_token : null,
		expiresAt: expiredMs !== null && !Number.isNaN(expiredMs) ? expiredMs : null,
		tokenType: typeof data.token_type === "string" && data.token_type !== "" ? data.token_type : null,
		scope: typeof data.scope === "string" && data.scope !== "" ? data.scope : null,
	};
	const meta = baseMeta(domain, deviceId, token);
	meta.base_url = baseUrl;
	return signedInFrom(token, meta);
}

function importTokenRaw(raw: string): SignedIn {
	const trimmed = raw.trim();
	if (trimmed === "") throw new Error("kimi: empty token import");
	if (!trimmed.startsWith("{")) {
		// A bare access token: no refresh token, no expiry known.
		const token: KimiTokenData = {
			accessToken: trimmed,
			refreshToken: null,
			expiresAt: null,
			tokenType: null,
			scope: null,
		};
		return signedInFrom(token, baseMeta(KIMI_DEFAULT_DOMAIN, "", token));
	}
	let data: unknown;
	try {
		data = JSON.parse(trimmed);
	} catch {
		throw new Error("kimi: token import is not valid JSON");
	}
	if (!isRecord(data)) throw new Error("kimi: token import is not a JSON object");
	return credentialFromImport(data);
}

export const kimiSignInFlow: SignInFlow = {
	provider: providerId("kimi"),

	async start(deps) {
		const domain = KIMI_DEFAULT_DOMAIN;
		const deviceId = randomUUID();
		const device = await startKimiDeviceFlow(deps.fetch, domain, deviceId);
		const intervalMs = Math.max(device.interval, DEFAULT_POLL_INTERVAL_MS / 1000) * 1000;
		const expiresIn = device.expiresIn > 0 ? device.expiresIn : Math.floor(MAX_POLL_MS / 1000);
		const start: SignInStart = {
			kind: "device",
			verificationUri: device.verificationUri,
			userCode: device.userCode,
			intervalMs,
			expiresAt: deps.now() + expiresIn * 1000,
		};
		const pending: Pending = {
			deviceCode: device.deviceCode,
			deviceId,
			domain,
			oauthHost: kimiOAuthHost(domain),
			expiresAt: deps.now() + Math.min(expiresIn * 1000, MAX_POLL_MS),
		};
		return { start, pending };
	},

	async pollDevice(deps, pending) {
		const deviceCode = pending.deviceCode;
		const deviceId = pending.deviceId;
		const domain = typeof pending.domain === "string" ? pending.domain : KIMI_DEFAULT_DOMAIN;
		const oauthHost = typeof pending.oauthHost === "string" ? pending.oauthHost : kimiOAuthHost(domain);
		const expiresAt = typeof pending.expiresAt === "number" ? pending.expiresAt : 0;
		if (typeof deviceCode !== "string" || deviceCode === "") {
			throw new Error("kimi: device poll missing device code");
		}
		if (expiresAt > 0 && deps.now() > expiresAt) {
			throw new OAuthTokenError(400, "expired_token", "kimi: device code expired");
		}
		const token = await pollKimiDeviceCode(
			deps.fetch,
			`${oauthHost}/api/oauth/token`,
			typeof deviceId === "string" ? deviceId : "",
			deviceCode,
			deps.now(),
		);
		if (token === "pending") return "pending";
		return signedInFrom(token, baseMeta(domain, typeof deviceId === "string" ? deviceId : "", token));
	},

	async importToken(deps, raw) {
		return importTokenRaw(raw);
	},

	async refresh(deps, credential) {
		const refreshToken = credential.refreshToken;
		if (refreshToken === null || refreshToken === "") {
			throw new OAuthTokenError(401, null, "kimi: missing refresh token; sign in again");
		}
		const domain = credential.meta.domain ?? KIMI_DEFAULT_DOMAIN;
		const deviceId = credential.meta.device_id ?? "";
		const token = await refreshKimiToken(
			deps.fetch,
			`${kimiOAuthHost(domain)}/api/oauth/token`,
			deviceId,
			refreshToken,
			deps.now(),
		);
		return {
			...credential,
			accessToken: token.accessToken,
			refreshToken: token.refreshToken ?? refreshToken,
			expiresAt: token.expiresAt,
			meta: {
				...credential.meta,
				...(token.tokenType != null ? { token_type: token.tokenType } : {}),
				...(token.scope != null ? { scope: token.scope } : {}),
			},
		};
	},
};
