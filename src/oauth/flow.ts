// Contract every subscription sign-in implements. One SignInFlow per OAuth
// provider; src/oauth/flows.ts lists them, and the generic /api/oauth routes
// and the credential refresher dispatch through that list instead of
// branching on provider ids.
import type { ProviderId } from "../domain/ids.ts";
import type { Credential } from "../providers/types.ts";
import type { OAuthFetch } from "./http.ts";

export type OAuthCredential = Extract<Credential, { kind: "oauth" }>;

// What the dashboard shows after "Sign in" is pressed.
export type SignInStart =
	// Open authUrl. With pasteBack the provider redirects somewhere the server
	// cannot receive (a fixed localhost or vendor page), so the owner pastes
	// the final URL or code back into the dashboard.
	| { kind: "redirect"; authUrl: string; pasteBack: boolean }
	// RFC 8628: show userCode, open verificationUri, the dashboard polls.
	| { kind: "device"; verificationUri: string; userCode: string; intervalMs: number; expiresAt: number };

export type SignedIn = {
	credential: OAuthCredential;
	// Stable per-identity suffix for the account id (email or user id).
	identity: string;
	label: string;
	email: string | null;
};

export type FlowDeps = {
	fetch: OAuthFetch;
	now: () => number;
};

// Opaque per-flow state parked server-side between start and finish.
export type Pending = Readonly<Record<string, string | number>>;

export interface SignInFlow {
	readonly provider: ProviderId;
	// redirectUri is the server's own /api/oauth/callback URL; flows with a
	// fixed vendor redirect ignore it and return pasteBack: true.
	start(deps: FlowDeps, input: { redirectUri: string }): Promise<{ start: SignInStart; pending: Pending }>;
	// Redirect flows: exchange the code (or the code pulled from a pasted URL).
	completeRedirect?(deps: FlowDeps, pending: Pending, input: { code: string; state: string | null }): Promise<SignedIn>;
	// Device flows: one poll; "pending" until the owner approves, throws on
	// denial or expiry.
	pollDevice?(deps: FlowDeps, pending: Pending): Promise<SignedIn | "pending">;
	// Token import: the raw text of the vendor CLI's auth file
	// (e.g. ~/.codex/auth.json) or a pasted token.
	importToken?(deps: FlowDeps, raw: string): Promise<SignedIn>;
	// Returns a fresh credential; throws OAuthTokenError on invalid_grant.
	refresh(deps: FlowDeps, credential: OAuthCredential): Promise<OAuthCredential>;
}
