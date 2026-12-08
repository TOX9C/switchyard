import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

export type UpstreamFetchInit = {
	method: "GET" | "POST";
	headers: Record<string, string>;
	body?: string;
	signal: AbortSignal;
};

// The slice of a fetch Response executors need. Stubs in tests only have to
// provide these members.
export type UpstreamFetchResponse = {
	status: number;
	headers: Headers;
	body: ReadableStream<Uint8Array> | null;
	text(): Promise<string>;
};

export type UpstreamFetch = (url: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse>;

// How one provider's upstream traffic leaves the host: straight out, or
// through the subscription nodes mihomo picks from.
export type EgressRoute = { kind: "direct" } | { kind: "nodes" };

// Provider id -> route. A provider missing from the table goes direct.
export type EgressRoutes = ReadonlyMap<string, EgressRoute>;

// Where "nodes" traffic goes right now: mihomo's local mixed port, or the
// reason it cannot be used.
export type NodesEndpoint = { kind: "ready"; proxyUrl: string } | { kind: "unavailable"; reason: string };

export const DIRECT: EgressRoute = { kind: "direct" };

// Thrown instead of falling back to a direct connection when a provider is
// routed through nodes that are not running.
export class EgressUnavailableError extends Error {
	constructor(reason: string) {
		super(`egress nodes unavailable: ${reason}`);
		this.name = "EgressUnavailableError";
	}
}

function adaptResponse(res: Awaited<ReturnType<typeof undiciFetch>>): UpstreamFetchResponse {
	return {
		status: res.status,
		headers: res.headers as unknown as Headers,
		body: (res.body ?? null) as ReadableStream<Uint8Array> | null,
		text: () => res.text(),
	};
}

function fetchVia(dispatcher: Dispatcher): UpstreamFetch {
	return (url, init) => undiciFetch(url, { ...init, dispatcher }).then(adaptResponse);
}

// Every dispatcher drops undici's default 300 s header/body timeouts: the
// pipeline owns both (first-byte timeout, stream idle timeout), and a hidden
// 300 s body timeout would cut NVIDIA tool calls that are still generating.
const NO_TIMEOUTS = { headersTimeout: 0, bodyTimeout: 0 } as const;

export const directFetch: UpstreamFetch = fetchVia(new Agent(NO_TIMEOUTS));

export type EgressRouterDeps = {
	// Read on every call, so a Settings change applies without a restart.
	routes(): EgressRoutes;
	nodes(): NodesEndpoint;
};

export type EgressRouter = {
	fetchFor(provider: string): UpstreamFetch;
	proxyFor(provider: string): string | null;
};

export function createEgressRouter(deps: EgressRouterDeps): EgressRouter {
	const proxied = new Map<string, UpstreamFetch>();
	const viaProxy = (proxyUrl: string): UpstreamFetch => {
		let fetchFn = proxied.get(proxyUrl);
		if (fetchFn === undefined) {
			fetchFn = fetchVia(new ProxyAgent({ uri: proxyUrl, ...NO_TIMEOUTS }));
			proxied.set(proxyUrl, fetchFn);
		}
		return fetchFn;
	};
	const proxyFor = (provider: string): string | null => {
		if ((deps.routes().get(provider) ?? DIRECT).kind === "direct") return null;
		const nodes = deps.nodes();
		if (nodes.kind === "unavailable") throw new EgressUnavailableError(nodes.reason);
		return nodes.proxyUrl;
	};
	return {
		proxyFor,
		fetchFor(provider) {
			return async (url, init) => {
				const proxyUrl = proxyFor(provider);
				return (proxyUrl === null ? directFetch : viaProxy(proxyUrl))(url, init);
			};
		},
	};
}
