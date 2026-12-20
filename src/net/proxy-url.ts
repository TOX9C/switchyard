// Proxy URL validation and credential-safe formatting for per-provider HTTP(S) proxies.

const MAX_PROXY_URL_LENGTH = 2_048;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export type ParsedProxyUrl = {
	href: string;
	origin: string;
	hasAuth: boolean;
};

export function parseProxyUrl(raw: unknown): ParsedProxyUrl | string {
	if (typeof raw !== "string") return "Proxy URL must be a string.";
	const trimmed = raw.trim();
	if (trimmed === "") return "Proxy URL is required.";
	if (trimmed.length > MAX_PROXY_URL_LENGTH) return "Proxy URL is too long.";
	if (CONTROL_CHARS.test(trimmed)) return "Proxy URL must not contain control characters.";

	const parsed = URL.parse(trimmed);
	if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
		return "Proxy URL must start with http:// or https://.";
	}
	if (parsed.hostname === "") return "Proxy URL must include a host.";
	if (parsed.search !== "" || parsed.hash !== "" || (parsed.pathname !== "" && parsed.pathname !== "/")) {
		return "Proxy URL must not include a path, query, or fragment.";
	}

	let decodedUser = "";
	let decodedPass = "";
	try {
		decodedUser = decodeURIComponent(parsed.username);
		decodedPass = decodeURIComponent(parsed.password);
	} catch {
		return "Proxy URL has malformed credentials.";
	}
	if (CONTROL_CHARS.test(decodedUser) || CONTROL_CHARS.test(decodedPass)) {
		return "Proxy URL credentials must not contain control characters.";
	}

	const hasAuth = parsed.username !== "" || parsed.password !== "";
	const auth = hasAuth
		? `${parsed.username}${parsed.password !== "" ? `:${parsed.password}` : ""}@`
		: "";
	const origin = `${parsed.protocol}//${parsed.host}`;
	return {
		href: `${parsed.protocol}//${auth}${parsed.host}`,
		origin,
		hasAuth,
	};
}

export function proxyDisplay(proxyUrl: string): { proxyUrl: string; hasAuth: boolean } {
	const parsed = URL.parse(proxyUrl);
	if (parsed === null) {
		return { proxyUrl: proxyUrl.replace(/\/\/[^/@]*@/, "//"), hasAuth: /\/\/[^/@]*@/.test(proxyUrl) };
	}
	return {
		proxyUrl: `${parsed.protocol}//${parsed.host}`,
		hasAuth: parsed.username !== "" || parsed.password !== "",
	};
}
