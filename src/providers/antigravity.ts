import { randomUUID } from "node:crypto";
import { fetch } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { OAuthService } from "../oauth/service.ts";
import type { ProviderAdapter, PreparedRequest } from "./adapter.ts";
import { codecs } from "../protocols/index.ts";
import { antigravityCodec, stableSessionId } from "../protocols/antigravity.ts";
import { replayIntoChat } from "../reasoning/replay.ts";
import { ANTIGRAVITY_USER_AGENT } from "../oauth/public-clients.ts";
import { rec } from "../protocols/util.ts";

// OAuth adapter for antigravity. Ignores a.secret: tokens and the project id
// come from OAuthService. The model string goes upstream verbatim.
export function createAntigravityAdapter(oauth: OAuthService): ProviderAdapter {
	return {
		async prepareRequest(a): Promise<PreparedRequest> {
			const token = await oauth.accessToken(a.route.connection, a.credential);
			const projectId = oauth.projectId(a.route.connection, a.credential);
			if (projectId === null || projectId === "") {
				throw new DirectError(
					502,
					"UPSTREAM_ERROR",
					`${a.route.providerId}@${a.route.connectionId}: no Antigravity project`,
				);
			}
			const chat = codecs[a.route.clientProtocol].requestToChat(a.clientBody);
			const replayed =
				a.reasoning === undefined
					? chat
					: replayIntoChat(
							a.reasoning.cache,
							a.reasoning.scope,
							chat,
							a.reasoning.modes,
						);
			const body = antigravityCodec.requestFromChat(replayed, a.route.model, {
				projectId,
				sessionId: stableSessionId(chat),
				requestId: randomUUID(),
			});
			const base = a.route.upstreamBaseUrl.replace(/\/+$/, "");
			const path = a.stream
				? "v1internal:streamGenerateContent?alt=sse"
				: "v1internal:generateContent";
			return {
				url: `${base}/${path}`,
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${token}`,
					"user-agent": ANTIGRAVITY_USER_AGENT,
				},
				body: JSON.stringify(body),
			};
		},

		// Live model list is per account: POST fetchAvailableModels with the
		// sealed project id. The listModels hook only receives secret(), which
		// for OAuth credentials is the sealed JSON blob.
		async listModels(a): Promise<string[]> {
			let sealed: { accessToken?: unknown; projectId?: unknown };
			try {
				sealed = JSON.parse(a.secret()) as typeof sealed;
			} catch {
				throw new DirectError(
					502,
					"UPSTREAM_ERROR",
					`${a.provider.id}: OAuth credential is unreadable`,
				);
			}
			const accessToken = typeof sealed.accessToken === "string" ? sealed.accessToken : "";
			const projectId = typeof sealed.projectId === "string" ? sealed.projectId : "";
			if (accessToken === "" || projectId === "") {
				throw new DirectError(
					502,
					"UPSTREAM_ERROR",
					`${a.provider.id}: OAuth credential is missing tokens or project`,
				);
			}
			const base = a.baseUrl.replace(/\/+$/, "");
			const res = await fetch(`${base}/v1internal:fetchAvailableModels`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${accessToken}`,
					"user-agent": ANTIGRAVITY_USER_AGENT,
				},
				body: JSON.stringify({ project: projectId }),
				dispatcher: a.dispatcher,
				signal: a.signal,
			});
			if (!res.ok) {
				throw new DirectError(
					502,
					"UPSTREAM_ERROR",
					`${a.provider.id}: model listing failed (HTTP ${res.status})`,
				);
			}
			const data = rec(await res.json());
			return Object.keys(rec(data.models));
		},
	};
}
