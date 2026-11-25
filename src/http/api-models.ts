import type { FastifyInstance } from "fastify";
import { DirectError } from "../domain/errors.ts";
import type { ProviderModel, UpstreamProtocol } from "../domain/types.ts";
import { connectionKey, credentialKey } from "../storage/repo.ts";
import {
	getAccountHealth,
	OAUTH_PROVIDER_IDS,
	storeModelList,
} from "../accounts/health.ts";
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
		const names = Array.isArray(body.models) ? body.models : [body.model];
		if (names.length === 0 || !names.every((n) => typeof n === "string" && n !== "")) {
			return sendError(
				reply,
				400,
				"INVALID_REQUEST",
				"model must be a non-empty string, or models a non-empty array of them",
			);
		}
		const connKey = modelConnKey(repo, reply, pid, body.connectionId);
		if (connKey === undefined) return;
		if (typeof body.enabled !== "boolean") {
			return sendError(reply, 400, "INVALID_REQUEST", "enabled must be a boolean");
		}
		const rows = new Map(
			repo
				.listModels(pid)
				.filter((m) => m.connectionId === connKey)
				.map((m) => [m.model, m]),
		);
		const missing = names.find((n) => !rows.has(n as string));
		if (missing !== undefined) {
			return sendError(reply, 404, "MODEL_NOT_FOUND", `Unknown model "${missing}"`);
		}
		const updated = names.map((n) => ({ ...rows.get(n as string)!, enabled: body.enabled as boolean }));
		for (const row of updated) repo.upsertModel(row);
		return Array.isArray(body.models) ? updated : updated[0];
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

			// OAuth providers go through the account checker: it renews the
			// sign-in, lists models, stores them, and updates account health.
			if (OAUTH_PROVIDER_IDS.has(pid) && deps.accountChecker !== undefined) {
				const d = await deps.accountChecker.checkDetail(pid, conn.id);
				if (d.result === "healthy") {
					return { added: d.added ?? 0, total: d.total ?? 0 };
				}
				if (d.error !== null) {
					return sendError(reply, d.error.status, d.error.code, d.error.message);
				}
				if (d.result === "unhealthy") {
					const h = getAccountHealth(repo, connKey);
					return sendError(
						reply,
						503,
						"ACCOUNT_DISABLED",
						`${pid}@${conn.id} is disabled${h === null ? "" : `: ${h.reason}`}`,
					);
				}
				return sendError(reply, 502, "UPSTREAM_ERROR", "account check failed");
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
					connection: conn,
					credential: cred,
				});
			} catch (e) {
				if (e instanceof DirectError) {
					const status = e.status >= 400 && e.status < 600 ? e.status : 502;
					return sendError(reply, status, e.code, e.message);
				}
				return sendError(reply, 502, "UPSTREAM_ERROR", "model listing failed");
			}
			return storeModelList(repo, pid, connKey, ids);
		},
	);
}
