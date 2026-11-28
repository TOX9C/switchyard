import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

export const UPSTREAM_PROXY_ENV = "SWITCHYARD_UPSTREAM_PROXY";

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

function adaptResponse(res: Awaited<ReturnType<typeof undiciFetch>>): UpstreamFetchResponse {
	return {
		status: res.status,
		headers: res.headers as unknown as Headers,
		body: (res.body ?? null) as ReadableStream<Uint8Array> | null,
		text: () => res.text(),
	};
}

const agents = new Map<string, ProxyAgent>();

export function upstreamDispatcher(env: NodeJS.ProcessEnv = process.env): Dispatcher | undefined {
	const proxyUrl = env[UPSTREAM_PROXY_ENV]?.trim();
	if (proxyUrl === undefined || proxyUrl === "") return undefined;
	let agent = agents.get(proxyUrl);
	if (agent === undefined) {
		agent = new ProxyAgent({ uri: proxyUrl, headersTimeout: 0, bodyTimeout: 0 });
		agents.set(proxyUrl, agent);
	}
	return agent;
}

// Direct connections drop undici's default 300 s header/body timeouts: the
// pipeline owns both (first-byte timeout, stream idle timeout), and a hidden
// 300 s body timeout would cut NVIDIA tool calls that are still generating.
const directAgent = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

// Fetch used for every upstream call. SWITCHYARD_UPSTREAM_PROXY routes all of
// it through one undici ProxyAgent; unset means a direct connection.
export function upstreamFetch(env: NodeJS.ProcessEnv = process.env): UpstreamFetch {
	const dispatcher = upstreamDispatcher(env) ?? directAgent;
	return (url, init) =>
		undiciFetch(url, { ...init, dispatcher }).then(adaptResponse);
}
