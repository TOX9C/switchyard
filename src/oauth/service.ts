import { fetch, type Dispatcher, type Response } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { Connection, Credential } from "../domain/types.ts";
import { DEFAULT_KEY_POLICY } from "../domain/types.ts";
import { directDispatcher } from "../net/proxy.ts";
import { BUILTIN_PROVIDERS } from "../providers/registry.ts";
import {
	connectionKey,
	credentialKey,
	type Repo,
} from "../storage/repo.ts";
import {
	claudeAuthorizeUrl,
	exchangeClaudeCode,
	refreshClaudeCode,
	type ClaudeEndpoints,
	type TokenResponse,
} from "./claude.ts";
import {
	antigravityAuthorizeUrl,
	discoverAntigravityProject,
	exchangeAntigravityCode,
	refreshAntigravityToken,
	type AntigravityEndpoints,
} from "./antigravity.ts";
import { CLAUDE_CODE_CLIENT, ANTIGRAVITY_CLIENT } from "./public-clients.ts";
import {
	CONNECTION_SLUG,
	newPendingLogin,
	parseCallback,
	pkceChallenge,
	type PendingLogin,
} from "./login.ts";
import {
	readSealedOAuth,
	writeSealedOAuth,
	type SealedOAuth,
} from "./sealed.ts";

export type OAuthProviderId = "claude-code" | "antigravity";

export type OAuthEndpoints = {
	claudeCode?: Partial<ClaudeEndpoints>;
	antigravity?: Partial<AntigravityEndpoints>;
};

export type OAuthDeps = {
	repo: Repo;
	now: () => number;
	dispatcher: (c: Connection) => Dispatcher | undefined;
	endpoints?: OAuthEndpoints;
};

export interface OAuthService {
	// Returns a usable access token, refreshing when expiry is within 5 minutes.
	// Refreshes are single-flight per credential.
	accessToken(connection: Connection, credential: Credential): Promise<string>;
	// Antigravity project id from the sealed credential; null for claude-code.
	projectId(connection: Connection, credential: Credential): string | null;
	// Like projectId, but an Antigravity credential with no project runs
	// project discovery once and seals the result. Null for claude-code.
	ensureProjectId(connection: Connection, credential: Credential): Promise<string | null>;
	beginLogin(
		providerId: OAuthProviderId,
		connectionId: string,
	): { authorizeUrl: string; state: string };
	// Accepts a full callback URL, a bare code, or Claude's `code#state` paste.
	completeLogin(
		state: string,
		codeOrCallbackUrl: string,
	): Promise<{ providerId: string; connectionId: string }>;
}

export type OAuthHttpInit = {
	method: "POST";
	headers: Record<string, string>;
	body: string;
	dispatcher?: Dispatcher;
};
export type OAuthHttp = (url: string, init: OAuthHttpInit) => Promise<Response>;

const REFRESH_WINDOW_MS = 300_000;

function resolvedEndpoints(o?: OAuthEndpoints): {
	claudeCode: ClaudeEndpoints;
	antigravity: AntigravityEndpoints;
} {
	return {
		claudeCode: {
			authorizeUrl: o?.claudeCode?.authorizeUrl ?? CLAUDE_CODE_CLIENT.authorizeUrl,
			tokenUrl: o?.claudeCode?.tokenUrl ?? CLAUDE_CODE_CLIENT.tokenUrl,
			redirectUri: o?.claudeCode?.redirectUri ?? CLAUDE_CODE_CLIENT.redirectUri,
		},
		antigravity: {
			authorizeUrl: o?.antigravity?.authorizeUrl ?? ANTIGRAVITY_CLIENT.authorizeUrl,
			tokenUrl: o?.antigravity?.tokenUrl ?? ANTIGRAVITY_CLIENT.tokenUrl,
			apiUrl: o?.antigravity?.apiUrl ?? ANTIGRAVITY_CLIENT.apiUrl,
			redirectUri: o?.antigravity?.redirectUri ?? ANTIGRAVITY_CLIENT.redirectUri,
		},
	};
}

export function createOAuthService(deps: OAuthDeps): OAuthService {
	const endpoints = resolvedEndpoints(deps.endpoints);
	const pending = new Map<string, PendingLogin>();
	const inflight = new Map<string, Promise<string>>();
	const projectInflight = new Map<string, Promise<string>>();

	const httpFor =
		(connection: Connection): OAuthHttp =>
		(url, init) =>
			fetch(url, {
				method: init.method,
				headers: init.headers,
				body: init.body,
				dispatcher: deps.dispatcher(connection) ?? directDispatcher(),
			});

	const readSealed = (credential: Credential): SealedOAuth =>
		readSealedOAuth(deps.repo, credential);

	const writeSealed = (credential: Credential, sealed: SealedOAuth): void =>
		writeSealedOAuth(deps.repo, credential, sealed);

	const label = (connection: Connection): string =>
		`${connection.providerId}@${connection.id}`;

	const exchange = async (
		providerId: OAuthProviderId,
		connection: Connection,
		args: { code: string; state: string; codeVerifier: string },
	): Promise<{ tokens: TokenResponse; projectId: string | null }> => {
		const http = httpFor(connection);
		const who = label(connection);
		if (providerId === "claude-code") {
			const tokens = await exchangeClaudeCode(http, endpoints.claudeCode, {
				code: args.code,
				state: args.state,
				codeVerifier: args.codeVerifier,
				label: who,
			});
			return { tokens, projectId: null };
		}
		const tokens = await exchangeAntigravityCode(http, endpoints.antigravity, {
			code: args.code,
			codeVerifier: args.codeVerifier,
			label: who,
		});
		const projectId = await discoverAntigravityProject(http, endpoints.antigravity, {
			accessToken: tokens.accessToken,
			label: who,
		});
		return { tokens, projectId };
	};

	const refresh = async (
		connection: Connection,
		credential: Credential,
		sealed: SealedOAuth,
	): Promise<string> => {
		const http = httpFor(connection);
		const who = label(connection);
		const providerId = connection.providerId as OAuthProviderId;
		const tokens =
			providerId === "claude-code"
				? await refreshClaudeCode(http, endpoints.claudeCode, {
						refreshToken: sealed.refreshToken,
						label: who,
					})
				: await refreshAntigravityToken(http, endpoints.antigravity, {
						refreshToken: sealed.refreshToken,
						label: who,
					});
		const next: SealedOAuth = {
			accessToken: tokens.accessToken,
			refreshToken: tokens.refreshToken ?? sealed.refreshToken,
			expiresAt: deps.now() + tokens.expiresIn * 1000,
			projectId: sealed.projectId,
		};
		writeSealed(credential, next);
		return next.accessToken;
	};

	return {
		async accessToken(connection, credential) {
			const sealed = readSealed(credential);
			if (sealed.expiresAt - deps.now() >= REFRESH_WINDOW_MS) {
				return sealed.accessToken;
			}
			const key = credentialKey(credential.connectionId, credential.id);
			let flight = inflight.get(key);
			if (flight === undefined) {
				flight = refresh(connection, credential, sealed).finally(() => {
					inflight.delete(key);
				});
				inflight.set(key, flight);
			}
			return flight;
		},

		projectId(_connection, credential) {
			return readSealed(credential).projectId;
		},

		async ensureProjectId(connection, credential) {
			if (connection.providerId !== "antigravity") return null;
			const current = readSealed(credential).projectId;
			if (current !== null && current !== "") return current;
			const key = credentialKey(credential.connectionId, credential.id);
			let flight = projectInflight.get(key);
			if (flight === undefined) {
				flight = (async () => {
					const accessToken = await this.accessToken(connection, credential);
					const projectId = await discoverAntigravityProject(
						httpFor(connection),
						endpoints.antigravity,
						{ accessToken, label: label(connection) },
					);
					// Re-read so a refresh that happened meanwhile is kept.
					writeSealed(credential, { ...readSealed(credential), projectId });
					return projectId;
				})().finally(() => projectInflight.delete(key));
				projectInflight.set(key, flight);
			}
			return flight;
		},

		beginLogin(providerId, connectionId) {
			if (!CONNECTION_SLUG.test(connectionId)) {
				throw new DirectError(
					400,
					"INVALID_REQUEST",
					`Invalid connection id "${connectionId}"`,
				);
			}
			if (providerId !== "claude-code" && providerId !== "antigravity") {
				throw new DirectError(400, "INVALID_REQUEST", `Unknown OAuth provider "${providerId}"`);
			}
			const { state, login } = newPendingLogin(providerId, connectionId, deps.now());
			pending.set(state, login);
			const authorizeUrl =
				providerId === "claude-code"
					? claudeAuthorizeUrl(
							endpoints.claudeCode,
							state,
							pkceChallenge(login.codeVerifier),
						)
					: antigravityAuthorizeUrl(
						endpoints.antigravity,
						state,
						pkceChallenge(login.codeVerifier),
					);
			return { authorizeUrl, state };
		},

		async completeLogin(state, codeOrCallbackUrl) {
			const { code, callbackState, fromUrl } = parseCallback(codeOrCallbackUrl);
			const lookupState = state !== "" ? state : (callbackState ?? "");
			const login = pending.get(lookupState);
			pending.delete(lookupState);
			if (login === undefined || login.expiresAt <= deps.now()) {
				throw new DirectError(
					400,
					"INVALID_REQUEST",
					"OAuth login state is unknown or expired",
				);
			}
			// A pasted callback must belong to this login: a full callback URL always
			// carries state, and any state it carries must match the pending one.
			if ((fromUrl && callbackState === null) || (callbackState !== null && callbackState !== lookupState)) {
				throw new DirectError(400, "INVALID_REQUEST", "OAuth callback state does not match this login");
			}
			// Ensure provider + connection rows exist; never clobber an existing
			// connection's label, key policy, or proxy.
			if (!deps.repo.listProviders().some((p) => p.id === login.providerId)) {
				const def = BUILTIN_PROVIDERS.find((p) => p.id === login.providerId);
				if (def !== undefined) deps.repo.upsertProvider(def);
			}
			const fullConnection: Connection = {
				id: login.connectionId,
				providerId: login.providerId,
				label: login.connectionId,
				keyPolicy: { ...DEFAULT_KEY_POLICY },
				proxy: "inherit",
			};
			const { tokens, projectId } = await exchange(login.providerId, fullConnection, {
				code,
				state: lookupState,
				codeVerifier: login.codeVerifier,
			});
			if (
				!deps.repo
					.listConnections(login.providerId)
					.some((c) => c.id === login.connectionId)
			) {
				deps.repo.upsertConnection(fullConnection);
			}

			const sealed: SealedOAuth = {
				accessToken: tokens.accessToken,
				refreshToken: tokens.refreshToken ?? "",
				expiresAt: deps.now() + tokens.expiresIn * 1000,
				projectId,
			};
			deps.repo.upsertCredential(
				{
					id: "oauth",
					connectionId: connectionKey(login.providerId, login.connectionId),
					label: login.connectionId,
					credentialRef: "oauth",
					priority: 1,
					enabled: true,
				},
				JSON.stringify(sealed),
			);
			return { providerId: login.providerId, connectionId: login.connectionId };
		},
	};
}
