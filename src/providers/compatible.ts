import { fetch } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { ProviderAdapter } from "./adapter.ts";
import { createGenericAdapter } from "./adapter.ts";

// Adapter for user-configured compatible providers (amd and any custom node).
// Request translation and auth headers come from the generic adapter, keyed by
// the route's upstream protocol. listModels probes GET {base}/models.
export function createCompatibleAdapter(): ProviderAdapter {
	const inner = createGenericAdapter();
	return {
		prepareRequest: (a) => inner.prepareRequest(a),
		async listModels(a) {
			const base = a.baseUrl.replace(/\/+$/, "");
			const headers: Record<string, string> = {};
			if (a.provider.kind === "anthropic-compatible") {
				headers["x-api-key"] = a.secret();
				headers["anthropic-version"] = "2023-06-01";
			} else {
				headers["authorization"] = `Bearer ${a.secret()}`;
			}
			const res = await fetch(`${base}/models`, {
				headers,
				dispatcher: a.dispatcher,
				signal: a.signal,
			});
			if (!res.ok) {
				throw new DirectError(
					res.status,
					"UPSTREAM_ERROR",
					`${a.provider.id}: model listing failed with ${res.status}`,
					{ providerId: a.provider.id, upstreamStatus: res.status },
				);
			}
			const json = (await res.json()) as { data?: { id?: unknown }[] };
			return (json.data ?? [])
				.map((m) => m.id)
				.filter((id): id is string => typeof id === "string");
		},
	};
}
