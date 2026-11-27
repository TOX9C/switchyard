import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { accountDisabledKey } from "../accounts/health.ts";
import { readAppSettings } from "../settings/app.ts";
import { DirectError } from "../domain/errors.ts";
import type { Connection, ProviderDefinition, UpstreamProtocol } from "../domain/types.ts";
import { executeRequest } from "../pipeline/execute.ts";
import { connectionProxyCredRef } from "../net/proxy.ts";
import { resolveRoute, type ResolvedRoute } from "../pipeline/resolve.ts";
import { createMemorySink } from "../pipeline/sink.ts";
import { connectionKey, DEFAULT_KEY_POLICY } from "../storage/repo.ts";
import { registerCredentialsApi } from "./api-credentials.ts";
import {
	findConnection,
	findProvider,
	notFoundConnection,
	notFoundProvider,
	paramsOf,
	pipelineDeps,
	providerView,
	requireJsonBody,
} from "./api-common.ts";
import { registerModelsApi } from "./api-models.ts";
import type { ServerDeps } from "./v1.ts";
import {
	COMPATIBLE_KINDS,
	isHttpUrl,
	parseKeyPolicy,
	parseLabel,
	parseName,
	parseProxy,
	SLUG,
	sendError,
} from "./validate.ts";

const KIND_PROTOCOL = {
	"openai-compatible": "openai-chat",
	"openai-responses-compatible": "openai-responses",
	"anthropic-compatible": "anthropic",
} as const satisfies Record<string, UpstreamProtocol>;

export function registerProvidersApi(app: FastifyInstance, deps: ServerDeps): void {
	const { repo } = deps;

	// ------------------------------------------------------------- providers

	app.get("/api/providers", async () =>
		repo.listProviders().map((p) => providerView(repo, p)),
	);

	app.post("/api/providers", async (request, reply) => {
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		if (typeof body.id !== "string" || !SLUG.test(body.id)) {
			return sendError(reply, 400, "INVALID_REQUEST", "id must be a lowercase slug");
		}
		if (findProvider(repo, body.id) !== undefined) {
			return sendError(reply, 409, "CONFLICT", `provider "${body.id}" already exists`);
		}
		if (
			typeof body.kind !== "string" ||
			!(COMPATIBLE_KINDS as readonly string[]).includes(body.kind)
		) {
			return sendError(
				reply,
				400,
				"INVALID_REQUEST",
				`kind must be one of ${COMPATIBLE_KINDS.join(", ")}`,
			);
		}
		const name = parseName(body.name);
		if (!name.ok) return sendError(reply, 400, "INVALID_REQUEST", name.message);
		if (!isHttpUrl(body.baseUrl)) {
			return sendError(reply, 400, "INVALID_REQUEST", "baseUrl must be an http(s) URL");
		}
		const kind = body.kind as (typeof COMPATIBLE_KINDS)[number];
		const p: ProviderDefinition = {
			id: body.id,
			name: name.value,
			kind,
			baseUrl: body.baseUrl,
			defaultUpstreamProtocol: KIND_PROTOCOL[kind],
		};
		repo.upsertProvider(p);
		return reply.code(201).send(providerView(repo, p));
	});

	app.put("/api/providers/:pid", async (request, reply) => {
		const { pid } = paramsOf(request);
		const p = findProvider(repo, pid);
		if (p === undefined) return notFoundProvider(reply, pid);
		if (p.kind === "builtin") {
			return sendError(reply, 400, "INVALID_REQUEST", "builtin providers cannot be edited");
		}
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		let name = p.name;
		let baseUrl = p.baseUrl;
		if (body.name !== undefined) {
			const n = parseName(body.name);
			if (!n.ok) return sendError(reply, 400, "INVALID_REQUEST", n.message);
			name = n.value;
		}
		if (body.baseUrl !== undefined) {
			if (!isHttpUrl(body.baseUrl)) {
				return sendError(reply, 400, "INVALID_REQUEST", "baseUrl must be an http(s) URL");
			}
			baseUrl = body.baseUrl;
		}
		const next = { ...p, name, baseUrl };
		repo.upsertProvider(next);
		return providerView(repo, next);
	});

	app.delete("/api/providers/:pid", async (request, reply) => {
		const { pid } = paramsOf(request);
		const p = findProvider(repo, pid);
		if (p === undefined) return notFoundProvider(reply, pid);
		if (p.kind === "builtin") {
			return sendError(reply, 400, "INVALID_REQUEST", "builtin providers cannot be deleted");
		}
		for (const c of repo.listConnections(pid)) repo.deleteSetting(connectionProxyCredRef(pid, c.id));
		repo.deleteProvider(pid);
		return { ok: true };
	});

	// ---------------------------------------------------------- connections

	app.post("/api/providers/:pid/connections", async (request, reply) => {
		const { pid } = paramsOf(request);
		if (findProvider(repo, pid) === undefined) return notFoundProvider(reply, pid);
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		if (typeof body.id !== "string" || !SLUG.test(body.id)) {
			return sendError(reply, 400, "INVALID_REQUEST", "id must be a lowercase slug");
		}
		if (findConnection(repo, pid, body.id) !== undefined) {
			return sendError(reply, 409, "CONFLICT", `connection "${body.id}" already exists`);
		}
		let label = body.id;
		if (body.label !== undefined) {
			const l = parseLabel(body.label);
			if (!l.ok) return sendError(reply, 400, "INVALID_REQUEST", l.message);
			label = l.value;
		}
		const kp = parseKeyPolicy(body.keyPolicy, {
			...DEFAULT_KEY_POLICY,
			strategy: readAppSettings(repo).defaultKeyStrategy,
		});
		if (!kp.ok) return sendError(reply, 400, "INVALID_REQUEST", kp.message);
		let proxy: Connection["proxy"] = "inherit";
		if (body.proxy !== undefined) {
			const px = parseProxy(body.proxy);
			if (!px.ok) return sendError(reply, 400, "INVALID_REQUEST", px.message);
			proxy = px.value;
		}
		const conn: Connection = {
			id: body.id,
			providerId: pid,
			label,
			keyPolicy: kp.value,
			proxy,
		};
		repo.upsertConnection(conn);
		return reply.code(201).send(conn);
	});

	app.put("/api/providers/:pid/connections/:cid", async (request, reply) => {
		const { pid, cid } = paramsOf(request);
		const conn = findConnection(repo, pid, cid ?? "");
		if (conn === undefined) return notFoundConnection(reply, cid);
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		let label = conn.label;
		if (body.label !== undefined) {
			const l = parseLabel(body.label);
			if (!l.ok) return sendError(reply, 400, "INVALID_REQUEST", l.message);
			label = l.value;
		}
		const kp = parseKeyPolicy(body.keyPolicy, conn.keyPolicy);
		if (!kp.ok) return sendError(reply, 400, "INVALID_REQUEST", kp.message);
		let proxy = conn.proxy;
		if (body.proxy !== undefined) {
			const px = parseProxy(body.proxy);
			if (!px.ok) return sendError(reply, 400, "INVALID_REQUEST", px.message);
			proxy = px.value;
		}
		// Sealed proxy credentials belong to one proxy URL; never carry them to another.
		if (proxy !== conn.proxy) repo.deleteSetting(connectionProxyCredRef(pid, conn.id));
		const next: Connection = { ...conn, label, keyPolicy: kp.value, proxy };
		repo.upsertConnection(next);
		return next;
	});

	app.delete("/api/providers/:pid/connections/:cid", async (request, reply) => {
		const { pid, cid } = paramsOf(request);
		const conn = findConnection(repo, pid, cid ?? "");
		if (conn === undefined) return notFoundConnection(reply, cid);
		repo.deleteSetting(accountDisabledKey(connectionKey(pid, conn.id)));
		repo.deleteSetting(connectionProxyCredRef(pid, conn.id));
		repo.deleteConnection(connectionKey(pid, conn.id));
		return { ok: true };
	});

	// ------------------------------------------------------- connection test

	app.post("/api/providers/:pid/connections/:cid/test", async (request, reply) => {
		const { pid, cid } = paramsOf(request);
		if (findProvider(repo, pid) === undefined) return notFoundProvider(reply, pid);
		const conn = findConnection(repo, pid, cid ?? "");
		if (conn === undefined) return notFoundConnection(reply, cid);
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		if (typeof body.model !== "string" || body.model === "") {
			return sendError(reply, 400, "INVALID_REQUEST", "model must be a non-empty string");
		}
		let route: ResolvedRoute;
		try {
			route = resolveRoute(
				{ providerId: pid, connectionId: conn.id, model: body.model },
				"openai-chat",
				repo,
			);
		} catch (e) {
			if (e instanceof DirectError) return sendError(reply, e.status, e.code, e.message);
			throw e;
		}
		const ac = new AbortController();
		reply.raw.on("close", () => ac.abort());
		const requestId = randomUUID();
		await executeRequest(
			{
				requestId,
				client: "connection-test",
				route,
				body: {
					model: body.model,
					messages: [{ role: "user", content: "Reply with the word ok." }],
					max_tokens: 64,
				},
				stream: false,
				signal: ac.signal,
				sink: createMemorySink(),
			},
			pipelineDeps(deps),
		);
		const entry = deps.logs.snapshot().find((e) => e.requestId === requestId);
		return {
			ok: entry?.status === "success",
			httpStatus: entry?.httpStatus ?? null,
			attempts: entry?.attemptDetails ?? [],
			error: entry?.error
				? { code: entry.error.code, message: entry.error.message }
				: null,
		};
	});

	registerCredentialsApi(app, deps);
	registerModelsApi(app, deps);
}
