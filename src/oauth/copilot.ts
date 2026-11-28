// Ported from cliproxy/internal/auth/copilot/client.go @ 47f18e4
// and cliproxy/sdk/auth/copilot.go @ 47f18e4.
// GitHub device-code sign-in, then the GitHub token is exchanged for a
// short-lived Copilot token; refresh is a re-exchange (the GitHub token is
// the credential's refreshToken).
import { providerId } from "../domain/ids.ts";
import type { OAuthCredential, Pending, SignInFlow, SignInStart, SignedIn } from "./flow.ts";
import { OAuthTokenError, type OAuthFetch } from "./http.ts";

const GITHUB_URL = "https://github.com";
const GITHUB_API = "https://api.github.com";
const CLIENT_ID = "Iv1.b507a08c87ecfe98";
const DEFAULT_API = "https://api.individual.githubcopilot.com";
export const COPILOT_CLI_EDITOR = "copilot/1.0.114";

export function copilotCliUserAgent(): string {
	const platform = process.platform === "win32" ? "win32" : process.platform;
	return `${COPILOT_CLI_EDITOR} (${platform} v24.22.1) term/unknown`;
}

// TrustedAPI restricts where inference credentials can be sent.
export function trustedCopilotApi(raw: string): boolean {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (
		url.protocol !== "https:" ||
		url.username !== "" ||
		url.password !== "" ||
		url.host !== url.hostname ||
		url.search !== "" ||
		url.hash !== ""
	) {
		return false;
	}
	if (url.pathname !== "" && url.pathname !== "/") return false;
	switch (url.hostname) {
		case "api.githubcopilot.com":
		case "api.individual.githubcopilot.com":
		case "api.business.githubcopilot.com":
		case "api.enterprise.githubcopilot.com":
			return true;
		default:
			return false;
	}
}

export type CopilotToken = {
	value: string;
	expiresAt: number; // unix seconds
	api: string;
};

// Token.API(): endpoints.api wins when trusted; otherwise the proxy-ep
// segment inside the token value; otherwise the individual default.
export function copilotTokenApi(value: string, endpointsApi: string): string {
	if (endpointsApi !== "") {
		if (!trustedCopilotApi(endpointsApi)) {
			throw new Error("copilot: untrusted API endpoint");
		}
		return endpointsApi.replace(/\/+$/, "");
	}
	for (const part of value.split(";")) {
		if (part.startsWith("proxy-ep=proxy.")) {
			const base = `https://api.${part.slice("proxy-ep=proxy.".length)}`;
			if (!trustedCopilotApi(base)) {
				throw new Error("copilot: untrusted proxy endpoint");
			}
			return base;
		}
	}
	return DEFAULT_API;
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function requestJson(
	fetchImpl: OAuthFetch,
	endpoint: string,
	bearer: string,
	form: Record<string, string> | null,
): Promise<unknown> {
	const headers: Record<string, string> = {
		"user-agent": copilotCliUserAgent(),
		accept: "application/json",
	};
	let method = "GET";
	let body: string | undefined;
	if (form !== null) {
		method = "POST";
		headers["content-type"] = "application/x-www-form-urlencoded";
		body = new URLSearchParams(form).toString();
	}
	if (bearer !== "") headers.authorization = `Bearer ${bearer}`;
	if (endpoint.endsWith("/models")) {
		headers["copilot-integration-id"] = "copilot-sdk";
		headers["x-github-api-version"] = "2026-09-21";
	}
	const res = await fetchImpl(endpoint, { method, headers, body });
	if (res.status < 200 || res.status >= 300) {
		throw new OAuthTokenError(res.status, null, `copilot: upstream HTTP ${res.status}`);
	}
	const text = await res.text();
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new OAuthTokenError(502, null, "copilot: invalid upstream JSON");
	}
}

export type CopilotDeviceCode = {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	expiresIn: number; // seconds
	interval: number; // seconds
};

export async function startCopilotDeviceFlow(fetchImpl: OAuthFetch): Promise<CopilotDeviceCode> {
	const data = await requestJson(fetchImpl, `${GITHUB_URL}/login/device/code`, "", {
		client_id: CLIENT_ID,
		scope: "read:user",
	});
	if (!isRecord(data)) throw new OAuthTokenError(502, null, "copilot: invalid device authorization response");
	const deviceCode = typeof data.device_code === "string" ? data.device_code : "";
	const userCode = typeof data.user_code === "string" ? data.user_code : "";
	const verificationUri = typeof data.verification_uri === "string" ? data.verification_uri : "";
	const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 0;
	const interval = typeof data.interval === "number" ? data.interval : 0;
	if (
		deviceCode === "" ||
		userCode === "" ||
		verificationUri !== `${GITHUB_URL}/login/device` ||
		expiresIn <= 0 ||
		expiresIn > 3600 ||
		interval > 3600
	) {
		throw new OAuthTokenError(502, null, "copilot: invalid device authorization response");
	}
	return { deviceCode, userCode, verificationUri, expiresIn, interval };
}

// One poll tick against the GitHub device token endpoint. Returns the GitHub
// access token, null while authorization is pending, throws on denial/expiry.
export async function pollCopilotDeviceCode(
	fetchImpl: OAuthFetch,
	device: { deviceCode: string },
): Promise<string | null> {
	const data = await requestJson(fetchImpl, `${GITHUB_URL}/login/oauth/access_token`, "", {
		client_id: CLIENT_ID,
		device_code: device.deviceCode,
		grant_type: "urn:ietf:params:oauth:grant-type:device_code",
	});
	if (!isRecord(data)) throw new OAuthTokenError(502, null, "copilot: invalid device token response");
	const token = typeof data.access_token === "string" ? data.access_token : "";
	if (token !== "") return token;
	switch (typeof data.error === "string" ? data.error : "") {
		case "authorization_pending":
		case "slow_down":
			return null;
		case "access_denied":
			throw new OAuthTokenError(400, "access_denied", "copilot: GitHub device authorization denied");
		default:
			throw new OAuthTokenError(400, null, "copilot: GitHub device authorization failed or expired");
	}
}

export type CopilotAccount = { id: number; login: string };

export async function getCopilotAccount(fetchImpl: OAuthFetch, githubToken: string): Promise<CopilotAccount> {
	const data = await requestJson(fetchImpl, `${GITHUB_API}/user`, githubToken, null);
	if (!isRecord(data)) throw new OAuthTokenError(502, null, "copilot: invalid account response");
	const id = typeof data.id === "number" ? data.id : 0;
	const login = typeof data.login === "string" ? data.login : "";
	if (id <= 0) throw new OAuthTokenError(502, null, "copilot: missing GitHub account ID");
	return { id, login };
}

// GET /copilot_internal/v2/token exchanges the GitHub OAuth token for the
// short-lived Copilot API token.
export async function exchangeCopilotToken(fetchImpl: OAuthFetch, githubToken: string, now: number): Promise<CopilotToken> {
	const data = await requestJson(fetchImpl, `${GITHUB_API}/copilot_internal/v2/token`, githubToken, null);
	if (!isRecord(data)) throw new OAuthTokenError(502, null, "copilot: invalid token response");
	const value = typeof data.token === "string" ? data.token : "";
	const expiresAt = typeof data.expires_at === "number" ? data.expires_at : 0;
	const endpoints = isRecord(data.endpoints) ? data.endpoints : {};
	const endpointsApi = typeof endpoints.api === "string" ? endpoints.api : "";
	if (value === "" || expiresAt <= Math.floor(now / 1000)) {
		throw new OAuthTokenError(502, null, "copilot: invalid token response");
	}
	return { value, expiresAt, api: copilotTokenApi(value, endpointsApi) };
}

function credentialFrom(
	githubToken: string,
	account: CopilotAccount,
	token: CopilotToken,
): { credential: OAuthCredential; identity: string; label: string } {
	return {
		credential: {
			kind: "oauth",
			accessToken: token.value,
			refreshToken: githubToken,
			expiresAt: token.expiresAt * 1000,
			meta: {
				base_url: token.api,
				account_id: String(account.id),
				username: account.login,
			},
		},
		// The GitHub numeric id is stable across login renames.
		identity: `gh-${account.id}`,
		label: account.login === "" ? `GitHub ${account.id}` : account.login,
	};
}

async function signInWithGithubToken(
	deps: { fetch: OAuthFetch; now: () => number },
	githubToken: string,
): Promise<SignedIn> {
	const account = await getCopilotAccount(deps.fetch, githubToken);
	const token = await exchangeCopilotToken(deps.fetch, githubToken, deps.now());
	const { credential, identity, label } = credentialFrom(githubToken, account, token);
	return { credential, identity, label, email: null };
}

// A pasted GitHub OAuth token (e.g. `gh auth token`) or a JSON blob carrying
// one under token/access_token/oauth_token/github_token.
function githubTokenFromImport(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === "") throw new Error("copilot: empty token import");
	if (!trimmed.startsWith("{")) return trimmed;
	let data: unknown;
	try {
		data = JSON.parse(trimmed);
	} catch {
		throw new Error("copilot: token import is not valid JSON");
	}
	if (!isRecord(data)) throw new Error("copilot: token import is not a JSON object");
	for (const key of ["github_token", "oauth_token", "access_token", "token"]) {
		const value = data[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	throw new Error("copilot: token import JSON has no token field");
}

export const copilotSignInFlow: SignInFlow = {
	provider: providerId("copilot"),

	async start(deps) {
		const device = await startCopilotDeviceFlow(deps.fetch);
		const start: SignInStart = {
			kind: "device",
			verificationUri: device.verificationUri,
			userCode: device.userCode,
			intervalMs: (device.interval > 0 ? device.interval : 5) * 1000,
			expiresAt: deps.now() + device.expiresIn * 1000,
		};
		const pending: Pending = { deviceCode: device.deviceCode };
		return { start, pending };
	},

	async pollDevice(deps, pending) {
		const deviceCode = pending.deviceCode;
		if (typeof deviceCode !== "string" || deviceCode === "") {
			throw new Error("copilot: device poll missing device code");
		}
		const githubToken = await pollCopilotDeviceCode(deps.fetch, { deviceCode });
		if (githubToken === null) return "pending";
		return signInWithGithubToken(deps, githubToken);
	},

	async importToken(deps, raw) {
		return signInWithGithubToken(deps, githubTokenFromImport(raw));
	},

	async refresh(deps, credential) {
		const githubToken = credential.refreshToken;
		if (githubToken === null || githubToken === "") {
			throw new OAuthTokenError(401, null, "copilot: missing GitHub credential; sign in again");
		}
		const token = await exchangeCopilotToken(deps.fetch, githubToken, deps.now());
		return {
			...credential,
			accessToken: token.value,
			expiresAt: token.expiresAt * 1000,
			meta: { ...credential.meta, base_url: token.api },
		};
	},
};

