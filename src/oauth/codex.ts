// Ported from cliproxy/internal/auth/codex/openai_auth.go @ 47f18e4,
// cliproxy/internal/auth/codex/pkce.go @ 47f18e4 and
// cliproxy/internal/auth/codex/jwt_parser.go @ 47f18e4.
import type { ProviderId } from "../domain/ids.ts";
import { providerId } from "../domain/ids.ts";
import { EXTERNAL_REFRESH_OWNER, SWITCHYARD_REFRESH_OWNER, CODEX_REFRESH_OWNER_KEY } from "../credentials/ownership.ts";
import type { OAuthCredential, Pending, SignInFlow, SignedIn, FlowDeps, SignInStart } from "./flow.ts";
import {
	OAuthTokenError,
	parseTokenResponse,
	postForm,
	type OAuthFetch,
	type OAuthTokenResponse,
} from "./http.ts";
import { generatePkce } from "./pkce.ts";

export const CODEX_PROVIDER: ProviderId = providerId("codex");

export const CODEX_ENDPOINTS = {
	authorizeUrl: "https://auth.openai.com/oauth/authorize",
	tokenUrl: "https://auth.openai.com/oauth/token",
	clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
	// Fixed installed-app redirect. Switchyard can receive the callback on
	// the host or accept the URL as paste-back from a remote browser.
	redirectUri: "http://localhost:1455/auth/callback",
	authorizeScope: "openid email profile offline_access",
	refreshScope: "openid profile email",
} as const;

export type CodexTokenSet = OAuthTokenResponse & { idToken: string | null };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCodexTokenResponse(data: Record<string, unknown>, what: string): CodexTokenSet {
	const base = parseTokenResponse(data, what);
	const idToken = data.id_token;
	return {
		...base,
		idToken: typeof idToken === "string" && idToken !== "" ? idToken : null,
	};
}

// cliproxy GenerateAuthURL: PKCE S256 plus the codex_cli_simplified_flow flags.
export function codexAuthorizeUrl(state: string, codeChallenge: string): string {
	const params = new URLSearchParams({
		client_id: CODEX_ENDPOINTS.clientId,
		response_type: "code",
		redirect_uri: CODEX_ENDPOINTS.redirectUri,
		scope: CODEX_ENDPOINTS.authorizeScope,
		state,
		code_challenge: codeChallenge,
		code_challenge_method: "S256",
		prompt: "login",
		id_token_add_organizations: "true",
		codex_cli_simplified_flow: "true",
	});
	return `${CODEX_ENDPOINTS.authorizeUrl}?${params.toString()}`;
}

export function exchangeCodexCode(
	fetchImpl: OAuthFetch,
	args: { code: string; codeVerifier: string },
): Promise<CodexTokenSet> {
	return postForm(
		fetchImpl,
		CODEX_ENDPOINTS.tokenUrl,
		{
			grant_type: "authorization_code",
			client_id: CODEX_ENDPOINTS.clientId,
			code: args.code,
			redirect_uri: CODEX_ENDPOINTS.redirectUri,
			code_verifier: args.codeVerifier,
		},
		{ accept: "application/json" },
	).then((data) => parseCodexTokenResponse(data, "exchange"));
}

// cliproxy RefreshTokens: form post with client_id, refresh grant and the
// narrower refresh scope. The response must carry access_token, a positive
// expires_in and a refresh_token, matching the upstream decoder.
export async function refreshCodexToken(
	fetchImpl: OAuthFetch,
	args: { refreshToken: string },
): Promise<CodexTokenSet> {
	const data = await postForm(
		fetchImpl,
		CODEX_ENDPOINTS.tokenUrl,
		{
			client_id: CODEX_ENDPOINTS.clientId,
			grant_type: "refresh_token",
			refresh_token: args.refreshToken,
			scope: CODEX_ENDPOINTS.refreshScope,
		},
		{ accept: "application/json" },
	);
	const accessToken = data.access_token;
	const expiresIn = data.expires_in;
	const refreshToken = data.refresh_token;
	if (
		typeof accessToken !== "string" ||
		accessToken.trim() === "" ||
		typeof expiresIn !== "number" ||
		expiresIn <= 0 ||
		typeof refreshToken !== "string" ||
		refreshToken.trim() === ""
	) {
		throw new OAuthTokenError(502, null, "token refresh returned an incomplete token response");
	}
	const idToken = data.id_token;
	return {
		accessToken,
		refreshToken,
		expiresIn,
		idToken: typeof idToken === "string" && idToken !== "" ? idToken : null,
	};
}

// --- id_token claims (jwt_parser.go) -------------------------------------

export type CodexClaims = {
	email: string;
	accountId: string;
	userId: string;
	planType: string;
};

export const CODEX_DEFAULT_PLAN = "free";

// Unverified JWT claims are hints for account metadata and refresh scheduling only.
function parseJwtPayload(token: string | null): Record<string, unknown> | null {
	if (token === null) return null;
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	let payload: unknown;
	try {
		payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
	} catch {
		return null;
	}
	return isRecord(payload) ? payload : null;
}

export function parseCodexIdToken(token: string | null): CodexClaims | null {
	const payload = parseJwtPayload(token);
	if (payload === null) return null;
	const auth = payload["https://api.openai.com/auth"];
	const authInfo = isRecord(auth) ? auth : {};
	const str = (value: unknown): string => (typeof value === "string" ? value : "");
	const planType = str(authInfo.chatgpt_plan_type).trim();
	return {
		email: str(payload.email),
		accountId: str(authInfo.chatgpt_account_id),
		userId: str(authInfo.chatgpt_user_id) || str(payload.sub),
		planType: planType === "" ? CODEX_DEFAULT_PLAN : planType,
	};
}

function claimsMeta(claims: CodexClaims | null, idToken: string | null): Record<string, string> {
	const meta: Record<string, string> = {};
	if (idToken !== null) meta.id_token = idToken;
	if (claims !== null) {
		if (claims.accountId !== "") meta.account_id = claims.accountId;
		if (claims.email !== "") meta.email = claims.email;
		meta.plan_type = claims.planType;
	}
	return meta;
}

function identityOf(claims: CodexClaims | null, fallback: Record<string, string>): string {
	const candidate =
		claims !== null && claims.accountId !== ""
			? claims.accountId
			: claims !== null && claims.email !== ""
				? claims.email
				: claims !== null && claims.userId !== ""
					? claims.userId
					: fallback.account_id ?? fallback.email ?? "";
	return candidate;
}

function signedInFrom(
	tokens: CodexTokenSet,
	now: number,
	priorMeta: Record<string, string> = {},
): SignedIn {
	const claims = parseCodexIdToken(tokens.idToken);
	const meta: Record<string, string> = {
		...priorMeta,
		...claimsMeta(claims, tokens.idToken),
		[CODEX_REFRESH_OWNER_KEY]: SWITCHYARD_REFRESH_OWNER,
	};
	const identity = identityOf(claims, meta);
	const email = claims?.email ?? (meta.email !== undefined && meta.email !== "" ? meta.email : null);
	const label = email ?? "ChatGPT account";
	return {
		credential: {
			kind: "oauth",
			accessToken: tokens.accessToken,
			refreshToken: tokens.refreshToken,
			expiresAt: now + tokens.expiresIn * 1000,
			meta,
		},
		identity,
		label,
		email,
	};
}

// --- ~/.codex/auth.json import ---------------------------------------------

// Current Codex CLI auth files keep ChatGPT credentials under tokens; legacy exports are flat.
export function parseCodexAuthJson(raw: string): {
	accessToken: string;
	refreshToken: string | null;
	expiresAt: number | null;
	meta: Record<string, string>;
} {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		throw new Error("codex auth file is not valid JSON");
	}
	if (!isRecord(data)) throw new Error("codex auth file must be a JSON object");
	if (data.auth_mode !== undefined && data.auth_mode !== "chatgpt") {
		throw new Error("codex auth file has an unsupported auth mode");
	}
	const nested = data.tokens;
	const tokens = data.auth_mode === "chatgpt" || (isRecord(nested) && nested.access_token !== undefined) ? nested : data;
	if (!isRecord(tokens)) throw new Error("codex auth file has no access_token");
	const accessToken = tokens.access_token;
	if (typeof accessToken !== "string" || accessToken.trim() === "") {
		throw new Error("codex auth file has no access_token");
	}
	if (!/^[A-Za-z0-9._~+/-]+=*$/.test(accessToken)) {
		throw new Error("codex auth file has an invalid access_token");
	}
	const refreshToken = tokens.refresh_token;
	const idToken = tokens.id_token;
	const claims = typeof idToken === "string" ? parseCodexIdToken(idToken) : null;
	const meta: Record<string, string> = {};
	const put = (key: string, value: unknown) => {
		if (typeof value === "string" && value.trim() !== "") meta[key] = value;
	};
	put("id_token", idToken);
	put("account_id", claims?.accountId || tokens.account_id);
	put("email", data.email ?? claims?.email);
	put("plan_type", data.plan_type ?? claims?.planType);
	let expiresAt = typeof data.expired === "string" ? Date.parse(data.expired) : NaN;
	if (!Number.isFinite(expiresAt)) {
		const exp = parseJwtPayload(accessToken)?.exp;
		// JWT NumericDate is in seconds, bounded by JavaScript's Date range. last_refresh is not an expiry.
		expiresAt = typeof exp === "number" && exp > 0 && exp <= 8.64e12 ? exp * 1000 : NaN;
	}
	return {
		accessToken,
		refreshToken: typeof refreshToken === "string" && refreshToken.trim() !== "" ? refreshToken : null,
		expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
		meta,
	};
}

// --- SignInFlow ------------------------------------------------------------

function pendingString(pending: Pending, key: string): string {
	const value = pending[key];
	if (typeof value !== "string" || value === "") {
		throw new Error(`codex sign-in is missing ${key}`);
	}
	return value;
}

export const codexSignInFlow: SignInFlow = {
	provider: CODEX_PROVIDER,

	async start(_deps: FlowDeps, _input: { redirectUri: string }) {
		const pkce = generatePkce();
		const start: SignInStart = {
			kind: "redirect",
			authUrl: codexAuthorizeUrl(pkce.state, pkce.codeChallenge),
			pasteBack: true,
		};
		const pending: Pending = { state: pkce.state, codeVerifier: pkce.codeVerifier };
		return { start, pending };
	},

	async completeRedirect(deps: FlowDeps, pending: Pending, input: { code: string; state: string | null }) {
		const expected = pendingString(pending, "state");
		if (input.state !== null && input.state !== expected) {
			throw new Error("codex sign-in: state mismatch");
		}
		const tokens = await exchangeCodexCode(deps.fetch, {
			code: input.code,
			codeVerifier: pendingString(pending, "codeVerifier"),
		});
		return signedInFrom(tokens, deps.now());
	},

	async importToken(deps: FlowDeps, raw: string): Promise<SignedIn> {
		const parsed = parseCodexAuthJson(raw);
		const claims = parseCodexIdToken(
			typeof parsed.meta.id_token === "string" ? parsed.meta.id_token : null,
		);
		const identity = identityOf(claims, parsed.meta);
		const email = claims?.email ?? (parsed.meta.email !== undefined && parsed.meta.email !== "" ? parsed.meta.email : null);
		return {
			credential: {
				kind: "oauth",
				accessToken: parsed.accessToken,
				refreshToken: parsed.refreshToken,
				expiresAt: parsed.expiresAt,
				meta: { ...parsed.meta, [CODEX_REFRESH_OWNER_KEY]: EXTERNAL_REFRESH_OWNER },
			},
			identity,
			label: email ?? "ChatGPT account",
			email,
		};
	},

	async refresh(deps: FlowDeps, credential: OAuthCredential): Promise<OAuthCredential> {
		if (credential.refreshToken === null || credential.refreshToken === "") {
			throw new Error("codex: credential has no refresh token");
		}
		const tokens = await refreshCodexToken(deps.fetch, { refreshToken: credential.refreshToken });
		return signedInFrom(tokens, deps.now(), credential.meta).credential;
	},
};
