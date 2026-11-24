import { Agent, ProxyAgent, type Dispatcher } from "undici";
import { DirectError } from "../domain/errors.ts";
import type { Connection, ProxyConfig } from "../domain/types.ts";
import { connectionKey, type Repo } from "../storage/repo.ts";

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

// Validates an http(s) proxy URL and splits it into a credential-free URL and
// the percent-decoded "user:password" userinfo (null when absent). Sealing
// callers store the userinfo separately so plaintext never reaches disk.
export function splitProxyUserinfo(rawUrl: string): { url: string; userinfo: string | null } {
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
	return { url: u.toString(), userinfo };
}

function basic(userinfo: string): string {
	return `Basic ${Buffer.from(userinfo, "utf8").toString("base64")}`;
}

function proxyResolution(
	rawUrl: string,
	credentialRef: string | null,
	readSecret: (ref: string) => string,
): ProxyResolution {
	const { url, userinfo } = splitProxyUserinfo(rawUrl);
	let authorization: string | null = null;
	if (credentialRef !== null) {
		authorization = basic(readSecret(credentialRef));
	} else if (userinfo !== null) {
		authorization = basic(userinfo);
	}
	return { kind: "proxy", url, authorization };
}

export function resolveProxy(
	conn: Connection,
	global: ProxyConfig | null,
	readSecret: (ref: string) => string,
	connectionRef?: (c: Connection) => string | null,
): ProxyResolution {
	if (conn.proxy === "direct") return { kind: "direct" };
	if (conn.proxy === "inherit") {
		if (global === null) return { kind: "direct" };
		return proxyResolution(global.url, global.credentialRef, readSecret);
	}
	return proxyResolution(conn.proxy, connectionRef?.(conn) ?? null, readSecret);
}

// Settings keys for proxy credentials sealed through Repo.putSealedSetting.
export const GLOBAL_PROXY_SETTING = "proxy.global";
export const GLOBAL_PROXY_CRED = "proxy.cred.global";

export function connectionProxyCredRef(providerId: string, connectionId: string): string {
	return `proxy.cred.conn.${connectionKey(providerId, connectionId)}`;
}

// resolveProxy wired to the repo's sealed settings: global proxy under
// "proxy.global", per-connection userinfo under "proxy.cred.conn.<provider>/<id>".
export function resolveRepoProxy(repo: Repo, conn: Connection): ProxyResolution {
	return resolveProxy(
		conn,
		repo.getSetting<ProxyConfig>(GLOBAL_PROXY_SETTING),
		(ref) => {
			const v = repo.readSealedSetting(ref);
			if (v === null) throw new Error(`No sealed proxy credential for ${ref}`);
			return v;
		},
		(c) => {
			const ref = connectionProxyCredRef(c.providerId, c.id);
			return repo.readSealedSetting(ref) === null ? null : ref;
		},
	);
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
