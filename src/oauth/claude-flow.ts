// Ported from cliproxy/internal/auth/claude/anthropic_auth.go @ 47f18e4
// SignInFlow for Claude Code OAuth. The public client is pinned to its
// registered http://localhost:54545/callback redirect, so the browser lands
// on a dead port and the owner pastes the redirect URL back (pasteBack).
import { providerId } from "../domain/ids.ts";
import type { OAuthCredential, SignedIn, SignInFlow } from "./flow.ts";
import {
	CLAUDE_ENDPOINTS,
	claudeAuthorizeUrl,
	exchangeClaudeCode,
	fetchClaudeProfile,
	refreshClaudeCode,
	type ClaudeEndpoints,
} from "./claude.ts";
import { generatePkce } from "./pkce.ts";
import { CLAUDE_CODE_CLIENT } from "./public-clients.ts";
import { OAuthTokenError, type OAuthFetch } from "./http.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pendingString(pending: Readonly<Record<string, string | number>>, key: string): string {
	const value = pending[key];
	if (typeof value !== "string" || value === "") {
		throw new Error(`sign-in state is missing ${key}`);
	}
	return value;
}

function claudeEndpoints(redirectUri: string): ClaudeEndpoints {
	return { ...CLAUDE_ENDPOINTS, redirectUri };
}

function toCredential(
	accessToken: string,
	refreshToken: string | null,
	expiresIn: number,
	meta: Record<string, string>,
	now: number,
): OAuthCredential {
	return {
		kind: "oauth",
		accessToken,
		refreshToken,
		expiresAt: now + expiresIn * 1000,
		meta,
	};
}

async function profileMeta(fetchImpl: OAuthFetch, accessToken: string): Promise<Record<string, string>> {
	try {
		return await fetchClaudeProfile(fetchImpl, accessToken);
	} catch {
		return {};
	}
}

function signedIn(
	credential: OAuthCredential,
	meta: Record<string, string>,
): SignedIn {
	const email = typeof meta.email === "string" && meta.email !== "" ? meta.email : null;
	const identity = email ?? meta.account_uuid ?? meta.sub ?? "";
	return {
		credential,
		identity,
		label: email ?? "claude-code account",
		email,
	};
}

// ~/.claude/.credentials.json keeps the Claude Code OAuth grant under
// claudeAiOauth; a bare {accessToken, refreshToken, expiresAt} object and a
// lone access token are accepted too.
async function importClaudeToken(
	fetchImpl: OAuthFetch,
	raw: string,
	now: number,
): Promise<SignedIn> {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		throw new Error("token import must be JSON (the Claude Code credentials file or a token object)");
	}
	let grant: Record<string, unknown> | null = null;
	if (isRecord(data)) {
		if (isRecord(data.claudeAiOauth)) grant = data.claudeAiOauth;
		else if (typeof data.accessToken === "string" || typeof data.access_token === "string") grant = data;
	}
	if (grant === null) throw new Error("no Claude OAuth grant found in the pasted JSON");
	const accessToken =
		typeof grant.accessToken === "string" && grant.accessToken !== ""
			? grant.accessToken
			: typeof grant.access_token === "string" && grant.access_token !== ""
				? grant.access_token
				: null;
	if (accessToken === null) throw new Error("Claude OAuth grant has no access token");
	const refreshToken =
		typeof grant.refreshToken === "string" && grant.refreshToken !== ""
			? grant.refreshToken
			: typeof grant.refresh_token === "string" && grant.refresh_token !== ""
				? grant.refresh_token
				: null;
	// Claude Code stores expiresAt as epoch milliseconds; accept seconds too.
	const rawExpiry = grant.expiresAt ?? grant.expires_at;
	let expiresAt: number | null = null;
	if (typeof rawExpiry === "number" && Number.isFinite(rawExpiry) && rawExpiry > 0) {
		expiresAt = rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry;
	}
	const meta = await profileMeta(fetchImpl, accessToken);
	const credential: OAuthCredential = {
		kind: "oauth",
		accessToken,
		refreshToken,
		expiresAt: expiresAt ?? now + 3600_000,
		meta,
	};
	return signedIn(credential, meta);
}

export const claudeCodeFlow: SignInFlow = {
	provider: providerId("claude-code"),

	async start() {
		const pkce = generatePkce();
		const ep = claudeEndpoints(CLAUDE_CODE_CLIENT.redirectUri);
		return {
			start: {
				kind: "redirect",
				authUrl: claudeAuthorizeUrl(ep, pkce.state, pkce.codeChallenge),
				pasteBack: true,
			},
			pending: {
				state: pkce.state,
				codeVerifier: pkce.codeVerifier,
				redirectUri: ep.redirectUri,
			},
		};
	},

	async completeRedirect(deps, pending, { code }) {
		const ep = claudeEndpoints(pendingString(pending, "redirectUri"));
		const tokens = await exchangeClaudeCode(deps.fetch, ep, {
			code,
			state: pendingString(pending, "state"),
			codeVerifier: pendingString(pending, "codeVerifier"),
		});
		const meta = await profileMeta(deps.fetch, tokens.accessToken);
		return signedIn(toCredential(tokens.accessToken, tokens.refreshToken, tokens.expiresIn, meta, deps.now()), meta);
	},

	async importToken(deps, raw) {
		return importClaudeToken(deps.fetch, raw, deps.now());
	},

	async refresh(deps, credential) {
		const refreshToken = credential.refreshToken;
		if (refreshToken === null || refreshToken === "") {
			throw new OAuthTokenError(400, null, "Claude OAuth credential has no refresh token");
		}
		const tokens = await refreshClaudeCode(deps.fetch, CLAUDE_ENDPOINTS, { refreshToken });
		return {
			kind: "oauth",
			accessToken: tokens.accessToken,
			refreshToken: tokens.refreshToken ?? refreshToken,
			expiresAt: deps.now() + tokens.expiresIn * 1000,
			meta: { ...credential.meta },
		};
	},
};
