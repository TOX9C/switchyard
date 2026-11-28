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
