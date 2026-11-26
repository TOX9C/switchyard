import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DirectError } from "../domain/errors.ts";
import { parseRoute } from "../domain/route.ts";
import type { ClientProtocol, Connection } from "../domain/types.ts";
import type { Dispatcher } from "undici";
import type { AdapterRegistry } from "../providers/adapter.ts";
import type { Repo } from "../storage/repo.ts";
import { connectionKey } from "../storage/repo.ts";
import { codecs } from "../protocols/index.ts";
import { PROVIDER_ALIASES, resolveRoute } from "../pipeline/resolve.ts";
import { sessionKey } from "../routing/session.ts";
import { readAppSettings } from "../settings/app.ts";
import type { AffinityStore } from "../routing/affinity.ts";
import { executeRequest, type PipelineDeps } from "../pipeline/execute.ts";
import { createNodeSink } from "../pipeline/sink.ts";
import type { LogArchive } from "../logs/archive.ts";
import type { LogStore } from "../logs/store.ts";
import type { OAuthService } from "../oauth/service.ts";
import type { ReasoningCache } from "../reasoning/cache.ts";
import type { UsageDelta } from "../domain/types.ts";
import type { QuotaStore } from "../quota/store.ts";
import type { QuotaFetcher } from "../quota/fetch.ts";
import type { AccountChecker } from "../accounts/health.ts";

export type ServerDeps = {
	repo: Repo;
	logs: LogStore;
	archive?: LogArchive;
	adapters: AdapterRegistry;
	dispatcher: (c: Connection) => Dispatcher | undefined;
	now: () => number;
	random: () => number;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	tz: string;
	allowedHosts: string[];
	uiDir?: string;
	oauth?: OAuthService;
	reasoning?: ReasoningCache;
	affinity: AffinityStore;
	quotaStore?: QuotaStore;
	quotaFetcher?: QuotaFetcher;
	accountChecker?: AccountChecker;
	onAccountAuthFailed?: (providerId: string, connectionId: string) => void;
	onRateLimited?: (providerId: string, connectionId: string) => void;
};

const CLIENT_ROUTES: Record<string, ClientProtocol> = {
	"/v1/chat/completions": "openai-chat",
	"/v1/responses": "openai-responses",
	"/v1/messages": "anthropic",
};

function isLoopback(ip: string): boolean {
	return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

// X-Forwarded-For is trusted only when the direct peer is loopback (the
// Tailscale Serve proxy). Otherwise the peer address is the client.
function clientLabel(request: FastifyRequest): string {
	const remote = request.ip;
	if (!isLoopback(remote)) return remote;
	const xff = request.headers["x-forwarded-for"];
	const raw = Array.isArray(xff) ? xff[0] : xff;
	const first = raw?.split(",")[0]?.trim();
	return first !== undefined && first !== "" ? first : "local";
}

function pipelineDeps(deps: ServerDeps): PipelineDeps {
	return {
		repo: deps.repo,
		adapters: deps.adapters,
		dispatcher: deps.dispatcher,
		now: deps.now,
		random: deps.random,
		sleep: deps.sleep,
		logs: deps.logs,
		tz: deps.tz,
		usage: (d: UsageDelta, failed: boolean) => deps.repo.addUsage(d, failed),
		reasoning: deps.reasoning,
		affinity: deps.affinity,
		onAccountAuthFailed: deps.onAccountAuthFailed,
		onRateLimited: deps.onRateLimited,
	};
}

function sendRouteError(
	reply: FastifyReply,
	err: DirectError,
	codec: (typeof codecs)[ClientProtocol],
) {
	if (err.detail.retryAfterMs != null) {
		reply.header("retry-after", String(Math.ceil(err.detail.retryAfterMs / 1000)));
	}
	return reply.code(err.status).send(codec.errorBody(err));
}

async function handleClientRequest(
	request: FastifyRequest,
	reply: FastifyReply,
	protocol: ClientProtocol,
	deps: ServerDeps,
): Promise<void> {
	const codec = codecs[protocol];
	const body = request.body;
	const model =
		typeof body === "object" && body !== null && !Array.isArray(body)
			? (body as Record<string, unknown>).model
			: undefined;
	if (typeof model !== "string" || model === "") {
		const err = new DirectError(
			400,
			"INVALID_REQUEST",
			'Request body must be a JSON object with a string "model" route',
		);
		await reply.code(err.status).send(codec.errorBody(err));
		return;
	}

	let route;
	try {
		let sk: string | null = null;
		try {
			sk = sessionKey(request.headers, codec.requestToChat(body));
		} catch {
			sk = null;
		}
		const settings = readAppSettings(deps.repo);
		route = resolveRoute(parseRoute(model), protocol, deps.repo, {
			sessionKey: settings.affinityMinutes === 0 ? null : sk,
			affinity: deps.affinity,
			quota: deps.quotaStore ?? undefined,
			quotaAwareRouting: settings.quotaAwareRouting,
			accountOrder: settings.accountOrder,
			now: deps.now(),
		});
	} catch (e) {
		if (e instanceof DirectError) {
			await sendRouteError(reply, e, codec);
			return;
		}
		throw e;
	}

	reply.hijack();
	const raw = reply.raw;
	const ac = new AbortController();
	let finished = false;
	// Only a close before the response was fully written means the client left.
	raw.on("close", () => {
		if (!finished && !raw.writableEnded) ac.abort();
	});
	try {
		await executeRequest(
			{
				requestId: randomUUID(),
				client: clientLabel(request),
				route,
				body,
				stream:
					typeof body === "object" && body !== null && !Array.isArray(body)
						? (body as Record<string, unknown>).stream === true
						: false,
				signal: ac.signal,
				sink: createNodeSink(raw),
			},
			pipelineDeps(deps),
		);
	} catch {
		if (!raw.destroyed) raw.destroy();
	} finally {
		finished = true;
	}
}

export function registerV1(app: FastifyInstance, deps: ServerDeps): void {
	for (const [path, protocol] of Object.entries(CLIENT_ROUTES)) {
		app.post(path, (request, reply) =>
			handleClientRequest(request, reply, protocol, deps),
		);
	}

	app.get("/v1/models", async (_request, reply) => {
		const byId = new Map<string, string>();
		for (const p of deps.repo.listProviders()) {
			const enabledConns = deps.repo
				.listConnections(p.id)
				.filter((c) =>
					deps.repo
						.listCredentials(connectionKey(p.id, c.id))
						.some((cred) => cred.enabled),
				);
			if (enabledConns.length === 0) continue;
			const models = deps.repo.listModels(p.id).filter((m) => m.enabled);
			const pooled = enabledConns.length > 1;
			for (const conn of enabledConns) {
				const ck = connectionKey(p.id, conn.id);
				for (const m of models) {
					if (m.connectionId !== null && m.connectionId !== ck) continue;
					byId.set(
						pooled ? `${p.id}@${conn.id}/${m.model}` : `${p.id}/${m.model}`,
						p.id,
					);
				}
			}
			if (pooled) {
				for (const m of models) {
					const served = enabledConns.some(
						(conn) =>
							m.connectionId === null ||
							m.connectionId === connectionKey(p.id, conn.id),
					);
					if (served) byId.set(`${p.id}/${m.model}`, p.id);
				}
			}
		}
		// Alias ids (agy/... for antigravity/...) so clients configured for
		// OmniRoute's provider names find their models.
		for (const [alias, target] of Object.entries(PROVIDER_ALIASES)) {
			for (const [id, owner] of [...byId.entries()]) {
				if (id.startsWith(`${target}/`)) byId.set(`${alias}/${id.slice(target.length + 1)}`, owner);
			}
		}
		const entries = [...byId.entries()].sort((a, b) =>
			a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
		);
		return reply.send({
			object: "list",
			data: entries.map(([id, providerId]) => ({
				id,
				object: "model",
				owned_by: providerId,
			})),
		});
	});
}
