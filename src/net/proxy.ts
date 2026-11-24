import { Agent, ProxyAgent, type Dispatcher } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { Connection, ProxyConfig } from "../domain/types.ts";

export type ProxyResolution =
	| { kind: "direct" }
	| { kind: "proxy"; url: string; authorization: string | null };

function parseProxyUrl(raw: string): URL {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		throw new DirectError(400, "INVALID_REQUEST", "Proxy URL is not a valid URL");
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") {
		throw new DirectError(400, "INVALID_REQUEST", `Unsupported proxy protocol "${u.protocol}"`);
	}
	return u;
}

export function validateProxyUrl(url: string): void {
	parseProxyUrl(url);
}

function basic(userinfo: string): string {
	return `Basic ${Buffer.from(userinfo, "utf8").toString("base64")}`;
}

function proxyResolution(
	rawUrl: string,
	credentialRef: string | null,
	readSecret: (ref: string) => string,
): ProxyResolution {
	const u = parseProxyUrl(rawUrl);
	const hasUserinfo = u.username !== "" || u.password !== "";
	let userinfo: string | null = null;
	if (hasUserinfo) {
		try {
			userinfo = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
		} catch {
			throw new DirectError(400, "INVALID_REQUEST", "Proxy credentials are not valid percent-encoding");
		}
	}
	u.username = "";
	u.password = "";
	let authorization: string | null = null;
	if (credentialRef !== null) {
		authorization = basic(readSecret(credentialRef));
	} else if (userinfo !== null) {
		authorization = basic(userinfo);
	}
	return { kind: "proxy", url: u.toString(), authorization };
}

export function resolveProxy(
	conn: Connection,
	global: ProxyConfig | null,
	readSecret: (ref: string) => string,
): ProxyResolution {
	if (conn.proxy === "direct") return { kind: "direct" };
	if (conn.proxy === "inherit") {
		if (global === null) return { kind: "direct" };
		return proxyResolution(global.url, global.credentialRef, readSecret);
	}
	return proxyResolution(conn.proxy, null, readSecret);
}

const agents = new Map<string, ProxyAgent>();

export function dispatcherFor(r: ProxyResolution): Dispatcher | undefined {
	if (r.kind === "direct") return undefined;
	const key = `${r.url}\n${r.authorization ?? ""}`;
	let agent = agents.get(key);
	if (agent === undefined) {
		agent = new ProxyAgent({
			uri: r.url,
			...(r.authorization === null ? {} : { token: r.authorization }),
			headersTimeout: 0,
			bodyTimeout: 0,
		});
		agents.set(key, agent);
	}
	return agent;
}

let directAgent: Agent | undefined;

// Direct (non-proxied) upstream requests must not fall back to undici's global
// dispatcher: its default headers/body timeouts would kill long-lived streams.
// This cached agent disables both, matching the ProxyAgent configuration.
export function directDispatcher(): Dispatcher {
	directAgent ??= new Agent({ headersTimeout: 0, bodyTimeout: 0 });
	return directAgent;
}

export async function closeDispatchers(): Promise<void> {
	const all: Dispatcher[] = [...agents.values()];
	agents.clear();
	const direct = directAgent;
	directAgent = undefined;
	if (direct !== undefined) all.push(direct);
	await Promise.all(all.map((a) => a.close()));
}

export function describeProxy(r: ProxyResolution): string {
	if (r.kind === "direct") return "direct";
	const u = new URL(r.url);
	u.username = "";
	u.password = "";
	return u.toString();
}
