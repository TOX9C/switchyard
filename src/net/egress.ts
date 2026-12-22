import { Agent as HttpAgent, request as httpRequest, type ClientRequestArgs } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";
import type { OAuthFetch } from "../oauth/http.ts";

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

// How one provider's upstream traffic leaves the host: straight out, through
// the subscription nodes mihomo picks from, or through a custom HTTP(S) proxy.
export type EgressRoute =
	| { kind: "direct" }
	| { kind: "nodes" }
	| { kind: "proxy"; proxyUrl: string };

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
	return (url, init) => undiciFetch(url, { ...init, dispatcher, redirect: "error" }).then(adaptResponse);
}

function oauthFetchVia(dispatcher: Dispatcher): OAuthFetch {
	return (url, init) =>
		undiciFetch(url, {
			method: init.method,
			headers: init.headers,
			body: init.body,
			signal: init.signal,
			dispatcher,
			redirect: "error",
		}) as unknown as Promise<Response>;
}

// Inference owns the header and progress-based body deadlines for direct,
// nodes, and custom-proxy egress. Undici's default 300 s body timeout would
// cut long generations before the pipeline's longer idle budget.
//
// Undici also drops an idle connection after 4 s, so a turn that followed a
// short pause paid for a new handshake (0.1-0.25 s direct, 1 s or more through nodes).
// NVIDIA and ChatGPT both reused connections idle for 45 s (2026-12-22).
const DISPATCHER_OPTIONS = { headersTimeout: 0, bodyTimeout: 0, keepAliveTimeout: 40_000 } as const;

const directDispatcher = new Agent(DISPATCHER_OPTIONS);
export const directFetch: UpstreamFetch = fetchVia(directDispatcher);
export const directOAuthFetch: OAuthFetch = oauthFetchVia(directDispatcher);

// HTTP(S) CONNECT agent for libraries built on Node's http.Agent (notably ws).
export function createProxyConnectAgent(proxyUrl: string, tlsTarget = true): HttpAgent {
	const parsed = new URL(proxyUrl);
	const isHttpsProxy = parsed.protocol === "https:";
	const proxyHost = parsed.hostname;
	const proxyPort = parsed.port !== "" ? Number(parsed.port) : isHttpsProxy ? 443 : 80;
	const authHeader = parsed.username !== "" || parsed.password !== ""
		? `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString("base64")}`
		: undefined;

	class ProxyConnectAgent extends HttpAgent {
		override createConnection(
			options: ClientRequestArgs & { servername?: string; rejectUnauthorized?: boolean },
			callback?: (err: Error | null, stream: Duplex) => void,
		): Duplex | null | undefined {
			const done = callback ?? (() => {});
			const rawHost = typeof options.host === "string" && options.host !== ""
				? options.host
				: typeof options.hostname === "string"
					? options.hostname
					: "";
			const targetPort = Number(options.port) || (tlsTarget ? 443 : 80);
			const hostHeader = rawHost.includes(":") ? `[${rawHost}]:${targetPort}` : `${rawHost}:${targetPort}`;
			const headers: Record<string, string> = { Host: hostHeader };
			if (authHeader !== undefined) headers["Proxy-Authorization"] = authHeader;

			const requestFn = isHttpsProxy ? httpsRequest : httpRequest;
			const req = requestFn({
				host: proxyHost,
				port: proxyPort,
				method: "CONNECT",
				path: hostHeader,
				headers,
			});
			let settled = false;
			const fail = (err: Error) => {
				if (settled) return;
				settled = true;
				done(err, undefined as unknown as Duplex);
			};
			req.once("error", fail);
			req.once("connect", (res, socket) => {
				if (settled) {
					socket.destroy();
					return;
				}
				if (res.statusCode !== 200) {
					socket.destroy();
					fail(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode ?? 0}`));
					return;
				}
				settled = true;
				if (!tlsTarget) {
					done(null, socket);
					return;
				}
				const candidate = typeof options.servername === "string" && options.servername !== ""
					? options.servername
					: rawHost;
				const tlsSocket = tlsConnect({
					socket,
					...(isIP(candidate) === 0 ? { servername: candidate } : {}),
					rejectUnauthorized: options.rejectUnauthorized !== false,
				});
				done(null, tlsSocket);
			});
			req.end();
			return null;
		}
	}

	return new ProxyConnectAgent({ keepAlive: false });
}

export type EgressRouterDeps = {
	// Read on every call, so a Settings or Provider change applies without a restart.
	routes(): EgressRoutes;
	nodes(): NodesEndpoint;
	// Told when a request through the nodes got no HTTP response at all.
	onNodesFailure?: () => void;
};

export type EgressRouter = {
	fetchFor(provider: string): UpstreamFetch;
	oauthFetchFor(provider: string): OAuthFetch;
	proxyFor(provider: string): string | null;
};

export function createEgressRouter(deps: EgressRouterDeps): EgressRouter {
	const dispatchers = new Map<string, { upstream: UpstreamFetch; oauth: OAuthFetch }>();
	const viaProxy = (proxyUrl: string) => {
		let entry = dispatchers.get(proxyUrl);
		if (entry === undefined) {
			const agent = new ProxyAgent({ uri: proxyUrl, ...DISPATCHER_OPTIONS });
			entry = { upstream: fetchVia(agent), oauth: oauthFetchVia(agent) };
			dispatchers.set(proxyUrl, entry);
		}
		return entry;
	};
	const proxyFor = (provider: string): string | null => {
		const route = deps.routes().get(provider) ?? DIRECT;
		if (route.kind === "direct") return null;
		if (route.kind === "proxy") return route.proxyUrl;
		const nodes = deps.nodes();
		if (nodes.kind === "unavailable") throw new EgressUnavailableError(nodes.reason);
		return nodes.proxyUrl;
	};
	return {
		proxyFor,
		fetchFor(provider) {
			return async (url, init) => {
				const proxyUrl = proxyFor(provider);
				if (proxyUrl === null) return directFetch(url, init);
				try {
					return await viaProxy(proxyUrl).upstream(url, init);
				} catch (error) {
					if (!init.signal.aborted && deps.routes().get(provider)?.kind === "nodes") deps.onNodesFailure?.();
					throw error;
				}
			};
		},
		oauthFetchFor(provider) {
			return async (url, init) => {
				const proxyUrl = proxyFor(provider);
				return (proxyUrl === null ? directOAuthFetch : viaProxy(proxyUrl).oauth)(url, init);
			};
		},
	};
}
