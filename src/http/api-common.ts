import type { FastifyReply } from "fastify";
import type {
	Connection,
	Credential,
	ProviderDefinition,
	UsageDelta,
} from "../domain/types.ts";
import type { PipelineDeps } from "../pipeline/execute.ts";
import {
	connectionKey,
	credentialKey,
	type Repo,
} from "../storage/repo.ts";
import { getAccountHealth } from "../accounts/health.ts";
import type { ServerDeps } from "./v1.ts";
import { isRecord, sendError } from "./validate.ts";

export type Params = { pid: string; cid?: string; kid?: string };

export function paramsOf(request: { params: unknown }): Params {
	return request.params as Params;
}

export function providerView(repo: Repo, p: ProviderDefinition) {
	return {
		...p,
		builtin: p.kind === "builtin",
		connections: repo.listConnections(p.id).map((c) => {
			const connKey = connectionKey(p.id, c.id);
			const creds = repo.listCredentials(connKey);
			const health = getAccountHealth(repo, connKey);
			return {
				id: c.id,
				label: c.label,
				keyPolicy: c.keyPolicy,
				proxy: c.proxy,
				credentialCount: creds.length,
				enabledCredentialCount: creds.filter((x) => x.enabled).length,
				disabled: health === null ? null : { reason: health.reason, at: health.at },
			};
		}),
	};
}

export function findProvider(repo: Repo, id: string): ProviderDefinition | undefined {
	return repo.listProviders().find((p) => p.id === id);
}

export function findConnection(
	repo: Repo,
	providerId: string,
	connectionId: string,
): Connection | undefined {
	return repo.listConnections(providerId).find((c) => c.id === connectionId);
}

export function credentialView(repo: Repo, connKey: string, c: Credential) {
	const s = repo.getKeyState(credentialKey(connKey, c.id));
	return {
		id: c.id,
		label: c.label,
		priority: c.priority,
		enabled: c.enabled,
		state: {
			status: s.status,
			cooldownUntil: s.cooldownUntil,
			consecutiveFailures: s.consecutiveFailures,
			requests: s.requests,
			failures: s.failures,
			inputTokens: s.inputTokens,
			outputTokens: s.outputTokens,
			lastUsedAt: s.lastUsedAt,
		},
	};
}

export function pipelineDeps(deps: ServerDeps): PipelineDeps {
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
		affinity: deps.affinity,
		onAccountAuthFailed: deps.onAccountAuthFailed,
		onRateLimited: deps.onRateLimited,
	};
}

export function requireJsonBody(
	reply: FastifyReply,
	body: unknown,
): body is Record<string, unknown> {
	if (isRecord(body)) return true;
	sendError(reply, 400, "INVALID_REQUEST", "request body must be a JSON object");
	return false;
}

export function notFoundProvider(reply: FastifyReply, pid: string) {
	return sendError(reply, 404, "PROVIDER_NOT_FOUND", `Unknown provider "${pid}"`);
}

export function notFoundConnection(reply: FastifyReply, cid: string | undefined) {
	return sendError(reply, 404, "CONNECTION_NOT_FOUND", `Unknown connection "${cid}"`);
}

// connectionId on a model row is stored as the composite `${providerId}/${cid}`;
// the API accepts the short id or the composite and always stores composite.
// Returns the stored key, null for provider-wide, or undefined after replying 400.
export function modelConnKey(
	repo: Repo,
	reply: FastifyReply,
	providerId: string,
	raw: unknown,
): string | null | undefined {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "string" || raw === "") {
		sendError(reply, 400, "INVALID_REQUEST", "connectionId must be a string or null");
		return undefined;
	}
	const short = raw.startsWith(`${providerId}/`)
		? raw.slice(providerId.length + 1)
		: raw;
	const conn = findConnection(repo, providerId, short);
	if (conn === undefined) {
		sendError(reply, 400, "INVALID_REQUEST", `unknown connection "${raw}"`);
		return undefined;
	}
	return connectionKey(providerId, conn.id);
}
