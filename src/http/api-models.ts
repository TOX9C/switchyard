import type { FastifyInstance } from "fastify";
import { DirectError } from "../domain/errors.ts";
import type { ProviderModel, UpstreamProtocol } from "../domain/types.ts";
import { connectionKey, credentialKey } from "../storage/repo.ts";
import {
	findConnection,
	findProvider,
	modelConnKey,
	notFoundConnection,
	notFoundProvider,
	paramsOf,
	requireJsonBody,
} from "./api-common.ts";
import type { ServerDeps } from "./v1.ts";
import {
	isHttpUrl,
	parseEnabled,
	sendError,
	UPSTREAM_PROTOCOLS,
} from "./validate.ts";

export function registerModelsApi(app: FastifyInstance, deps: ServerDeps): void {
	const { repo } = deps;

	app.get("/api/providers/:pid/models", async (request, reply) => {
		const { pid } = paramsOf(request);
		if (findProvider(repo, pid) === undefined) return notFoundProvider(reply, pid);
		return repo.listModels(pid);
	});

	app.post("/api/providers/:pid/models", async (request, reply) => {
		const { pid } = paramsOf(request);
		if (findProvider(repo, pid) === undefined) return notFoundProvider(reply, pid);
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		if (typeof body.model !== "string" || body.model === "") {
			return sendError(reply, 400, "INVALID_REQUEST", "model must be a non-empty string");
		}
		const connKey = modelConnKey(repo, reply, pid, body.connectionId);
		if (connKey === undefined) return;
		let upstreamProtocol: UpstreamProtocol | null = null;
		if (body.upstreamProtocol !== undefined && body.upstreamProtocol !== null) {
			if (
				typeof body.upstreamProtocol !== "string" ||
				!(UPSTREAM_PROTOCOLS as readonly string[]).includes(body.upstreamProtocol)
			) {
				return sendError(
					reply,
					400,
					"INVALID_REQUEST",
					`upstreamProtocol must be one of ${UPSTREAM_PROTOCOLS.join(", ")}`,
				);
			}
			upstreamProtocol = body.upstreamProtocol as UpstreamProtocol;
		}
		let upstreamBaseUrl: string | null = null;
		if (body.upstreamBaseUrl !== undefined && body.upstreamBaseUrl !== null) {
			if (!isHttpUrl(body.upstreamBaseUrl)) {
				return sendError(
					reply,
					400,
					"INVALID_REQUEST",
					"upstreamBaseUrl must be an http(s) URL",
				);
			}
			upstreamBaseUrl = body.upstreamBaseUrl;
		}
		const enabled = parseEnabled(body.enabled);
		if (!enabled.ok) return sendError(reply, 400, "INVALID_REQUEST", enabled.message);
		const row: ProviderModel = {
			providerId: pid,
			connectionId: connKey,
			model: body.model,
			upstreamProtocol,
			upstreamBaseUrl,
			source: "manual",
			enabled: enabled.value ?? true,
		};
		repo.upsertModel(row);
		return row;
	});

	app.put("/api/providers/:pid/models/enabled", async (request, reply) => {
		const { pid } = paramsOf(request);
		if (findProvider(repo, pid) === undefined) return notFoundProvider(reply, pid);
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		if (typeof body.model !== "string" || body.model === "") {
			return sendError(reply, 400, "INVALID_REQUEST", "model must be a non-empty string");
		}
		const connKey = modelConnKey(repo, reply, pid, body.connectionId);
		if (connKey === undefined) return;
		if (typeof body.enabled !== "boolean") {
			return sendError(reply, 400, "INVALID_REQUEST", "enabled must be a boolean");
		}
		const row = repo
			.listModels(pid)
			.find((m) => m.model === body.model && m.connectionId === connKey);
		if (row === undefined) {
			return sendError(reply, 404, "MODEL_NOT_FOUND", `Unknown model "${body.model}"`);
		}
		const next = { ...row, enabled: body.enabled };
		repo.upsertModel(next);
		return next;
	});

	app.post(
		"/api/providers/:pid/connections/:cid/models/refresh",
		async (request, reply) => {
			const { pid, cid } = paramsOf(request);
			const p = findProvider(repo, pid);
			if (p === undefined) return notFoundProvider(reply, pid);
			const conn = findConnection(repo, pid, cid ?? "");
			if (conn === undefined) return notFoundConnection(reply, cid);
			const adapter = deps.adapters.forProvider(p);
			if (typeof adapter.listModels !== "function") {
				return sendError(
					reply,
					400,
					"INVALID_REQUEST",
					"this provider has no model listing; add models manually",
				);
			}
			const connKey = connectionKey(pid, conn.id);
			const cred = repo.listCredentials(connKey).find((c) => c.enabled);
			if (cred === undefined) {
				return sendError(
					reply,
					400,
					"INVALID_REQUEST",
					"connection has no enabled credentials",
				);
			}
			const ac = new AbortController();
			reply.raw.on("close", () => ac.abort());
			let ids: string[];
			try {
				ids = await adapter.listModels({
					provider: p,
					baseUrl: p.baseUrl,
					secret: () => repo.readSecret(credentialKey(connKey, cred.id)),
					dispatcher: deps.dispatcher(conn),
					signal: ac.signal,
				});
			} catch (e) {
				if (e instanceof DirectError) {
					const status = e.status >= 400 && e.status < 600 ? e.status : 502;
					return sendError(reply, status, e.code, e.message);
				}
				return sendError(reply, 502, "UPSTREAM_ERROR", "model listing failed");
			}
			const unique = [...new Set(ids)];
			const existing = new Set(
				repo
					.listModels(pid)
					.filter((m) => m.connectionId === connKey)
					.map((m) => m.model),
			);
			let added = 0;
			for (const id of unique) {
				if (!existing.has(id)) added++;
				repo.upsertModel({
					providerId: pid,
					connectionId: connKey,
					model: id,
					upstreamProtocol: null,
					upstreamBaseUrl: null,
					source: "upstream",
					enabled: true,
				});
			}
			return { added, total: unique.length };
		},
	);
}
