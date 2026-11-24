import { createHash, randomBytes } from "node:crypto";
import { DirectError } from "../domain/errors.ts";
import type { OAuthProviderId } from "./service.ts";

export const CONNECTION_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const LOGIN_TTL_MS = 15 * 60_000;

export type PendingLogin = {
	providerId: OAuthProviderId;
	connectionId: string;
	codeVerifier: string;
	expiresAt: number;
};

export function newPendingLogin(
	providerId: OAuthProviderId,
	connectionId: string,
	now: number,
): { state: string; login: PendingLogin } {
	const state = randomBytes(32).toString("base64url");
	const codeVerifier = randomBytes(96).toString("base64url");
	return {
		state,
		login: {
			providerId,
			connectionId,
			codeVerifier,
			expiresAt: now + LOGIN_TTL_MS,
		},
	};
}

// PKCE challenge for the authorize URL, derived from a stored verifier.
export function pkceChallenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

// Accepts a full callback URL, a bare code, or the `code#state` paste form.
// Returns the code plus an optional state fragment (Claude's paste form).
// callbackState is the state carried by the pasted value itself (URL query or
// Claude `code#state` fragment); fromUrl marks a full callback URL.
export function parseCallback(input: string): {
	code: string;
	callbackState: string | null;
	fromUrl: boolean;
} {
	const trimmed = input.trim();
	if (/^https?:\/\//i.test(trimmed)) {
		let u: URL;
		try {
			u = new URL(trimmed);
		} catch {
			throw new DirectError(400, "INVALID_REQUEST", "OAuth callback is not a valid URL");
		}
		const error = u.searchParams.get("error");
		if (error !== null && error !== "") {
			throw new DirectError(400, "INVALID_REQUEST", `OAuth callback error: ${error}`);
		}
		const code = u.searchParams.get("code");
		if (code === null || code === "") {
			throw new DirectError(400, "INVALID_REQUEST", "OAuth callback URL has no code");
		}
		const urlState = u.searchParams.get("state");
		return { code, callbackState: urlState === "" ? null : urlState, fromUrl: true };
	}
	const hash = trimmed.indexOf("#");
	if (hash >= 0) {
		const frag = trimmed.slice(hash + 1);
		return {
			code: trimmed.slice(0, hash),
			callbackState: frag === "" ? null : frag,
			fromUrl: false,
		};
	}
	if (trimmed === "") {
		throw new DirectError(400, "INVALID_REQUEST", "OAuth callback is empty");
	}
	return { code: trimmed, callbackState: null, fromUrl: false };
}
