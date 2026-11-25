import { randomUUID } from "node:crypto";
import { fetch, type Dispatcher } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { Connection, Credential, ProviderDefinition } from "../domain/types.ts";
import type { OAuthService } from "../oauth/service.ts";
import type { ProviderAdapter, PreparedRequest } from "./adapter.ts";
import { codecs } from "../protocols/index.ts";
import { antigravityCodec, stableSessionId } from "../protocols/antigravity.ts";
import { replayIntoChat } from "../reasoning/replay.ts";
import { ANTIGRAVITY_USER_AGENT } from "../oauth/public-clients.ts";
import type { QuotaWindow } from "../quota/types.ts";
import { modelFamily } from "../quota/store.ts";
import { num, rec, str } from "../protocols/util.ts";

const FAMILY_GROUP: Readonly<Record<string, string>> = {
	gemini: "Gemini Models",
	"claude-gpt": "Claude and GPT models",
};

function groupFamily(displayName: string): string {
	const d = displayName.toLowerCase();
	if (d.includes("gemini")) return "gemini";
	if (d.includes("claude") || d.includes("gpt")) return "claude-gpt";
	return d.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "other";
}

function windowLabel(bucket: Record<string, unknown>): string {
	const w = str(bucket.window);
	if (w !== "") return w.charAt(0).toUpperCase() + w.slice(1);
	return str(bucket.displayName).replace(/\s*limit remaining$/i, "") || "Limit";
}

// Weekly / session limits per model group, from retrieveUserQuotaSummary.
async function fetchGroupLimits(
	baseUrl: string,
	accessToken: string,
	projectId: string,
	dispatcher: Dispatcher | undefined,
	signal: AbortSignal,
): Promise<QuotaWindow[]> {
	const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1internal:retrieveUserQuotaSummary`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${accessToken}`,
			"user-agent": ANTIGRAVITY_USER_AGENT,
		},
		body: JSON.stringify({ project: projectId }),
		dispatcher,
		signal,
	});
	if (!res.ok) return [];
	const body = rec(await res.json());
	const groups = Array.isArray(body.groups) ? body.groups : [];
	const out: QuotaWindow[] = [];
	for (const g of groups) {
		const group = rec(g);
		const name = str(group.displayName) || "Models";
		const buckets = Array.isArray(group.buckets) ? group.buckets : [];
		for (const b of buckets) {
			const bucket = rec(b);
			const remaining = num(bucket.remainingFraction);
			if (remaining === null) continue;
			const reset = Date.parse(str(bucket.resetTime));
			out.push({
				scope: `family:${groupFamily(name)}`,
				label: windowLabel(bucket),
				fractionLeft: Math.min(Math.max(remaining, 0), 1),
				resetAt: Number.isNaN(reset) ? null : reset,
				kind: "limit",
				group: name,
			});
		}
	}
	return out;
}

// OAuth adapter for antigravity. Ignores a.secret: tokens and the project id
// come from OAuthService. The model string goes upstream verbatim.
export function createAntigravityAdapter(oauth: OAuthService): ProviderAdapter {
	const fetchAvailableModels = async (a: {
		baseUrl: string;
		accessToken: string;
		projectId: string;
		dispatcher: Dispatcher | undefined;
		signal: AbortSignal;
		providerId: string;
		op?: string;
	}): Promise<Record<string, unknown>> => {
		const base = a.baseUrl.replace(/\/+$/, "");
		const res = await fetch(`${base}/v1internal:fetchAvailableModels`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${a.accessToken}`,
				"user-agent": ANTIGRAVITY_USER_AGENT,
			},
			body: JSON.stringify({ project: a.projectId }),
			dispatcher: a.dispatcher,
			signal: a.signal,
		});
		if (!res.ok) {
			throw new DirectError(
				502,
				"UPSTREAM_ERROR",
				`${a.providerId}: ${a.op ?? "model listing"} failed (HTTP ${res.status})`,
				{ providerId: a.providerId, upstreamStatus: res.status },
			);
		}
		return rec(rec(await res.json()).models);
	};

	// listModels needs a token + project. With connection/credential (health
	// checks, the models refresh route) they come from OAuthService so an
	// expired access token is renewed first; otherwise the sealed secret JSON
	// is used as-is for backwards compatibility.
	const credentialsFor = async (a: {
		provider: ProviderDefinition;
		secret: () => string;
		connection?: Connection;
		credential?: Credential;
	}): Promise<{ accessToken: string; projectId: string }> => {
		if (a.connection !== undefined && a.credential !== undefined) {
			const accessToken = await oauth.accessToken(a.connection, a.credential);
			const projectId = (await oauth.ensureProjectId(a.connection, a.credential)) ?? "";
			if (projectId === "") {
				throw new DirectError(
					400,
					"UPSTREAM_ERROR",
					`${a.provider.id}: no Antigravity project`,
				);
			}
			return { accessToken, projectId };
		}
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
		return { accessToken, projectId };
	};

	return {
		async prepareRequest(a): Promise<PreparedRequest> {
			const token = await oauth.accessToken(a.route.connection, a.credential);
			const projectId = await oauth.ensureProjectId(a.route.connection, a.credential);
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

		async listModels(a): Promise<string[]> {
			const creds = await credentialsFor(a);
			const models = await fetchAvailableModels({
				baseUrl: a.baseUrl,
				accessToken: creds.accessToken,
				projectId: creds.projectId,
				dispatcher: a.dispatcher,
				signal: a.signal,
				providerId: a.provider.id,
			});
			return Object.keys(models);
		},

		// Per-account per-model quota: one window per model that reports
		// quotaInfo in the fetchAvailableModels payload.
		async fetchQuota(a): Promise<QuotaWindow[]> {
			const accessToken = await oauth.accessToken(a.connection, a.credential);
			const projectId = await oauth.ensureProjectId(a.connection, a.credential);
			if (projectId === null || projectId === "") {
				throw new DirectError(
					400,
					"UPSTREAM_ERROR",
					`${a.provider.id}: no Antigravity project`,
				);
			}
			const models = await fetchAvailableModels({
				baseUrl: a.baseUrl,
				accessToken,
				projectId,
				dispatcher: a.dispatcher,
				signal: a.signal,
				providerId: a.provider.id,
				op: "quota fetch",
			});
			const windows: QuotaWindow[] = [];
			for (const [modelId, info] of Object.entries(models)) {
				const quotaInfo = rec(rec(info).quotaInfo);
				const remaining = num(quotaInfo.remainingFraction);
				if (remaining === null) continue;
				const resetTime = str(quotaInfo.resetTime);
				const parsed = resetTime === "" ? NaN : Date.parse(resetTime);
				windows.push({
					scope: modelId,
					label: modelId,
					fractionLeft: Math.min(Math.max(remaining, 0), 1),
					resetAt: Number.isNaN(parsed) ? null : parsed,
					kind: "model",
					group: FAMILY_GROUP[modelFamily(modelId)] ?? "Other models",
				});
			}
			// Group limits (weekly / session) come from a second call. Its
			// failure must not hide the per-model quotas above.
			let limits: QuotaWindow[] = [];
			try {
				limits = await fetchGroupLimits(a.baseUrl, accessToken, projectId, a.dispatcher, a.signal);
			} catch {
				limits = [];
			}
			return [...limits, ...windows];
		},
	};
}
