import { DirectError } from "../domain/errors.ts";
import type {
	ClientProtocol,
	Connection,
	ProviderDefinition,
	Route,
	UpstreamProtocol,
} from "../domain/types.ts";
import type { ParsedRoute } from "../domain/route.ts";
import { connectionKey, credentialKey, type Repo } from "../storage/repo.ts";
import { orderPool } from "../routing/pool.ts";
import type { AffinityStore } from "../routing/affinity.ts";
import { getAccountHealth } from "../accounts/health.ts";
import { isExhausted, nextResetFor } from "../quota/store.ts";
import type { QuotaSnapshot } from "../quota/types.ts";

export type ResolvedRoute = Route & {
	connection: Connection;
	connectionKey: string;
	provider: ProviderDefinition;
	upstreamBaseUrl: string;
	pool: Connection[];
	affinityKey: string | null;
};

export const PROVIDER_ALIASES: Readonly<Record<string, string>> = { agy: "antigravity" };

// Per-connection upstream lookup: connection-specific model record, then
// provider-wide (connectionId null), then the provider default. Unknown
// models pass through untouched.
export function upstreamForConnection(
	repo: Repo,
	provider: ProviderDefinition,
	connection: Connection,
	model: string,
): { upstreamProtocol: UpstreamProtocol; upstreamBaseUrl: string } {
	const connKey = connectionKey(provider.id, connection.id);
	const models = repo
		.listModels(provider.id)
		.filter((m) => m.model === model && m.enabled);
	const record =
		models.find((m) => m.connectionId === connKey) ??
		models.find((m) => m.connectionId === null);
	return {
		upstreamProtocol: record?.upstreamProtocol ?? provider.defaultUpstreamProtocol,
		upstreamBaseUrl: record?.upstreamBaseUrl ?? provider.baseUrl,
	};
}

// A pooled connection can serve the model unless its own refreshed model list
// leaves the model out (or disables it). A provider-wide enabled record makes
// every connection eligible; a connection with no list of its own is unknown
// and stays eligible. Connections whose credentials are all disabled cannot
// serve anything.
function canServe(repo: Repo, provider: ProviderDefinition, conn: Connection, model: string): boolean {
	const connKey = connectionKey(provider.id, conn.id);
	if (getAccountHealth(repo, connKey) !== null) return false;
	const creds = repo.listCredentials(connKey);
	if (creds.length > 0 && creds.every((c) => !c.enabled)) return false;
	const all = repo.listModels(provider.id);
	const own = all.filter((m) => m.connectionId === connKey);
	const ownRecord = own.find((m) => m.model === model);
	if (ownRecord !== undefined) return ownRecord.enabled;
	if (all.some((m) => m.connectionId === null && m.model === model && m.enabled)) return true;
	return own.length === 0;
}

function lastUsedAt(repo: Repo, providerId: string, conn: Connection): number | null {
	const connKey = connectionKey(providerId, conn.id);
	let max: number | null = null;
	for (const cred of repo.listCredentials(connKey)) {
		const lu = repo.getKeyState(credentialKey(connKey, cred.id)).lastUsedAt;
		if (lu !== null && (max === null || lu > max)) max = lu;
	}
	return max;
}

// Exact-route resolution with account pooling. `pool` lists the connections
// to try in order; `connection`/`connectionKey`/`upstreamProtocol`/
// `upstreamBaseUrl` describe pool[0]. `affinityKey` binds a conversation to
// one account for the affinity TTL when a session key is available.
export function resolveRoute(
	parsed: ParsedRoute,
	clientProtocol: ClientProtocol,
	repo: Repo,
	opts?: {
		sessionKey: string | null;
		affinity: AffinityStore;
		quota?: { get(connKey: string): QuotaSnapshot | null };
		now?: number;
		// How new conversations pick an account: soonest quota reset first,
		// or least recently used.
		accountOrder?: "soonest-reset" | "least-recent";
		// Off: quota data still orders by reset, but exhausted accounts are
		// not pushed back.
		quotaAwareRouting?: boolean;
	},
): ResolvedRoute {
	const providerId = PROVIDER_ALIASES[parsed.providerId] ?? parsed.providerId;
	const provider = repo.listProviders().find((p) => p.id === providerId);
	if (provider === undefined) {
		throw new DirectError(404, "PROVIDER_NOT_FOUND", `Unknown provider "${providerId}"`, {
			providerId,
		});
	}

	const connections = repo.listConnections(provider.id);
	let candidates: Connection[];
	if (parsed.connectionId !== null) {
		const connection = connections.find((c) => c.id === parsed.connectionId);
		if (connection === undefined) {
			throw new DirectError(
				404,
				"CONNECTION_NOT_FOUND",
				`Unknown connection "${parsed.connectionId}" on provider "${provider.id}"`,
				{ providerId: provider.id, connectionId: parsed.connectionId },
			);
		}
		const health = getAccountHealth(
			repo,
			connectionKey(provider.id, connection.id),
		);
		if (health !== null) {
			throw new DirectError(
				503,
				"ACCOUNT_DISABLED",
				`${provider.id}@${connection.id} is disabled: ${health.reason}`,
				{ providerId: provider.id, connectionId: connection.id },
			);
		}
		candidates = [connection];
	} else if (connections.length === 0) {
		throw new DirectError(
			404,
			"CONNECTION_NOT_FOUND",
			`Provider "${provider.id}" has no connections`,
			{ providerId: provider.id },
		);
	} else {
		candidates = connections.filter((c) => canServe(repo, provider, c, parsed.model));
		if (candidates.length === 0) {
			const allDisabled = connections.every(
				(c) =>
					getAccountHealth(repo, connectionKey(provider.id, c.id)) !== null,
			);
			if (allDisabled) {
				throw new DirectError(
					503,
					"ACCOUNT_DISABLED",
					`Provider "${provider.id}": all accounts are disabled`,
					{ providerId: provider.id, model: parsed.model },
				);
			}
			throw new DirectError(
				404,
				"CONNECTION_NOT_FOUND",
				`Provider "${provider.id}" has no connection that can serve model "${parsed.model}"`,
				{ providerId: provider.id, model: parsed.model },
			);
		}
	}

	const sessionKey = opts?.sessionKey ?? null;
	const affinityKey =
		sessionKey === null || candidates.length < 2 ? null : `${provider.id}:${sessionKey}`;
	const boundId = affinityKey === null ? null : (opts?.affinity.get(affinityKey) ?? null);
	const now = opts?.now ?? Date.now();
	const quota = opts?.quota;
	const pool = orderPool(candidates, {
		boundId,
		lastUsedAt: (c) => lastUsedAt(repo, provider.id, c),
		resetAt:
			quota === undefined || opts?.accountOrder !== "soonest-reset"
				? undefined
				: (c) => nextResetFor(quota.get(connectionKey(provider.id, c.id)), parsed.model, now),
		exhausted:
			quota === undefined || opts?.quotaAwareRouting === false
				? undefined
				: (c) =>
						isExhausted(
							quota.get(connectionKey(provider.id, c.id)),
							parsed.model,
							now,
						),
	});
	const connection = pool[0]!;
	const up = upstreamForConnection(repo, provider, connection, parsed.model);
	const connKey = connectionKey(provider.id, connection.id);

	return {
		providerId: provider.id,
		connectionId: connection.id,
		model: parsed.model,
		clientProtocol,
		upstreamProtocol: up.upstreamProtocol,
		connection,
		connectionKey: connKey,
		provider,
		upstreamBaseUrl: up.upstreamBaseUrl,
		pool,
		affinityKey,
	};
}
