import type { SQLOutputValue, SQLInputValue } from "node:sqlite";
import {
	DEFAULT_KEY_POLICY,
	type Connection,
	type Credential,
	type KeyPolicy,
	type ProviderDefinition,
	type ProviderModel,
} from "../domain/types.ts";

export type Row = Record<string, SQLOutputValue>;

export const USAGE_COLUMNS =
	"requests, input_tokens, output_tokens, cached_input_tokens, reasoning_tokens, unknown_token_requests";

export const USAGE_SUMS = USAGE_COLUMNS.split(", ")
	.map((c) => `SUM(${c}) AS ${c}`)
	.join(", ");

export function num(v: SQLOutputValue | undefined): number {
	return typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : 0;
}

export function str(v: SQLOutputValue | undefined): string {
	return v === null || v === undefined ? "" : String(v);
}

export function strOrNull(v: SQLOutputValue | undefined): string | null {
	return v === null || v === undefined ? null : String(v);
}

export function numOrNull(v: SQLOutputValue | undefined): number | null {
	return v === null || v === undefined ? null : num(v);
}

export function parseKeyPolicy(raw: SQLOutputValue | undefined): KeyPolicy {
	if (raw === null || raw === undefined) return DEFAULT_KEY_POLICY;
	try {
		return { ...DEFAULT_KEY_POLICY, ...(JSON.parse(String(raw)) as Partial<KeyPolicy>) };
	} catch {
		return DEFAULT_KEY_POLICY;
	}
}

export function providerFrom(r: Row): ProviderDefinition {
	return {
		id: str(r.id),
		name: str(r.name),
		kind: str(r.kind) as ProviderDefinition["kind"],
		baseUrl: str(r.base_url),
		defaultUpstreamProtocol: str(
			r.default_upstream_protocol,
		) as ProviderDefinition["defaultUpstreamProtocol"],
	};
}

export function connectionFrom(r: Row): Connection {
	return {
		id: str(r.connection_id),
		providerId: str(r.provider_id),
		label: str(r.label),
		keyPolicy: parseKeyPolicy(r.key_policy),
		proxy: str(r.proxy),
	};
}

export function credentialFrom(r: Row): Credential {
	return {
		id: str(r.id),
		connectionId: str(r.connection_id),
		label: str(r.label),
		credentialRef: str(r.credential_ref),
		priority: num(r.priority),
		enabled: num(r.enabled) === 1,
	};
}

export function modelFrom(r: Row): ProviderModel {
	const connectionKey = str(r.connection_key);
	return {
		providerId: str(r.provider_id),
		connectionId: connectionKey === "" ? null : connectionKey,
		model: str(r.model),
		upstreamProtocol: strOrNull(r.upstream_protocol) as ProviderModel["upstreamProtocol"],
		upstreamBaseUrl: strOrNull(r.upstream_base_url),
		source: str(r.source) as ProviderModel["source"],
		enabled: num(r.enabled) === 1,
	};
}

export function usageTotalsFrom(rows: Row[]): {
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningTokens: number;
	unknownTokenRequests: number;
} {
	const t = {
		requests: 0,
		inputTokens: 0,
		outputTokens: 0,
		cachedInputTokens: 0,
		reasoningTokens: 0,
		unknownTokenRequests: 0,
	};
	for (const r of rows) {
		t.requests += num(r.requests);
		t.inputTokens += num(r.input_tokens);
		t.outputTokens += num(r.output_tokens);
		t.cachedInputTokens += num(r.cached_input_tokens);
		t.reasoningTokens += num(r.reasoning_tokens);
		t.unknownTokenRequests += num(r.unknown_token_requests);
	}
	return t;
}

export function rangeClause(range: { fromDay: string; toDay: string } | "all"): {
	where: string;
	params: SQLInputValue[];
} {
	if (range === "all") return { where: "", params: [] };
	return { where: "WHERE day >= ? AND day <= ?", params: [range.fromDay, range.toDay] };
}
