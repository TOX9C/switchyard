// Ported from cliproxy/internal/auth/devin/{devin_auth,user_status}.go @ 47f18e4.
// Devin sign-in is PKCE against app.devin.ai; the CLI has no loopback the
// dashboard can reach, so the flow is pasteBack: the owner pastes the code
// (or the final redirect URL) back. Exchange yields a session token that does
// not expire; refresh() returns the credential unchanged.
import { createHash } from "node:crypto";
import { providerId } from "../domain/ids.ts";
import {
	buildGetUserStatusRequest,
	parseGetUserStatusResponse,
} from "../providers/devin-parse.ts";
import { DEVIN_DEFAULT_BASE_URL, DEVIN_GET_USER_STATUS_PATH } from "../providers/devin-wire.ts";
import { generatePkce } from "./pkce.ts";
import {
	defaultOAuthFetch,
	getJson,
	OAuthTokenError,
	type OAuthFetch,
} from "./http.ts";
import type {
	FlowDeps,
	OAuthCredential,
	Pending,
	SignInFlow,
	SignInStart,
	SignedIn,
} from "./flow.ts";

export const DEVIN_APP_BASE_URL = "https://app.devin.ai";
export const DEVIN_API_BASE_URL = "https://api.devin.ai";
export const DEVIN_SERVER_BASE_URL = DEVIN_DEFAULT_BASE_URL;

const DEVIN_TOKEN_PREFIX = "devin-session-token$";

// FormatSessionToken: session tokens carry the devin-session-token$ prefix.
export function formatDevinSessionToken(rawToken: string): string {
	const t = rawToken.trim();
	if (t.startsWith(DEVIN_TOKEN_PREFIX)) return t;
	if (t.startsWith("eyJ")) return DEVIN_TOKEN_PREFIX + t;
	return t;
}

// BuildAuthorizationURL with no redirect_uri emits the headless
// cli_pkce_marker=1 variant, matching the official Devin CLI binary.
export function devinAuthorizeUrl(codeChallenge: string, state: string): string {
	const params = new URLSearchParams({
		state,
		prompt: "select_account",
		code_challenge: codeChallenge,
		code_challenge_method: "S256",
		cli_pkce_marker: "1",
	});
	return `${DEVIN_APP_BASE_URL}/auth/cli/continue?${params.toString()}`;
}

// The dashboard paste may contain the bare code or the full redirect URL.
function extractCode(input: string): string {
	const trimmed = input.trim();
	if (trimmed === "") return "";
	try {
		const url = new URL(trimmed);
		const code = url.searchParams.get("code");
		if (code !== null && code !== "") return code;
	} catch {
		// not a URL; fall through
	}
	const match = /[?&]code=([^&\s]+)/.exec(trimmed);
	return match !== null ? decodeURIComponent(match[1]) : trimmed;
}

async function exchangeCode(fetchImpl: OAuthFetch, code: string, codeVerifier: string): Promise<string> {
	const res = await fetchImpl(`${DEVIN_API_BASE_URL}/auth/cli/token`, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify({ code, code_verifier: codeVerifier }),
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new OAuthTokenError(res.status, null, `devin token exchange failed with status ${res.status}${text === "" ? "" : `: ${text.slice(0, 300)}`}`);
	}
	const data = (await res.json()) as Record<string, unknown>;
	const token = typeof data["token"] === "string" ? data["token"].trim() : "";
	if (token === "") throw new OAuthTokenError(502, null, "devin token exchange returned no token");
	return token;
}

// FetchSelfProfile: GET /v3/self (best-effort identity fields).
async function fetchSelfProfile(
	fetchImpl: OAuthFetch,
	sessionToken: string,
): Promise<{ userName: string; userId: string; orgId: string }> {
	try {
		const data = await getJson(fetchImpl, `${DEVIN_API_BASE_URL}/v3/self`, {
			authorization: `Bearer ${sessionToken}`,
			accept: "application/json",
		});
		const pick = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : "");
		return { userName: pick("user_name"), userId: pick("user_id"), orgId: pick("org_id") };
	} catch {
		return { userName: "", userId: "", orgId: "" };
	}
}

// FetchUserStatus: unary Connect-RPC GetUserStatus (best-effort plan/quota).
async function fetchUserStatus(
	fetchImpl: OAuthFetch,
	sessionToken: string,
): Promise<{ email: string; plan: string }> {
	try {
		const body = buildGetUserStatusRequest(sessionToken, "");
		const res = await fetchImpl(`${DEVIN_SERVER_BASE_URL}${DEVIN_GET_USER_STATUS_PATH}`, {
			method: "POST",
			headers: {
				authorization: `Basic ${sessionToken}-${sessionToken}`,
				"content-type": "application/proto",
				"connect-protocol-version": "1",
				accept: "*/*",
			},
			body: body as unknown as string,
		});
		if (!res.ok) return { email: "", plan: "" };
		const buf = await res.arrayBuffer();
		const status = parseGetUserStatusResponse(new Uint8Array(buf));
		return { email: status.email, plan: status.plan };
	} catch {
		return { email: "", plan: "" };
	}
}

function buildSignedIn(
	sessionToken: string,
	profile: { userName: string; userId: string; orgId: string },
	status: { email: string; plan: string },
): SignedIn {
	const identity =
		profile.userName !== "" ? profile.userName : profile.userId !== "" ? profile.userId : `user-${createHash("sha256").update(sessionToken).digest("hex").slice(0, 8)}`;
	const meta: Record<string, string> = {
		auth_kind: "oauth",
		base_url: DEVIN_SERVER_BASE_URL,
	};
	if (profile.userName !== "") meta["user_name"] = profile.userName;
	if (profile.userId !== "") meta["user_id"] = profile.userId;
	if (profile.orgId !== "") meta["org_id"] = profile.orgId;
	if (status.email !== "") meta["email"] = status.email;
	if (status.plan !== "") meta["plan"] = status.plan;
	const label = status.email !== "" ? `Devin (${identity} - ${status.email})` : `Devin (${identity})`;
	return {
		credential: {
			kind: "oauth",
			accessToken: sessionToken,
			refreshToken: null,
			expiresAt: null,
			meta,
		},
		identity,
		label,
		email: status.email === "" ? null : status.email,
	};
}

async function finalizeSignIn(fetchImpl: OAuthFetch, rawToken: string): Promise<SignedIn> {
	const sessionToken = formatDevinSessionToken(rawToken);
	const [profile, status] = await Promise.all([
		fetchSelfProfile(fetchImpl, sessionToken),
		fetchUserStatus(fetchImpl, sessionToken),
	]);
	return buildSignedIn(sessionToken, profile, status);
}

function parseTokenJson(raw: string): Record<string, unknown> | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function createDevinFlow(): SignInFlow {
	return {
		provider: providerId("devin"),

		async start(_deps: FlowDeps): Promise<{ start: SignInStart; pending: Pending }> {
			const { state, codeVerifier, codeChallenge } = generatePkce();
			return {
				start: { kind: "redirect", authUrl: devinAuthorizeUrl(codeChallenge, state), pasteBack: true },
				pending: { state, codeVerifier },
			};
		},

		async completeRedirect(deps: FlowDeps, pending: Pending, input: { code: string; state: string | null }): Promise<SignedIn> {
			const fetchImpl = deps.fetch ?? defaultOAuthFetch;
			const expectedState = typeof pending["state"] === "string" ? pending["state"] : "";
			if (input.state !== null && expectedState !== "" && input.state !== expectedState) {
				throw new OAuthTokenError(400, null, "devin sign-in: state mismatch");
			}
			const codeVerifier = typeof pending["codeVerifier"] === "string" ? pending["codeVerifier"] : "";
			if (codeVerifier === "") throw new Error("devin sign-in: pending state is incomplete");
			const code = extractCode(input.code);
			if (code === "") throw new OAuthTokenError(400, null, "devin sign-in: missing authorization code");
			const token = await exchangeCode(fetchImpl, code, codeVerifier);
			return finalizeSignIn(fetchImpl, token);
		},

		// Devin session tokens do not expire; upstream Refresh only re-reads
		// profile/quota metadata, which Switchyard does not persist.
		async refresh(_deps: FlowDeps, credential: OAuthCredential): Promise<OAuthCredential> {
			return credential;
		},

		async importToken(deps: FlowDeps, raw: string): Promise<SignedIn> {
			const fetchImpl = deps.fetch ?? defaultOAuthFetch;
			const parsed = parseTokenJson(raw);
			if (parsed !== null) {
				const token =
					(typeof parsed["session_token"] === "string" && parsed["session_token"]) ||
					(typeof parsed["api_key"] === "string" && parsed["api_key"]) ||
					(typeof parsed["access_token"] === "string" && parsed["access_token"]) ||
					(typeof parsed["token"] === "string" && parsed["token"]) ||
					"";
				if (token === "") throw new Error("devin token import: missing session token");
				const profile = {
					userName: typeof parsed["user_name"] === "string" ? parsed["user_name"] : "",
					userId: typeof parsed["user_id"] === "string" ? parsed["user_id"] : "",
					orgId: typeof parsed["org_id"] === "string" ? parsed["org_id"] : "",
				};
				const sessionToken = formatDevinSessionToken(token);
				const signedIn = await finalizeSignIn(fetchImpl, sessionToken);
				// Prefer fields from the imported file when present.
				const meta = { ...signedIn.credential.meta };
				if (profile.userName !== "") meta["user_name"] = profile.userName;
				if (profile.userId !== "") meta["user_id"] = profile.userId;
				if (profile.orgId !== "") meta["org_id"] = profile.orgId;
				return {
					...signedIn,
					credential: { ...signedIn.credential, meta },
					identity: profile.userName !== "" ? profile.userName : profile.userId !== "" ? profile.userId : signedIn.identity,
				};
			}
			const token = raw.trim();
			if (token === "") throw new Error("devin token import: empty token");
			return finalizeSignIn(fetchImpl, token);
		},
	};
}

