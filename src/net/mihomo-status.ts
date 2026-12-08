// Reads the nodes view from mihomo's controller: the url-test group's pick
// and each subscription node's last probe delay. Controller JSON is external
// data, so every field is checked before use.
import { NODES_GROUP, PROBE_URL, SUBSCRIPTION_PROVIDER } from "./mihomo-config.ts";

export type ControllerGet = (path: string, timeoutMs?: number) => Promise<unknown>;

export type NodeView = { name: string; type: string; alive: boolean; delayMs: number | null };

export type NodesView = {
	current: string | null;
	nodes: NodeView[];
	// When mihomo last fetched the subscription.
	updatedAt: string | null;
};

const TEST_TIMEOUT_MS = 5_000;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// mihomo records 0 for a failed probe.
function lastDelay(history: unknown): number | null {
	if (!Array.isArray(history)) return null;
	const last: unknown = history.at(-1);
	if (!isObject(last) || typeof last.delay !== "number" || last.delay <= 0) return null;
	return last.delay;
}

function nodeView(raw: unknown): NodeView | null {
	if (!isObject(raw) || typeof raw.name !== "string") return null;
	const probe = isObject(raw.extra) ? raw.extra[PROBE_URL] : undefined;
	const history = isObject(probe) ? probe.history : raw.history;
	return {
		name: raw.name,
		type: typeof raw.type === "string" ? raw.type : "",
		alive: raw.alive === true,
		delayMs: lastDelay(history),
	};
}

export async function readNodes(get: ControllerGet): Promise<NodesView> {
	const [group, provider] = await Promise.all([
		get(`/proxies/${encodeURIComponent(NODES_GROUP)}`),
		get(`/providers/proxies/${encodeURIComponent(SUBSCRIPTION_PROVIDER)}`),
	]);
	const members = isObject(group) && Array.isArray(group.all) ? group.all : [];
	const now = isObject(group) && typeof group.now === "string" ? group.now : null;
	const proxies = isObject(provider) && Array.isArray(provider.proxies) ? provider.proxies : [];
	return {
		// With every node down mihomo reports a placeholder such as COMPATIBLE.
		current: now !== null && members.includes(now) ? now : null,
		nodes: proxies.map(nodeView).filter((n): n is NodeView => n !== null),
		updatedAt: isObject(provider) && typeof provider.updatedAt === "string" ? provider.updatedAt : null,
	};
}

// Probes every node in the group now; the group then re-picks the fastest.
// mihomo answers with an error when every node times out, which is a result,
// not a failure, so only the read that follows can fail.
export async function testNodes(get: ControllerGet): Promise<NodesView> {
	const query = new URLSearchParams({ url: PROBE_URL, timeout: String(TEST_TIMEOUT_MS) });
	await get(`/group/${encodeURIComponent(NODES_GROUP)}/delay?${query}`, TEST_TIMEOUT_MS + 2_000).catch(() => null);
	return readNodes(get);
}
