import { isIP } from "node:net";

// Subscription credentials carry their bearer token to whatever base URL the
// account stores, and imported auth files can name their own. Executors and
// importers check those URLs against the vendor's own hosts with this.

// A host rule is an exact hostname, or ".example.com" for the domain and
// every subdomain of it.
export function isTrustedHttpsUrl(raw: string, hosts: readonly string[]): boolean {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return false;
	}
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
	if (url.search !== "" || url.hash !== "" || url.port !== "") return false;
	const host = url.hostname.toLowerCase();
	return hosts.some((rule) =>
		rule.startsWith(".") ? host === rule.slice(1) || host.endsWith(rule) : host === rule,
	);
}

export function requireTrustedHttpsUrl(raw: string, hosts: readonly string[], what: string): string {
	if (!isTrustedHttpsUrl(raw, hosts)) throw new Error(`${what} is not an allowed https host`);
	return raw.trim();
}

function localHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "");
	if (isIP(host) === 6) return host === "::1" || /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
	if (isIP(host) === 4) {
		const [a, b] = host.split(".").map(Number);
		return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
	}
	return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal");
}

// Only explicitly configured local services may receive API keys over HTTP.
// Paths are allowed, but executors append their own paths and query strings.
export function parseProviderBaseUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const raw = value.trim();
	if (!/^https?:\/\/[^/]/i.test(raw) || /[?#\\\s]/.test(raw)) return undefined;
	const url = URL.parse(raw);
	if (!url || url.username || url.password || /^https?:\/\/[^/]*@/i.test(raw)) return undefined;
	if (url.protocol === "http:" && !localHost(url.hostname)) return undefined;
	return url.href.replace(/\/+$/, "");
}
