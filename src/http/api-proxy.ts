import type { FastifyInstance, FastifyReply } from "fastify";
import { fetch } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { Connection, ProxyConfig } from "../domain/types.ts";
import {
	GLOBAL_PROXY_CRED,
	GLOBAL_PROXY_SETTING,
	connectionProxyCredRef,
	describeProxy,
	dispatcherFor,
	resolveRepoProxy,
	splitProxyUserinfo,
} from "../net/proxy.ts";
import { sanitizeMessage } from "../pipeline/sanitize.ts";
import type { Repo } from "../storage/repo.ts";
import type { ServerDeps } from "./v1.ts";

function fail(reply: FastifyReply, err: unknown): FastifyReply {
	if (err instanceof DirectError) {
		return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
	}
	throw err;
}

function bodyObject(body: unknown): Record<string, unknown> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new DirectError(400, "INVALID_REQUEST", "Request body must be a JSON object");
	}
	return body as Record<string, unknown>;
}

function requireString(v: unknown, field: string): string {
	if (typeof v !== "string" || v === "") {
		throw new DirectError(400, "INVALID_REQUEST", `Body must contain a non-empty string "${field}"`);
	}
	return v;
}

// Stored proxy values never carry userinfo; strip defensively for display so a
// legacy row can never leak credentials through the API.
function displayProxy(raw: string): string {
	if (raw === "inherit" || raw === "direct") return raw;
	try {
		return splitProxyUserinfo(raw).url;
	} catch {
		return raw.replace(/\/\/[^/@]*@/, "//");
	}
}

function findConnection(repo: Repo, providerId: string, connectionId: string): Connection {
	const c = repo.listConnections(providerId).find((x) => x.id === connectionId);
	if (c === undefined) {
		throw new DirectError(
			404,
			"CONNECTION_NOT_FOUND",
			`Unknown connection "${providerId}/${connectionId}"`,
		);
	}
	return c;
}

function globalView(repo: Repo): { url: string; hasCredentials: boolean } | null {
	const g = repo.getSetting<ProxyConfig>(GLOBAL_PROXY_SETTING);
	if (g === null) return null;
	return {
		url: displayProxy(g.url),
		hasCredentials: repo.readSealedSetting(GLOBAL_PROXY_CRED) !== null,
	};
}

function connView(repo: Repo, c: Connection) {
	return {
		providerId: c.providerId,
		connectionId: c.id,
		label: c.label,
		proxy: displayProxy(c.proxy),
		hasCredentials:
			repo.readSealedSetting(connectionProxyCredRef(c.providerId, c.id)) !== null,
	};
}

function applyGlobal(repo: Repo, rawUrl: string): void {
	const { url, userinfo } = splitProxyUserinfo(rawUrl);
	if (userinfo === null) {
		repo.deleteSetting(GLOBAL_PROXY_CRED);
		repo.putSetting<ProxyConfig>(GLOBAL_PROXY_SETTING, { url, credentialRef: null });
	} else {
		repo.putSealedSetting(GLOBAL_PROXY_CRED, userinfo);
		repo.putSetting<ProxyConfig>(GLOBAL_PROXY_SETTING, {
			url,
			credentialRef: GLOBAL_PROXY_CRED,
		});
	}
}

function applyConnectionProxy(repo: Repo, c: Connection, value: string): void {
	const ref = connectionProxyCredRef(c.providerId, c.id);
	if (value === "inherit" || value === "direct") {
		repo.deleteSetting(ref);
		repo.upsertConnection({ ...c, proxy: value });
		return;
	}
	const { url, userinfo } = splitProxyUserinfo(value);
	if (userinfo === null) repo.deleteSetting(ref);
	else repo.putSealedSetting(ref, userinfo);
	repo.upsertConnection({ ...c, proxy: url });
}

function sealedSecrets(repo: Repo, c: Connection): string[] {
	const out: string[] = [];
	for (const key of [GLOBAL_PROXY_CRED, connectionProxyCredRef(c.providerId, c.id)]) {
		try {
			const v = repo.readSealedSetting(key);
			if (v !== null) out.push(v);
		} catch {
			// A corrupt sealed blob must not break the diagnostic.
		}
	}
	return out;
}

export function registerProxyApi(app: FastifyInstance, deps: ServerDeps): void {
	const repo = deps.repo;

	app.get("/api/proxy", async () => ({
		global: globalView(repo),
		connections: repo.listConnections().map((c) => connView(repo, c)),
	}));

	app.put("/api/proxy", async (request, reply) => {
		try {
			const body = bodyObject(request.body);
			if (!("global" in body)) {
				throw new DirectError(400, "INVALID_REQUEST", 'Body must contain "global"');
			}
			const g = body.global;
			if (g === null) {
				repo.deleteSetting(GLOBAL_PROXY_SETTING);
				repo.deleteSetting(GLOBAL_PROXY_CRED);
				return reply.send({ global: null });
			}
			const url = requireString(
				typeof g === "object" && g !== null
					? (g as Record<string, unknown>).url
					: undefined,
				"global.url",
			);
			applyGlobal(repo, url);
			return reply.send({ global: globalView(repo) });
		} catch (e) {
			return fail(reply, e);
		}
	});

	app.put(
		"/api/proxy/connections/:providerId/:connectionId",
		async (request, reply) => {
			try {
				const { providerId, connectionId } = request.params as {
					providerId: string;
					connectionId: string;
				};
				const c = findConnection(repo, providerId, connectionId);
				const proxy = requireString(bodyObject(request.body).proxy, "proxy");
				applyConnectionProxy(repo, c, proxy);
				const updated = repo
					.listConnections(providerId)
					.find((x) => x.id === connectionId);
				if (updated === undefined) {
					throw new DirectError(
						404,
						"CONNECTION_NOT_FOUND",
						`Unknown connection "${providerId}/${connectionId}"`,
					);
				}
				return reply.send(connView(repo, updated));
			} catch (e) {
				return fail(reply, e);
			}
		},
	);

	app.post("/api/proxy/bulk", async (request, reply) => {
		try {
			const body = bodyObject(request.body);
			const providerId = requireString(body.providerId, "providerId");
			const proxy = requireString(body.proxy, "proxy");
			if (!repo.listProviders().some((p) => p.id === providerId)) {
				throw new DirectError(
					404,
					"PROVIDER_NOT_FOUND",
					`Unknown provider "${providerId}"`,
				);
			}
			if (proxy !== "inherit" && proxy !== "direct") {
				splitProxyUserinfo(proxy);
			}
			const conns = repo.listConnections(providerId);
			for (const c of conns) applyConnectionProxy(repo, c, proxy);
			return reply.send({ updated: conns.length });
		} catch (e) {
			return fail(reply, e);
		}
	});

	app.post("/api/proxy/test", async (request, reply) => {
		try {
			const body = bodyObject(request.body);
			const providerId = requireString(body.providerId, "providerId");
			const connectionId = requireString(body.connectionId, "connectionId");
			const c = findConnection(repo, providerId, connectionId);
			const provider = repo.listProviders().find((p) => p.id === c.providerId);
			if (provider === undefined) {
				throw new DirectError(
					404,
					"PROVIDER_NOT_FOUND",
					`Unknown provider "${c.providerId}"`,
				);
			}
			const resolution = resolveRepoProxy(repo, c);
			const route = describeProxy(resolution);
			try {
				const res = await fetch(provider.baseUrl, {
					method: "HEAD",
					dispatcher: dispatcherFor(resolution),
					signal: AbortSignal.timeout(15_000),
				});
				return reply.send({ ok: true, route, status: res.status, error: null });
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				return reply.send({
					ok: false,
					route,
					status: null,
					error: sanitizeMessage(message, sealedSecrets(repo, c)),
				});
			}
		} catch (e) {
			return fail(reply, e);
		}
	});
}
