import type { FastifyInstance, FastifyReply } from "fastify";
import type { Credential } from "../domain/types.ts";
import { connectionKey, credentialKey } from "../storage/repo.ts";
import {
	credentialView,
	findConnection,
	notFoundConnection,
	paramsOf,
	requireJsonBody,
} from "./api-common.ts";
import type { ServerDeps } from "./v1.ts";
import { parseEnabled, parseLabel, parsePriority, parseSecret, SLUG, sendError } from "./validate.ts";

function notFoundCredential(reply: FastifyReply, kid: string | undefined) {
	return sendError(reply, 404, "CREDENTIAL_NOT_FOUND", `Unknown credential "${kid}"`);
}

export function registerCredentialsApi(app: FastifyInstance, deps: ServerDeps): void {
	const { repo } = deps;

	app.get("/api/providers/:pid/connections/:cid/credentials", async (request, reply) => {
		const { pid, cid } = paramsOf(request);
		const conn = findConnection(repo, pid, cid ?? "");
		if (conn === undefined) return notFoundConnection(reply, cid);
		const connKey = connectionKey(pid, conn.id);
		return repo.listCredentials(connKey).map((c) => credentialView(repo, connKey, c));
	});

	app.post("/api/providers/:pid/connections/:cid/credentials", async (request, reply) => {
		const { pid, cid } = paramsOf(request);
		const conn = findConnection(repo, pid, cid ?? "");
		if (conn === undefined) return notFoundConnection(reply, cid);
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		if (typeof body.id !== "string" || !SLUG.test(body.id)) {
			return sendError(reply, 400, "INVALID_REQUEST", "id must be a lowercase slug");
		}
		const connKey = connectionKey(pid, conn.id);
		const existing = repo.listCredentials(connKey);
		if (existing.some((c) => c.id === body.id)) {
			return sendError(reply, 409, "CONFLICT", `credential "${body.id}" already exists`);
		}
		const label = parseLabel(body.label);
		if (!label.ok) return sendError(reply, 400, "INVALID_REQUEST", label.message);
		const priority = parsePriority(body.priority);
		if (!priority.ok) return sendError(reply, 400, "INVALID_REQUEST", priority.message);
		const enabled = parseEnabled(body.enabled);
		if (!enabled.ok) return sendError(reply, 400, "INVALID_REQUEST", enabled.message);
		const secret = parseSecret(body.secret, true);
		if (!secret.ok) return sendError(reply, 400, "INVALID_REQUEST", secret.message);
		const maxPriority = existing.reduce((m, c) => Math.max(m, c.priority), 0);
		const cred: Credential = {
			id: body.id,
			connectionId: connKey,
			label: label.value,
			credentialRef: "api-key",
			priority: priority.value ?? maxPriority + 1,
			enabled: enabled.value ?? true,
		};
		repo.upsertCredential(cred, secret.value);
		return reply.code(201).send(credentialView(repo, connKey, cred));
	});

	app.put("/api/providers/:pid/connections/:cid/credentials/:kid", async (request, reply) => {
		const { pid, cid, kid } = paramsOf(request);
		const conn = findConnection(repo, pid, cid ?? "");
		if (conn === undefined) return notFoundConnection(reply, cid);
		const connKey = connectionKey(pid, conn.id);
		const cred = repo.listCredentials(connKey).find((c) => c.id === kid);
		if (cred === undefined) return notFoundCredential(reply, kid);
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		let label = cred.label;
		if (body.label !== undefined) {
			const l = parseLabel(body.label);
			if (!l.ok) return sendError(reply, 400, "INVALID_REQUEST", l.message);
			label = l.value;
		}
		const priority = parsePriority(body.priority);
		if (!priority.ok) return sendError(reply, 400, "INVALID_REQUEST", priority.message);
		const enabled = parseEnabled(body.enabled);
		if (!enabled.ok) return sendError(reply, 400, "INVALID_REQUEST", enabled.message);
		const secret = parseSecret(body.secret, false);
		if (!secret.ok) return sendError(reply, 400, "INVALID_REQUEST", secret.message);
		const next: Credential = {
			...cred,
			label,
			priority: priority.value ?? cred.priority,
			enabled: enabled.value ?? cred.enabled,
		};
		repo.upsertCredential(next, secret.value);
		return credentialView(repo, connKey, next);
	});

	app.delete(
		"/api/providers/:pid/connections/:cid/credentials/:kid",
		async (request, reply) => {
			const { pid, cid, kid } = paramsOf(request);
			const conn = findConnection(repo, pid, cid ?? "");
			if (conn === undefined) return notFoundConnection(reply, cid);
			const connKey = connectionKey(pid, conn.id);
			if (!repo.listCredentials(connKey).some((c) => c.id === kid)) {
				return notFoundCredential(reply, kid);
			}
			repo.deleteCredential(connKey, kid ?? "");
			return { ok: true };
		},
	);

	app.post(
		"/api/providers/:pid/connections/:cid/credentials/:kid/reset",
		async (request, reply) => {
			const { pid, cid, kid } = paramsOf(request);
			const conn = findConnection(repo, pid, cid ?? "");
			if (conn === undefined) return notFoundConnection(reply, cid);
			const connKey = connectionKey(pid, conn.id);
			const cred = repo.listCredentials(connKey).find((c) => c.id === kid);
			if (cred === undefined) return notFoundCredential(reply, kid);
			const credKey = credentialKey(connKey, cred.id);
			const s = repo.getKeyState(credKey);
			repo.putKeyState({
				...s,
				status: "active",
				consecutiveFailures: 0,
				cooldownUntil: null,
				backoffLevel: 0,
				consecutiveUses: 0,
			});
			return credentialView(repo, connKey, cred);
		},
	);
}
