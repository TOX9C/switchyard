// Ported from cliproxy/internal/auth/antigravity/auth.go @ 47f18e4
// SignInFlow for Antigravity (Google OAuth). The installed-app client accepts
// loopback redirects on any port, so the browser returns straight to the
// server's /api/oauth/callback (pasteBack: false).
import { providerId } from "../domain/ids.ts";
import type { OAuthCredential, SignedIn, SignInFlow } from "./flow.ts";
import {
	ANTIGRAVITY_ENDPOINTS,
	antigravityAuthorizeUrl,
	exchangeAntigravityCode,
	fetchAntigravityUserInfo,
	refreshAntigravityToken,
	type AntigravityEndpoints,
} from "./antigravity.ts";
import { generatePkce } from "./pkce.ts";
import { OAuthTokenError, type OAuthFetch } from "./http.ts";

function pendingString(pending: Readonly<Record<string, string | number>>, key: string): string {
	const value = pending[key];
	if (typeof value !== "string" || value === "") {
		throw new Error(`sign-in state is missing ${key}`);
	}
	return value;
}

function endpointsFrom(pending: Readonly<Record<string, string | number>>): AntigravityEndpoints {
	return { ...ANTIGRAVITY_ENDPOINTS, redirectUri: pendingString(pending, "redirectUri") };
}

async function profileMeta(fetchImpl: OAuthFetch, accessToken: string) {
	try {
		return await fetchAntigravityUserInfo(fetchImpl, accessToken);
	} catch {
		return {};
	}
}

function signedIn(
	credential: OAuthCredential,
	meta: Record<string, string>,
): SignedIn {
	const email = typeof meta.email === "string" && meta.email !== "" ? meta.email : null;
	const identity = email ?? meta.sub ?? "";
	return {
		credential,
		identity,
		label: email ?? "antigravity account",
		email,
	};
}

export const antigravityFlow: SignInFlow = {
	provider: providerId("antigravity"),

	async start(_deps, { redirectUri }) {
		const pkce = generatePkce();
		const ep = { ...ANTIGRAVITY_ENDPOINTS, redirectUri };
		return {
			start: {
				kind: "redirect",
				authUrl: antigravityAuthorizeUrl(ep, pkce.state, pkce.codeChallenge),
				pasteBack: false,
			},
			pending: {
				state: pkce.state,
				codeVerifier: pkce.codeVerifier,
				redirectUri,
			},
		};
	},

	async completeRedirect(deps, pending, { code }) {
		const tokens = await exchangeAntigravityCode(deps.fetch, endpointsFrom(pending), {
			code,
			codeVerifier: pendingString(pending, "codeVerifier"),
		});
		const meta = await profileMeta(deps.fetch, tokens.accessToken);
		return signedIn(
			{
				kind: "oauth",
				accessToken: tokens.accessToken,
				refreshToken: tokens.refreshToken,
				expiresAt: deps.now() + tokens.expiresIn * 1000,
				meta,
			},
			meta,
		);
	},

	async refresh(deps, credential) {
		const refreshToken = credential.refreshToken;
		if (refreshToken === null || refreshToken === "") {
			throw new OAuthTokenError(400, null, "Antigravity OAuth credential has no refresh token");
		}
		const tokens = await refreshAntigravityToken(deps.fetch, ANTIGRAVITY_ENDPOINTS, { refreshToken });
		return {
			kind: "oauth",
			accessToken: tokens.accessToken,
			refreshToken: tokens.refreshToken ?? refreshToken,
			expiresAt: deps.now() + tokens.expiresIn * 1000,
			meta: { ...credential.meta },
		};
	},
};
