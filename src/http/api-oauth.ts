// Generic OAuth sign-in admin API, dispatched over the SignInFlow registry
// (src/oauth/flows.ts). POST /:provider/start parks the flow's pending state
// in memory for 10 minutes and returns {state, start}; GET /callback is the
// browser redirect target; POST /:provider/complete accepts a pasted code or
// redirect URL; POST /:provider/poll drives device-code flows; POST
// /:provider/import accepts a vendor CLI auth file. Tokens and secrets never
// leave the sealed account credential.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { createAccount } from "../domain/account.ts";
import type { Account } from "../domain/account.ts";
import { generateState } from "../oauth/pkce.ts";
import { defaultOAuthFetch, type OAuthFetch, OAuthTokenError } from "../oauth/http.ts";
import type { Pending, SignInFlow, SignedIn } from "../oauth/flow.ts";
import { CODEX_ENDPOINTS, CODEX_PROVIDER } from "../oauth/codex.ts";
import { SIGN_IN_FLOWS, signInFlow } from "../oauth/flows.ts";
import { clearUnauthorizedState, getAccount, listAccountsByProvider, upsertAccount } from "../storage/accounts.ts";
import { getProvider, upsertProvider } from "../storage/providers.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { oauthEmail } from "./api-accounts.ts";
import { normalizeHost } from "./server.ts";

export type OAuthRoutesDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	oauthFetch?: OAuthFetch;
	oauthFetchFor?: (provider: string) => OAuthFetch;
	now?: () => number;
	// Flow registry override for tests; defaults to SIGN_IN_FLOWS.
	flows?: readonly SignInFlow[];
	codexCallback?: Server;
};

function signInError(error: unknown, fallback: string): string {
	if (error instanceof OAuthTokenError) return fallback + " (HTTP " + error.status + ")";
	return fallback;
}

function publicOAuthCode(value: string): string {
	return ["access_denied", "invalid_request", "server_error", "temporarily_unavailable"].includes(value)
		? value : "authorization failed";
}

const PENDING_TTL_MS = 10 * 60_000;
const CALLBACK_PATH = "/api/oauth/callback";
const CODEX_REDIRECT = new URL(CODEX_ENDPOINTS.redirectUri);

type PendingLogin = {
	flow: SignInFlow;
	pending: Pending;
	expiresAt: number;
	autoComplete: boolean;
};

type FinishedAccount = { provider: string; accountId: string; label: string; email: string | null };
type CallbackStatus = {
	expiresAt: number;
	result: "pending" | "failed" | FinishedAccount;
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

// Flows with a fixed vendor redirect ignore this and return pasteBack: true;
// loopback-redirect flows (Antigravity) get the server's own callback URL.
function serverCallbackUri(request: FastifyRequest): string {
	const host = request.headers.host ?? "localhost";
	let port = "";
	try {
		port = new URL(`http://${host}`).port;
	} catch {
		port = "";
	}
	return `http://localhost${port === "" ? "" : `:${port}`}${CALLBACK_PATH}`;
}

function pendingState(pending: Pending): string | null {
	const value = pending.state;
	return typeof value === "string" && value !== "" ? value : null;
}

function existingOAuthAccount(db: DatabaseSync, secrets: SecretBox, provider: string, email: string | null): Account | null {
	if (email === null) return null;
	for (const account of listAccountsByProvider(db, provider)) {
		if (oauthEmail(secrets, account) === email) return account;
	}
	return null;
}

// Persists a SignedIn result as an account: re-login with the same OAuth
// email updates the existing account's credential in place.
function finishSignIn(
	deps: { db: DatabaseSync; secrets: SecretBox; now: number },
	provider: string,
	signedIn: SignedIn,
	replaceTokenSet = false,
): FinishedAccount {
	const email = signedIn.email?.toLowerCase() ?? null;
	const existing = existingOAuthAccount(deps.db, deps.secrets, provider, email);
	// accounts.provider_id is a foreign key; first sign-in creates the row.
	if (getProvider(deps.db, provider) === null) {
		upsertProvider(deps.db, { id: provider });
	}

	let account: Account;
	if (existing !== null) {
		let priorMeta: Record<string, string> = {};
		let priorRefresh: string | null = null;
		let priorExpiresAt: number | null = null;
		try {
			const data: unknown = JSON.parse(deps.secrets.open(existing.secret));
			if (isRecord(data) && isRecord(data.meta)) {
				for (const [key, value] of Object.entries(data.meta)) {
					if (typeof value === "string") priorMeta[key] = value;
				}
			}
			if (isRecord(data) && typeof data.refreshToken === "string") priorRefresh = data.refreshToken;
			if (isRecord(data) && typeof data.expiresAt === "number") priorExpiresAt = data.expiresAt;
		} catch {
			priorMeta = {};
		}
		const credential = JSON.stringify({
			kind: "oauth",
			accessToken: signedIn.credential.accessToken,
			refreshToken: replaceTokenSet ? signedIn.credential.refreshToken : signedIn.credential.refreshToken ?? priorRefresh,
			expiresAt: replaceTokenSet ? signedIn.credential.expiresAt : signedIn.credential.expiresAt ?? priorExpiresAt,
			meta: { ...priorMeta, ...signedIn.credential.meta },
		});
		account = upsertAccount(
			deps.db,
			createAccount({ ...existing, secret: deps.secrets.seal(credential) }),
			deps.now,
		);
		if (provider === CODEX_PROVIDER) clearUnauthorizedState(deps.db, existing.id);
	} else {
		const label = signedIn.label !== "" ? signedIn.label : `${provider} account`;
		const credential = JSON.stringify(signedIn.credential);
		account = upsertAccount(
			deps.db,
			createAccount({
				id: uniqueOAuthAccountId(deps.db, provider, label),
				provider,
				label,
				priority: 1,
				secret: deps.secrets.seal(credential),
			}),
			deps.now,
		);
	}
	return { provider, accountId: account.id, label: account.label, email: signedIn.email };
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
		if (error !== null && error !== "") throw new Error(`OAuth error: ${publicOAuthCode(error)}`);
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

function bodyState(body: Record<string, unknown>): string | null {
	const value = body.state;
	return typeof value === "string" && value !== "" ? value : null;
}

function bodyText(body: Record<string, unknown>, key: string): string | null {
	const value = body[key];
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

export function oauthRoutes(deps: OAuthRoutesDeps) {
	const now = deps.now ?? (() => Date.now());
	const fetchFor = (provider: string): OAuthFetch => deps.oauthFetch ?? deps.oauthFetchFor?.(provider) ?? defaultOAuthFetch;
	const flows = deps.flows ?? SIGN_IN_FLOWS;
	const pending = new Map<string, PendingLogin>();
	const codexStatus = new Map<string, CallbackStatus>();
	const stopCallbacks = new AbortController();

	function prune(): void {
		const at = now();
		for (const [state, login] of pending) {
			if (login.expiresAt <= at) pending.delete(state);
		}
		for (const [state, status] of codexStatus) {
			if (status.expiresAt <= at) codexStatus.delete(state);
		}
	}

	function peekPending(state: string): PendingLogin | null {
		prune();
		return pending.get(state) ?? null;
	}

	function flowDeps(provider: string) {
		return { fetch: fetchFor(provider), now };
	}

	function persist(signedIn: SignedIn, provider: string, replaceTokenSet = false) {
		return finishSignIn({ db: deps.db, secrets: deps.secrets, now: now() }, provider, signedIn, replaceTokenSet);
	}

	function claimRedirect(state: string, login: PendingLogin): CallbackStatus | undefined {
		pending.delete(state);
		if (!login.autoComplete) return;
		const status: CallbackStatus = { expiresAt: now() + PENDING_TTL_MS, result: "pending" };
		codexStatus.set(state, status);
		return status;
	}

	async function receiveCodexCallback(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const respond = (status: number, message: string) => {
			const ok = status === 200;
			response.writeHead(status, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
			});
			response.end(htmlPage(ok ? "Signed in" : "Sign-in failed", message, ok));
		};
		const host = normalizeHost(request.headers.host ?? "");
		if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
			return respond(421, "This callback is only available on localhost.");
		}
		const url = URL.parse(request.url ?? "", CODEX_REDIRECT);
		if (request.method !== "GET" || url?.origin !== CODEX_REDIRECT.origin || url.pathname !== CODEX_REDIRECT.pathname) {
			return respond(404, "Unknown callback route.");
		}
		const state = url.searchParams.get("state");
		const code = url.searchParams.get("code");
		const denied = Boolean(url.searchParams.get("error"));
		const login = state ? peekPending(state) : null;
		if (!state || login?.autoComplete !== true || login.flow.completeRedirect === undefined) {
			return respond(400, "This sign-in is unknown or expired. Start again from the dashboard.");
		}
		if (!denied && !code) return respond(400, "The callback is missing a code.");

		const status = claimRedirect(state, login)!;
		if (denied || !code) {
			status.result = "failed";
			return respond(400, "OpenAI did not approve this sign-in. Start again from the dashboard.");
		}
		try {
			const signal = AbortSignal.any([stopCallbacks.signal, AbortSignal.timeout(15_000)]);
			const codexFetch = fetchFor(CODEX_PROVIDER);
			const signedIn = await login.flow.completeRedirect({
				fetch: (target, init) => codexFetch(target, { ...init, signal }), now,
			}, login.pending, { code, state });
			signal.throwIfAborted();
			status.result = persist(signedIn, CODEX_PROVIDER);
		} catch {
			status.result = "failed";
			return respond(502, "Couldn't finish Codex sign-in. Start again from the dashboard.");
		}
		respond(200, "Your Codex account was added to Switchyard.");
	}

	return async function routes(app: FastifyInstance): Promise<void> {
		const codexCallback = deps.codexCallback;
		if (codexCallback !== undefined) {
			codexCallback.on("request", (request, response) => void receiveCodexCallback(request, response));
			app.addHook("onClose", async () => {
				stopCallbacks.abort();
				await codexCallback[Symbol.asyncDispose]();
			});
		}

		app.post<{ Params: { provider: string } }>("/api/oauth/:provider/start", async (request, reply) => {
			const flow = signInFlow(request.params.provider, flows);
			if (flow === null) {
				return sendError(reply, 404, `unknown OAuth provider: ${request.params.provider}`);
			}
			prune();
			try {
				const { start, pending: flowPending } = await flow.start(flowDeps(flow.provider), {
					redirectUri: serverCallbackUri(request),
				});
				const state = pendingState(flowPending) ?? generateState();
				const autoComplete = start.kind === "redirect" && flow.provider === CODEX_PROVIDER && codexCallback?.listening === true;
				pending.set(state, { flow, pending: flowPending, expiresAt: now() + PENDING_TTL_MS, autoComplete });
				return { state, start: autoComplete ? { ...start, autoComplete: true } : start };
			} catch (error) {
				const message = signInError(error, "sign-in start failed");
				return sendError(reply, 502, message);
			}
		});

		app.get("/api/oauth/callback", async (request, reply) => {
			const query = isRecord(request.query) ? request.query : {};
			const rawState = query.state;
			const state = typeof rawState === "string" ? rawState : "";
			const rawError = query.error;
			if (typeof rawError === "string" && rawError !== "") {
				return reply.code(400).type("text/html").send(htmlPage("Sign-in failed", `The provider returned an error: ${publicOAuthCode(rawError)}`, false));
			}
			const rawCode = query.code;
			const code = typeof rawCode === "string" ? rawCode : "";
			if (state === "" || code === "") {
				return reply.code(400).type("text/html").send(htmlPage("Sign-in failed", "The callback is missing code or state.", false));
			}
			const login = peekPending(state);
			if (login === null) {
				return reply.code(400).type("text/html").send(htmlPage("Sign-in failed", "This sign-in link is unknown or expired. Start again from the dashboard.", false));
			}
			if (login.autoComplete) {
				return reply.code(400).type("text/html").send(htmlPage("Sign-in failed", "Use the callback from OpenAI or paste it into the dashboard.", false));
			}
			if (login.flow.completeRedirect === undefined) {
				return reply.code(400).type("text/html").send(htmlPage("Sign-in failed", "This provider does not support redirect sign-in.", false));
			}
			pending.delete(state);
			try {
				const signedIn = await login.flow.completeRedirect(flowDeps(login.flow.provider), login.pending, { code, state });
				const result = persist(signedIn, login.flow.provider);
				return reply.type("text/html").send(
					htmlPage("Signed in", `${result.label} was added to ${result.provider}.`, true),
				);
			} catch (error) {
				const message = signInError(error, "token exchange failed");
				return reply.code(502).type("text/html").send(htmlPage("Sign-in failed", message, false));
			}
		});

		app.post<{ Params: { provider: string } }>("/api/oauth/:provider/complete", async (request, reply) => {
			const flow = signInFlow(request.params.provider, flows);
			if (flow === null) {
				return sendError(reply, 404, `unknown OAuth provider: ${request.params.provider}`);
			}
			if (flow.completeRedirect === undefined) {
				return sendError(reply, 400, `${request.params.provider} does not support paste-back completion`);
			}
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const rawInput = bodyText(body, "code") ?? bodyText(body, "url");
			if (rawInput === null) {
				return sendError(reply, 400, "code is required (a bare code, code#state, or the full redirect URL)");
			}
			let parsed: { code: string; callbackState: string | null };
			try {
				parsed = parsePasted(rawInput);
			} catch (error) {
				return sendError(reply, 400, error instanceof Error ? error.message : "invalid callback value");
			}
			if (parsed.code.trim() === "") return sendError(reply, 400, "code is empty");
			const explicit = bodyState(body);
			if (explicit !== null && parsed.callbackState !== null && explicit !== parsed.callbackState) {
				return sendError(reply, 400, "state does not match the pasted callback");
			}
			const state = explicit ?? parsed.callbackState;
			if (state === null) return sendError(reply, 400, "state is required");
			const login = peekPending(state);
			if (login === null) {
				const status = flow.provider === CODEX_PROVIDER ? codexStatus.get(state) : undefined;
				if (status?.result === "pending") return sendError(reply, 409, "Codex sign-in is already finishing.");
				if (status !== undefined && status.result !== "failed") return reply.send(status.result);
				return sendError(reply, 400, "OAuth state is unknown or expired");
			}
			if (login.flow.provider !== flow.provider) {
				return sendError(reply, 400, "OAuth state belongs to a different provider");
			}
			const status = claimRedirect(state, login);
			try {
				const signedIn = await flow.completeRedirect(flowDeps(flow.provider), login.pending, {
					code: parsed.code,
					state: parsed.callbackState ?? explicit,
				});
				const result = persist(signedIn, flow.provider);
				if (status !== undefined) status.result = result;
				return reply.send(result);
			} catch (error) {
				if (status !== undefined) status.result = "failed";
				const message = signInError(error, "token exchange failed");
				return sendError(reply, 502, message);
			}
		});

		app.post<{ Params: { provider: string } }>("/api/oauth/:provider/poll", async (request, reply) => {
			const flow = signInFlow(request.params.provider, flows);
			if (flow === null) {
				return sendError(reply, 404, `unknown OAuth provider: ${request.params.provider}`);
			}
			const automaticCodex = flow.provider === CODEX_PROVIDER && codexCallback !== undefined;
			if (flow.pollDevice === undefined && !automaticCodex) {
				return sendError(reply, 400, `${request.params.provider} does not support device-code sign-in`);
			}
			const body = isRecord(request.body) ? request.body : null;
			const state = body === null ? null : bodyState(body);
			if (state === null) return sendError(reply, 400, "state is required");
			const login = peekPending(state);
			if (automaticCodex) {
				const status = codexStatus.get(state);
				if (status?.result === "pending" || login?.autoComplete === true) return { status: "pending" };
				if (status?.result === "failed") return sendError(reply, 502, "Couldn't finish Codex sign-in. Start again from the dashboard.");
				if (status !== undefined) return { status: "done", ...status.result };
			}
			if (login === null) return sendError(reply, 400, "OAuth state is unknown or expired");
			if (login.flow.provider !== flow.provider) {
				return sendError(reply, 400, "OAuth state belongs to a different provider");
			}
			if (flow.pollDevice === undefined) return sendError(reply, 400, "This sign-in does not support polling");
			try {
				const result = await flow.pollDevice(flowDeps(flow.provider), login.pending);
				if (result === "pending") return { status: "pending" };
				pending.delete(state);
				const persisted = persist(result, flow.provider);
				return { status: "done", accountId: persisted.accountId, label: persisted.label, email: persisted.email };
			} catch (error) {
				const message = signInError(error, "device sign-in failed");
				return sendError(reply, 502, message);
			}
		});

		app.post<{ Params: { provider: string } }>("/api/oauth/:provider/import", async (request, reply) => {
			const flow = signInFlow(request.params.provider, flows);
			if (flow === null) {
				return sendError(reply, 404, `unknown OAuth provider: ${request.params.provider}`);
			}
			if (flow.importToken === undefined) {
				return sendError(reply, 400, `${request.params.provider} does not support token import`);
			}
			const body = isRecord(request.body) ? request.body : null;
			const text = body === null ? null : bodyText(body, "text");
			if (text === null) return sendError(reply, 400, "text is required (the vendor CLI auth file contents)");
			try {
				const signedIn = await flow.importToken(flowDeps(flow.provider), text);
				const result = persist(signedIn, flow.provider, flow.provider === "codex");
				return reply.send({ accountId: result.accountId, label: result.label, email: result.email });
			} catch (error) {
				const message = signInError(error, "token import failed");
				return sendError(reply, 502, message);
			}
		});
	};
}
