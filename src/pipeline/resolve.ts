import { DirectError } from "../domain/errors.ts";
import type {
	ClientProtocol,
	Connection,
	ProviderDefinition,
	Route,
	UpstreamProtocol,
} from "../domain/types.ts";
import type { ParsedRoute } from "../domain/route.ts";
import { connectionKey, type Repo } from "../storage/repo.ts";

export type ResolvedRoute = Route & {
	connection: Connection;
	connectionKey: string;
	provider: ProviderDefinition;
	upstreamBaseUrl: string;
};

// Exact-route resolution. The model record lookup order is connection-specific,
// then provider-wide (connectionId null), then the provider default. Unknown
// models pass through untouched.
export function resolveRoute(
	parsed: ParsedRoute,
	clientProtocol: ClientProtocol,
	repo: Repo,
): ResolvedRoute {
	const provider = repo.listProviders().find((p) => p.id === parsed.providerId);
	if (provider === undefined) {
		throw new DirectError(404, "PROVIDER_NOT_FOUND", `Unknown provider "${parsed.providerId}"`, {
			providerId: parsed.providerId,
		});
	}

	const connections = repo.listConnections(provider.id);
	let connection: Connection | undefined;
	if (parsed.connectionId !== null) {
		connection = connections.find((c) => c.id === parsed.connectionId);
		if (connection === undefined) {
			throw new DirectError(
				404,
				"CONNECTION_NOT_FOUND",
				`Unknown connection "${parsed.connectionId}" on provider "${provider.id}"`,
				{ providerId: provider.id, connectionId: parsed.connectionId },
			);
		}
	} else if (connections.length === 0) {
		throw new DirectError(
			404,
			"CONNECTION_NOT_FOUND",
			`Provider "${provider.id}" has no connections`,
			{ providerId: provider.id },
		);
	} else if (connections.length > 1) {
		throw new DirectError(
			409,
			"CONNECTION_REQUIRED",
			`Provider "${provider.id}" has multiple connections; name one with provider@connection/model`,
			{ providerId: provider.id },
		);
	} else {
		connection = connections[0];
	}

	const connKey = connectionKey(provider.id, connection.id);
	const models = repo
		.listModels(provider.id)
		.filter((m) => m.model === parsed.model && m.enabled);
	const record =
		models.find((m) => m.connectionId === connKey) ??
		models.find((m) => m.connectionId === null);

	const upstreamProtocol: UpstreamProtocol =
		record?.upstreamProtocol ?? provider.defaultUpstreamProtocol;
	const upstreamBaseUrl = record?.upstreamBaseUrl ?? provider.baseUrl;

	return {
		providerId: provider.id,
		connectionId: connection.id,
		model: parsed.model,
		clientProtocol,
		upstreamProtocol,
		connection,
		connectionKey: connKey,
		provider,
		upstreamBaseUrl,
	};
}
