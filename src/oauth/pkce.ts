import { createHash, randomBytes } from "node:crypto";

function base64url(bytes: Buffer): string {
	return bytes.toString("base64url");
}

// cliproxy/internal/auth/claude/pkce.go: state is 32 random bytes.
export function generateState(): string {
	return base64url(randomBytes(32));
}

// cliproxy/internal/auth/claude/pkce.go: the verifier is 96 random bytes,
// which base64url-encodes to exactly 128 characters.
export function generateCodeVerifier(): string {
	return base64url(randomBytes(96));
}

// S256 challenge: SHA-256 of the verifier, base64url without padding.
export function codeChallengeS256(verifier: string): string {
	return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function generatePkce(): { state: string; codeVerifier: string; codeChallenge: string } {
	const codeVerifier = generateCodeVerifier();
	return { state: generateState(), codeVerifier, codeChallenge: codeChallengeS256(codeVerifier) };
}
