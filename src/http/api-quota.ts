import type { FastifyInstance, FastifyReply } from "fastify";
import { connectionKey } from "../storage/repo.ts";
import { accountDisabledKey, getAccountHealth } from "../accounts/health.ts";
import type { QuotaSnapshot } from "../quota/types.ts";
import { buildPool, poolEntries, type PoolAccount } from "../quota/pools.ts";

const DAY = 24 * 3_600_000;
import {
	findConnection,
	findProvider,
	notFoundConnection,
	notFoundProvider,
	paramsOf,
	requireJsonBody,
} from "./api-common.ts";
import type { ServerDeps } from "./v1.ts";
import { sendError } from "./validate.ts";

// connKey is `${providerId}/${connectionId}`; both segments are slugs, so the
// first slash is the separator.
function splitConnKey(connKey: string): { providerId: string; connectionId: string } {
	const i = connKey.indexOf("/");
	return i === -1
		? { providerId: connKey, connectionId: "" }
		: { providerId: connKey.slice(0, i), connectionId: connKey.slice(i + 1) };
}

function connectionLabel(
	repo: ServerDeps["repo"],
	providerId: string,
	connectionId: string,
): string {
	return (
		findConnection(repo, providerId, connectionId)?.label ?? connectionId
	);
}

function quotaAccount(repo: ServerDeps["repo"], s: QuotaSnapshot) {
	const { providerId, connectionId } = splitConnKey(s.connectionKey);
	return {
		providerId,
		connectionId,
		label: connectionLabel(repo, providerId, connectionId),
		fetchedAt: s.fetchedAt,
		windows: s.windows,
		error: s.error,
	};
}

export function registerQuotaApi(app: FastifyInstance, deps: ServerDeps): void {
	const { repo } = deps;

	app.get("/api/quota", async (_request, reply) => {
		if (deps.quotaFetcher === undefined) {
			return sendError(reply, 503, "UNAVAILABLE", "quota fetcher is not configured");
		}
		const snaps = await deps.quotaFetcher.refreshAll();
		return { accounts: snaps.map((s) => quotaAccount(repo, s)) };
	});

	// Pooled quota per provider window: current total, recorded history,
	// burn over the last `burn` hours, and a projection to `to`.
	app.get("/api/quota/pools", async (request, reply) => {
		if (deps.quotaFetcher === undefined) {
			return sendError(reply, 503, "UNAVAILABLE", "quota fetcher is not configured");
		}
		const q = (request.query ?? {}) as Record<string, unknown>;
		const now = deps.now();
		const num = (v: unknown, d: number) => (v === undefined ? d : Number(v));
		const from = num(q.from, now - 3 * DAY);
		const to = num(q.to, now + 11 * DAY);
		const burn = num(q.burn, 3);
		const future = q.future ?? "same";
		if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
			return sendError(reply, 400, "INVALID_REQUEST", "from and to must be epoch ms with from < to");
		}
		if (from < now - 30 * DAY || to > now + 60 * DAY) {
			return sendError(reply, 400, "INVALID_REQUEST", "range must be within 30 days back and 60 days ahead");
		}
		if (burn !== 1 && burn !== 3 && burn !== 6) {
			return sendError(reply, 400, "INVALID_REQUEST", "burn must be 1, 3 or 6 hours");
		}
		const factor = future === "same" ? 1 : future === "none" ? 0 : future === "double" ? 2 : null;
		if (factor === null) {
			return sendError(reply, 400, "INVALID_REQUEST", 'future must be "same", "none" or "double"');
		}
		const snaps = await deps.quotaFetcher.refreshAll();
		const groups = new Map<string, { label: string; providerId: string; accounts: PoolAccount[] }>();
		for (const s of snaps) {
			const { providerId, connectionId } = splitConnKey(s.connectionKey);
			for (const e of poolEntries(providerId, s.windows)) {
				const g = groups.get(e.poolId) ?? { label: e.label, providerId, accounts: [] };
				g.accounts.push({
					connectionKey: s.connectionKey,
					label: connectionLabel(repo, providerId, connectionId),
					fraction: e.fraction,
					resetAt: e.resetAt,
					periodMs: e.periodMs,
				});
				groups.set(e.poolId, g);
			}
		}
		const history = Math.min(from, now - 6 * 3_600_000);
		const pools = [...groups.entries()]
			.map(([id, g]) =>
				buildPool({
					id,
					label: g.label,
					providerId: g.providerId,
					accounts: g.accounts,
					samples: repo.quotaSamples(id, history),
					now,
					from,
					to,
					burnMs: burn * 3_600_000,
					futureFactor: factor,
				}),
			)
			.sort((a, b) => b.capacity - a.capacity || a.label.localeCompare(b.label));
		return { now, from, to, pools };
	});

	app.get("/api/notifications", async () => {
		const notifications: {
			id: string;
			providerId: string;
			connectionId: string;
			label: string;
			reason: string;
			at: number;
			dismissed: boolean;
		}[] = [];
		for (const p of repo.listProviders()) {
			for (const c of repo.listConnections(p.id)) {
				const connKey = connectionKey(p.id, c.id);
				const h = getAccountHealth(repo, connKey);
				if (h === null) continue;
				notifications.push({
					id: connKey,
					providerId: p.id,
					connectionId: c.id,
					label: c.label,
					reason: h.reason,
					at: h.at,
					dismissed: h.dismissed,
				});
			}
		}
		return { notifications };
	});

	app.post("/api/notifications/dismiss", async (request, reply: FastifyReply) => {
		const body = request.body;
		if (!requireJsonBody(reply, body)) return;
		if (typeof body.id !== "string" || body.id === "") {
			return sendError(reply, 400, "INVALID_REQUEST", "id must be a non-empty string");
		}
		const h = getAccountHealth(repo, body.id);
		if (h === null) {
			return sendError(reply, 404, "NOT_FOUND", `Unknown notification "${body.id}"`);
		}
		repo.putSetting(accountDisabledKey(body.id), { ...h, dismissed: true });
		return { ok: true };
	});

	app.post(
		"/api/providers/:pid/connections/:cid/check",
		async (request, reply) => {
			const { pid, cid } = paramsOf(request);
			if (findProvider(repo, pid) === undefined) return notFoundProvider(reply, pid);
			const conn = findConnection(repo, pid, cid ?? "");
			if (conn === undefined) return notFoundConnection(reply, cid);
			if (deps.accountChecker === undefined) {
				return sendError(
					reply,
					503,
					"UNAVAILABLE",
					"account checker is not configured",
				);
			}
			const result = await deps.accountChecker.check(pid, conn.id);
			const h = getAccountHealth(repo, connectionKey(pid, conn.id));
			return {
				result,
				disabled: h === null ? null : { reason: h.reason, at: h.at },
			};
		},
	);
}
