// Per-provider egress storage: direct (default, no row), Clash subscription
// nodes ({ mode: "nodes" }), or a sealed custom HTTP(S) proxy URL
// ({ mode: "proxy", proxy: "<sealed>" }). Keeps legacy egress.network.nvidia
// synchronized so Settings -> Network and Providers stay consistent.
import type { DatabaseSync } from "node:sqlite";
import type { EgressRoute, EgressRoutes } from "../net/egress.ts";
import { parseProxyUrl, proxyDisplay } from "../net/proxy-url.ts";
import { NVIDIA_PROVIDER_ID } from "../providers/nvidia.ts";
import { withTransaction } from "./db.ts";
import type { SecretBox } from "./secrets.ts";
import { getSetting, putSetting } from "./settings.ts";

export const NETWORK_EGRESS_KEY = "egress.network";
export const PROVIDER_EGRESS_PREFIX = "egress.provider.";

type StoredProviderEgress =
	| { mode: "nodes" }
	| { mode: "proxy"; proxy: string };

type StoredNetworkSettings = {
	subscription: string | null;
	secondarySubscription?: string | null;
	filter: string;
	excludeFilter: string;
	nvidia: boolean;
};

export type ProviderEgressView =
	| { mode: "direct" }
	| { mode: "nodes" }
	| { mode: "proxy"; proxyUrl: string; hasAuth: boolean };

export type ProviderEgressPatch =
	| { mode: "direct" }
	| { mode: "nodes" }
	| { mode: "proxy"; proxyUrl?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseProviderEgressPatch(body: unknown): ProviderEgressPatch | string {
	if (!isRecord(body)) return "egress must be an object";
	const allowed = new Set(["mode", "proxyUrl"]);
	for (const key of Object.keys(body)) {
		if (!allowed.has(key)) return `unknown egress field "${key}"`;
	}
	const mode = body.mode;
	if (mode === "direct" || mode === "nodes") {
		if (body.proxyUrl !== undefined && body.proxyUrl !== null) {
			return `proxyUrl is only allowed when egress mode is "proxy"`;
		}
		return { mode };
	}
	if (mode === "proxy") {
		if (body.proxyUrl === undefined) return { mode: "proxy" };
		const parsed = parseProxyUrl(body.proxyUrl);
		if (typeof parsed === "string") return parsed;
		return { mode: "proxy", proxyUrl: parsed.href };
	}
	return 'egress.mode must be one of "direct", "nodes", or "proxy"';
}

function decodeStoredRoute(raw: unknown, secrets: SecretBox): EgressRoute | null {
	if (!isRecord(raw)) return null;
	if (raw.mode === "nodes") return { kind: "nodes" };
	if (raw.mode === "proxy" && typeof raw.proxy === "string" && raw.proxy !== "") {
		return { kind: "proxy", proxyUrl: secrets.open(raw.proxy) };
	}
	return null;
}

export function routeToView(route: EgressRoute): ProviderEgressView {
	if (route.kind === "direct") return { mode: "direct" };
	if (route.kind === "nodes") return { mode: "nodes" };
	const display = proxyDisplay(route.proxyUrl);
	return { mode: "proxy", proxyUrl: display.proxyUrl, hasAuth: display.hasAuth };
}

export function getProviderEgressRoute(db: DatabaseSync, secrets: SecretBox, provider: string): EgressRoute {
	const stored = getSetting<unknown>(db, `${PROVIDER_EGRESS_PREFIX}${provider}`);
	const decoded = decodeStoredRoute(stored, secrets);
	if (decoded !== null) return decoded;
	if (provider === NVIDIA_PROVIDER_ID) {
		const network = getSetting<StoredNetworkSettings>(db, NETWORK_EGRESS_KEY);
		if (network?.nvidia === true) return { kind: "nodes" };
	}
	return { kind: "direct" };
}

export function getProviderEgressView(db: DatabaseSync, secrets: SecretBox, provider: string): ProviderEgressView {
	return routeToView(getProviderEgressRoute(db, secrets, provider));
}

export function loadAllProviderEgressRoutes(db: DatabaseSync, secrets: SecretBox): Map<string, EgressRoute> {
	const routes = new Map<string, EgressRoute>();
	const rows = db
		.prepare("SELECT key, value FROM settings WHERE key LIKE ?")
		.all(`${PROVIDER_EGRESS_PREFIX}%`) as Array<{ key: string; value: string }>;
	for (const row of rows) {
		const provider = row.key.slice(PROVIDER_EGRESS_PREFIX.length);
		if (provider === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(row.value);
		} catch {
			continue;
		}
		const route = decodeStoredRoute(parsed, secrets);
		if (route !== null) routes.set(provider, route);
	}
	if (!routes.has(NVIDIA_PROVIDER_ID)) {
		const network = getSetting<StoredNetworkSettings>(db, NETWORK_EGRESS_KEY);
		if (network?.nvidia === true) routes.set(NVIDIA_PROVIDER_ID, { kind: "nodes" });
	}
	return routes;
}

// Writes a provider's egress route and returns the resolved EgressRoute (or an
// error string when mode is "proxy" with neither a new nor an existing proxy).
export function saveProviderEgress(
	db: DatabaseSync,
	secrets: SecretBox,
	provider: string,
	patch: ProviderEgressPatch,
	now: number = Date.now(),
): EgressRoute | string {
	const key = `${PROVIDER_EGRESS_PREFIX}${provider}`;
	let resolved: EgressRoute;
	let storedValue: StoredProviderEgress | null;

	if (patch.mode === "direct") {
		resolved = { kind: "direct" };
		storedValue = null;
	} else if (patch.mode === "nodes") {
		resolved = { kind: "nodes" };
		storedValue = { mode: "nodes" };
	} else {
		let proxyUrl = patch.proxyUrl;
		if (proxyUrl === undefined) {
			const existing = getProviderEgressRoute(db, secrets, provider);
			if (existing.kind !== "proxy") return "Proxy URL is required.";
			proxyUrl = existing.proxyUrl;
		}
		resolved = { kind: "proxy", proxyUrl };
		storedValue = { mode: "proxy", proxy: secrets.seal(proxyUrl) };
	}

	withTransaction(db, () => {
		if (storedValue === null) {
			db.prepare("DELETE FROM settings WHERE key = ?").run(key);
		} else {
			putSetting(db, key, storedValue, now);
		}
		if (provider === NVIDIA_PROVIDER_ID) {
			const network = getSetting<StoredNetworkSettings>(db, NETWORK_EGRESS_KEY);
			if (network !== null && network.nvidia !== (resolved.kind === "nodes")) {
				putSetting(db, NETWORK_EGRESS_KEY, { ...network, nvidia: resolved.kind === "nodes" }, now);
			}
		}
	});

	return resolved;
}

export function deleteProviderEgress(db: DatabaseSync, provider: string): void {
	db.prepare("DELETE FROM settings WHERE key = ?").run(`${PROVIDER_EGRESS_PREFIX}${provider}`);
}

export function asReadonlyRoutes(routes: Map<string, EgressRoute>): EgressRoutes {
	return routes;
}
