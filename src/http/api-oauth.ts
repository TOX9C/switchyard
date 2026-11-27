// OAuth sign-in admin API for the OAuth-capable providers (antigravity,
// claude-code). POST /:provider/start returns {authUrl, state} and parks the
// PKCE verifier in memory for 10 minutes; GET /callback is the browser
// redirect target and POST /:provider/complete accepts a pasted code or
// redirect URL for copy-paste flows. Tokens and secrets never leave the
// sealed account credential.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { createAccount } from "../domain/account.ts";
import type { Account } from "../domain/account.ts";
import {
	ANTIGRAVITY_ENDPOINTS,
	antigravityAuthorizeUrl,
	exchangeAntigravityCode,
	fetchAntigravityUserInfo,
	type AntigravityEndpoints,
} from "../oauth/antigravity.ts";
import {
	CLAUDE_ENDPOINTS,
	claudeAuthorizeUrl,
	exchangeClaudeCode,
	fetchClaudeProfile,
	type ClaudeEndpoints,
} from "../oauth/claude.ts";
import { defaultOAuthFetch, type OAuthFetch } from "../oauth/http.ts";
import { codeChallengeS256, generatePkce } from "../oauth/pkce.ts";
import { CLAUDE_CODE_CLIENT } from "../oauth/public-clients.ts";
import { getAccount, listAccountsByProvider, upsertAccount } from "../storage/accounts.ts";
import { getProvider, upsertProvider } from "../storage/providers.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { oauthEmail } from "./api-accounts.ts";

export type OAuthRoutesDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	oauthFetch?: OAuthFetch;
	now?: () => number;
};

const OAUTH_PROVIDERS: ReadonlySet<string> = new Set(["antigravity", "claude-code"]);
const PENDING_TTL_MS = 10 * 60_000;
const CALLBACK_PATH = "/api/oauth/callback";

type PendingLogin = {
	state: string;
	provider: string;
	codeVerifier: string;
	redirectUri: string;
	expiresAt: number;
};

type TokenSet = {
	accessToken: string;
	refreshToken: string | null;
	expiresIn: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendError(reply: FastifyReply, status: number, message: string) {
	return reply.code(status).send({ error: { code: status === 404 ? "NOT_FOUND" : "INVALID_REQUEST", message } });
}

function slugify(value: string): string {
	const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
	return slug === "" ? "account" : slug;
}

function uniqueOAuthAccountId(db: DatabaseSync, provider: string, label: string): string {
	const base = `${provider}--${slugify(label)}--oauth`;
	for (let i = 0; i < 100; i++) {
		const id = i === 0 ? base : `${base}-${i + 1}`;
		if (getAccount(db, id) === null) return id;
	}
	throw new Error("could not allocate an account id");
}

// Antigravity's Google client is an installed-app client: loopback redirect
// URIs on any port are accepted, so the browser can be sent straight back to
// this server's /api/oauth/callback. Claude Code's public client is pinned to
// its registered http://localhost:54545/callback URI, so that flow stays
// copy-paste: the browser lands on a dead port and the user pastes the
// redirect URL into /complete.
function antigravityRedirectUriFor(request: FastifyRequest): string {
	const host = request.headers.host ?? "localhost";
	let port = "";
	try {
		port = new URL(`http://${host}`).port;
	} catch {
		port = "";
	}
	return `http://localhost${port === "" ? "" : `:${port}`}${CALLBACK_PATH}`;
}

function redirectUriFor(provider: string, request: FastifyRequest): string {
	return provider === "claude-code" ? CLAUDE_CODE_CLIENT.redirectUri : antigravityRedirectUriFor(request);
}

function antigravityEndpoints(redirectUri: string): AntigravityEndpoints {
	return { ...ANTIGRAVITY_ENDPOINTS, redirectUri };
}

function claudeEndpoints(redirectUri: string): ClaudeEndpoints {
	return { ...CLAUDE_ENDPOINTS, redirectUri };
}

function authorizeUrl(provider: string, state: string, challenge: string, redirectUri: string): string {
	return provider === "claude-code"
		? claudeAuthorizeUrl(claudeEndpoints(redirectUri), state, challenge)
		: antigravityAuthorizeUrl(antigravityEndpoints(redirectUri), state, challenge);
}

async function exchangeCode(
	provider: string,
	fetchImpl: OAuthFetch,
	pending: PendingLogin,
	code: string,
): Promise<TokenSet> {
	if (provider === "claude-code") {
		return exchangeClaudeCode(fetchImpl, claudeEndpoints(pending.redirectUri), {
			code,
			state: pending.state,
			codeVerifier: pending.codeVerifier,
		});
	}
	return exchangeAntigravityCode(fetchImpl, antigravityEndpoints(pending.redirectUri), {
		code,
		codeVerifier: pending.codeVerifier,
	});
}

async function profileMeta(provider: string, fetchImpl: OAuthFetch, accessToken: string): Promise<Record<string, string>> {
	try {
		if (provider === "claude-code") return await fetchClaudeProfile(fetchImpl, accessToken);
		return await fetchAntigravityUserInfo(fetchImpl, accessToken);
	} catch {
		return {};
	}
}

function existingOAuthAccount(db: DatabaseSync, secrets: SecretBox, provider: string, email: string | null): Account | null {
	if (email === null) return null;
	for (const account of listAccountsByProvider(db, provider)) {
		if (oauthEmail(secrets, account) === email) return account;
	}
	return null;
}

async function finishLogin(
	deps: { db: DatabaseSync; secrets: SecretBox; fetchImpl: OAuthFetch; now: number },
	pending: PendingLogin,
	code: string,
): Promise<{ provider: string; accountId: string; label: string; email: string | null }> {
	const tokens = await exchangeCode(pending.provider, deps.fetchImpl, pending, code);
	const meta = await profileMeta(pending.provider, deps.fetchImpl, tokens.accessToken);
	const email = typeof meta.email === "string" && meta.email !== "" ? meta.email : null;
	const expiresAt = deps.now + tokens.expiresIn * 1000;
	const existing = existingOAuthAccount(deps.db, deps.secrets, pending.provider, email?.toLowerCase() ?? null);
	// accounts.provider_id is a foreign key; first sign-in creates the row.
	if (getProvider(deps.db, pending.provider) === null) {
		upsertProvider(deps.db, { id: pending.provider });
	}

	let account: Account;
	if (existing !== null) {
		let priorMeta: Record<string, string> = {};
		let priorRefresh: string | null = null;
		try {
			const data: unknown = JSON.parse(deps.secrets.open(existing.secret));
			if (isRecord(data) && isRecord(data.meta)) {
				for (const [key, value] of Object.entries(data.meta)) {
					if (typeof value === "string") priorMeta[key] = value;
				}
			}
			if (isRecord(data) && typeof data.refreshToken === "string") priorRefresh = data.refreshToken;
		} catch {
			priorMeta = {};
		}
		const credential = JSON.stringify({
			kind: "oauth",
			accessToken: tokens.accessToken,
			refreshToken: tokens.refreshToken ?? priorRefresh,
			expiresAt,
			meta: { ...priorMeta, ...meta },
		});
		account = upsertAccount(
			deps.db,
			createAccount({ ...existing, secret: deps.secrets.seal(credential) }),
			deps.now,
		);
	} else {
		const label = email ?? `${pending.provider} account`;
		const credential = JSON.stringify({
			kind: "oauth",
			accessToken: tokens.accessToken,
			refreshToken: tokens.refreshToken,
			expiresAt,
			meta,
		});
		account = upsertAccount(
			deps.db,
			createAccount({
				id: uniqueOAuthAccountId(deps.db, pending.provider, label),
				provider: pending.provider,
				label,
				priority: 1,
				secret: deps.secrets.seal(credential),
			}),
			deps.now,
		);
	}
	return { provider: pending.provider, accountId: account.id, label: account.label, email };
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function htmlPage(title: string, message: string, ok: boolean): string {
	const color = ok ? "#1a7f37" : "#cf222e";
	return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="color:${color}">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p style="color:#666">You can close this tab and return to the Switchyard dashboard.</p></body></html>`;
}

// Accepts a bare code, Claude's `code#state` paste, or a full redirect URL.
function parsePasted(input: string): { code: string; callbackState: string | null } {
	const trimmed = input.trim();
	if (/^https?:\/\//i.test(trimmed)) {
		let url: URL;
		try {
			url = new URL(trimmed);
		} catch {
			throw new Error("pasted value is not a valid URL");
		}
		const error = url.searchParams.get("error");
		if (error !== null && error !== "") throw new Error(`OAuth error: ${error}`);
		const code = url.searchParams.get("code");
		if (code === null || code === "") throw new Error("callback URL has no code");
		const state = url.searchParams.get("state");
		return { code, callbackState: state === null || state === "" ? null : state };
	}
	const hash = trimmed.indexOf("#");
	if (hash >= 0) {
		const fragment = trimmed.slice(hash + 1);
		return { code: trimmed.slice(0, hash), callbackState: fragment === "" ? null : fragment };
	}
	return { code: trimmed, callbackState: null };
}

export function oauthRoutes(deps: OAuthRoutesDeps) {
	const now = deps.now ?? (() => Date.now());
	const fetchImpl = deps.oauthFetch ?? defaultOAuthFetch;
	const pending = new Map<string, PendingLogin>();

	function prune(): void {
		const at = now();
		for (const [state, login] of pending) {
			if (login.expiresAt <= at) pending.delete(state);
		}
	}

	function takePending(state: string): PendingLogin | null {
		prune();
		const login = pending.get(state) ?? null;
		if (login !== null) pending.delete(state);
		return login;
	}

	async function complete(
		reply: FastifyReply,
		provider: string,
		state: string,
		code: string,
	): Promise<FastifyReply> {
		const login = takePending(state);
		if (login === null) return sendError(reply, 400, "OAuth state is unknown or expired");
		if (login.provider !== provider) return sendError(reply, 400, "OAuth state belongs to a different provider");
		try {
			const result = await finishLogin({ db: deps.db, secrets: deps.secrets, fetchImpl, now: now() }, login, code);
			return reply.send({ provider: result.provider, accountId: result.accountId, label: result.label, email: result.email });
		} catch (error) {
			const message = error instanceof Error ? error.message : "token exchange failed";
			return sendError(reply, 502, message);
		}
	}

	return async function routes(app: FastifyInstance): Promise<void> {
		app.post<{ Params: { provider: string } }>("/api/oauth/:provider/start", async (request, reply) => {
			const { provider } = request.params;
			if (!OAUTH_PROVIDERS.has(provider)) {
				return sendError(reply, 404, `unknown OAuth provider: ${provider}`);
			}
			prune();
			const pkce = generatePkce();
			const redirectUri = redirectUriFor(provider, request);
			pending.set(pkce.state, {
				state: pkce.state,
				provider,
				codeVerifier: pkce.codeVerifier,
				redirectUri,
				expiresAt: now() + PENDING_TTL_MS,
			});
			return {
				authUrl: authorizeUrl(provider, pkce.state, codeChallengeS256(pkce.codeVerifier), redirectUri),
				state: pkce.state,
				redirectUri,
			};
		});

		app.get("/api/oauth/callback", async (request, reply) => {
			const query = isRecord(request.query) ? request.query : {};
			const rawState = query.state;
			const state = typeof rawState === "string" ? rawState : "";
			const rawError = query.error;
			if (typeof rawError === "string" && rawError !== "") {
				return reply.code(400).type("text/html").send(htmlPage("Sign-in failed", `The provider returned an error: ${rawError}`, false));
			}
			const rawCode = query.code;
			const code = typeof rawCode === "string" ? rawCode : "";
			if (state === "" || code === "") {
				return reply.code(400).type("text/html").send(htmlPage("Sign-in failed", "The callback is missing code or state.", false));
			}
			const login = takePending(state);
			if (login === null) {
				return reply.code(400).type("text/html").send(htmlPage("Sign-in failed", "This sign-in link is unknown or expired. Start again from the dashboard.", false));
			}
			try {
				const result = await finishLogin({ db: deps.db, secrets: deps.secrets, fetchImpl, now: now() }, login, code);
				return reply.type("text/html").send(
					htmlPage("Signed in", `${result.label} was added to ${result.provider}.`, true),
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : "token exchange failed";
				return reply.code(502).type("text/html").send(htmlPage("Sign-in failed", message, false));
			}
		});

		app.post<{ Params: { provider: string } }>("/api/oauth/:provider/complete", async (request, reply) => {
			const { provider } = request.params;
			if (!OAUTH_PROVIDERS.has(provider)) {
				return sendError(reply, 404, `unknown OAuth provider: ${provider}`);
			}
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const rawCode = body.code;
			if (typeof rawCode !== "string" || rawCode.trim() === "") {
				return sendError(reply, 400, "code is required (a bare code, code#state, or the full redirect URL)");
			}
			let parsed: { code: string; callbackState: string | null };
			try {
				parsed = parsePasted(rawCode);
			} catch (error) {
				return sendError(reply, 400, error instanceof Error ? error.message : "invalid callback value");
			}
			if (parsed.code.trim() === "") return sendError(reply, 400, "code is empty");
			const bodyState = typeof body.state === "string" && body.state !== "" ? body.state : null;
			if (bodyState !== null && parsed.callbackState !== null && bodyState !== parsed.callbackState) {
				return sendError(reply, 400, "state does not match the pasted callback");
			}
			const state = bodyState ?? parsed.callbackState;
			if (state === null) return sendError(reply, 400, "state is required");
			return complete(reply, provider, state, parsed.code);
		});
	};
}
