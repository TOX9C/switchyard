// Reads the nodes view from mihomo's controller: the selector group's pick
// (either the url-test auto group or a manually pinned node) and each
// subscription node's last probe delay. Controller JSON is external data, so
// every field is checked before use.
import { AUTO_NODES_GROUP, NODES_GROUP, PROBE_STATUS, PROBE_URL, SECONDARY_SUBSCRIPTION_PROVIDER, SUBSCRIPTION_PROVIDER } from "./mihomo-config.ts";

export type ControllerGet = (path: string, timeoutMs?: number) => Promise<unknown>;

export class MihomoControllerError extends Error {
	readonly status: number;

	constructor(status: number) {
		super(`mihomo controller HTTP ${status}`);
		this.status = status;
	}
}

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
	return {
		name: raw.name,
		type: typeof raw.type === "string" ? raw.type : "",
		alive: isObject(probe) ? probe.alive === true : raw.alive === true,
		delayMs: isObject(probe) ? lastDelay(probe.history) : null,
	};
}

export async function readNodes(get: ControllerGet): Promise<NodesView> {
	const [group, autoGroup, response] = await Promise.all([
		get(`/proxies/${encodeURIComponent(NODES_GROUP)}`),
		get(`/proxies/${encodeURIComponent(AUTO_NODES_GROUP)}`).catch(() => null),
		get("/providers/proxies"),
	]);
	const members = isObject(group) && Array.isArray(group.all) ? group.all : [];
	const now = isObject(group) && typeof group.now === "string" ? group.now : null;
	const providers = isObject(response) && isObject(response.providers) ? response.providers : {};
	const nodes: NodeView[] = [];
	let updatedAt: string | null = null;
	for (const id of [SUBSCRIPTION_PROVIDER, SECONDARY_SUBSCRIPTION_PROVIDER]) {
		const provider = providers[id];
		if (!isObject(provider)) continue;
		if (typeof provider.updatedAt === "string" && (updatedAt === null || Date.parse(provider.updatedAt) > Date.parse(updatedAt))) updatedAt = provider.updatedAt;
		if (!Array.isArray(provider.proxies)) continue;
		for (const proxy of provider.proxies) {
			const node = nodeView(proxy);
			if (node !== null) nodes.push(node);
		}
	}
	let current: string | null = null;
	if (now === AUTO_NODES_GROUP) {
		const autoMembers = isObject(autoGroup) && Array.isArray(autoGroup.all) ? autoGroup.all : [];
		const autoNow = isObject(autoGroup) && typeof autoGroup.now === "string" ? autoGroup.now : null;
		if (autoNow !== null && autoMembers.includes(autoNow) && nodes.some((node) => node.name === autoNow && node.alive && node.delayMs !== null)) {
			current = autoNow;
		}
	} else if (now !== null && members.includes(now)) {
		// A manually pinned node is active as long as it exists in the subscription;
		// for a legacy single-group url-test mock (no autoGroup), keep the healthy check.
		const exists = autoGroup !== null
			? nodes.some((node) => node.name === now)
			: nodes.some((node) => node.name === now && node.alive && node.delayMs !== null);
		if (exists) current = now;
	}
	return { current, nodes, updatedAt };
}

// Probes every node in the url-test group now; the auto group then re-picks the fastest.
// mihomo answers with an error when every node times out, which is a result,
// not a failure, so only the read that follows can fail.
export async function testNodes(get: ControllerGet): Promise<NodesView> {
	const query = new URLSearchParams({ url: PROBE_URL, timeout: String(TEST_TIMEOUT_MS), expected: PROBE_STATUS });
	try {
		await get(`/group/${encodeURIComponent(AUTO_NODES_GROUP)}/delay?${query}`, TEST_TIMEOUT_MS + 2_000);
	} catch (error) {
		if (!(error instanceof MihomoControllerError) || error.status !== 504) throw error;
	}
	return readNodes(get);
}
