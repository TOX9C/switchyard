import assert from "node:assert/strict";
import { test } from "node:test";
import { MihomoControllerError, readNodes, testNodes } from "../../src/net/mihomo-status.ts";

const PROBE = "https://integrate.api.nvidia.com/v1/models";

function controller(responses: Record<string, unknown>) {
	const paths: string[] = [];
	const get = async (path: string): Promise<unknown> => {
		paths.push(path);
		const key = Object.keys(responses).find((k) => path.startsWith(k));
		if (key === undefined) throw new Error(`unexpected ${path}`);
		const value = responses[key];
		if (value instanceof Error) throw value;
		return value;
	};
	return { get, paths };
}

const provider = {
	updatedAt: "2026-12-08T11:04:24+03:00",
	proxies: [
		{ name: "🇺🇸 a", type: "Vless", alive: true, extra: { [PROBE]: { alive: true, history: [{ delay: 900 }, { delay: 310 }] } }, history: [{ delay: 5 }] },
		{ name: "🇺🇸 b", type: "Trojan", alive: false, extra: {}, history: [{ delay: 0 }] },
		{ junk: true },
	],
};

test("reads the group's current node and each node's last probe delay", async () => {
	const { get } = controller({
		"/proxies/switchyard": { now: "🇺🇸 a", all: ["🇺🇸 a", "🇺🇸 b"] },
		"/providers/proxies": { providers: { subscription: provider } },
	});
	assert.deepEqual(await readNodes(get), {
		current: "🇺🇸 a",
		nodes: [
			{ name: "🇺🇸 a", type: "Vless", alive: true, delayMs: 310 },
			{ name: "🇺🇸 b", type: "Trojan", alive: false, delayMs: null },
		],
		updatedAt: "2026-12-08T11:04:24+03:00",
	});
});

test("a placeholder pick with every node down reads as no current node", async () => {
	const { get } = controller({
		"/proxies/switchyard": { now: "COMPATIBLE", all: ["🇺🇸 a"] },
		"/providers/proxies": { providers: { subscription: provider } },
	});
	assert.equal((await readNodes(get)).current, null);
});

test("aggregate health does not admit a node without an NVIDIA probe", async () => {
	const { get } = controller({
		"/proxies/switchyard": { now: "node", all: ["node"] },
		"/providers/proxies": { providers: { subscription: { proxies: [{ name: "node", alive: true, history: [{ delay: 2 }] }] } } },
	});
	assert.equal((await readNodes(get)).current, null);
});

test("testing nodes probes the group and survives an all-timeout answer", async () => {
	const { get, paths } = controller({
		"/group/switchyard/delay": new MihomoControllerError(504),
		"/proxies/switchyard": { now: "🇺🇸 a", all: ["🇺🇸 a"] },
		"/providers/proxies": { providers: { subscription: provider } },
	});
	const view = await testNodes(get);
	assert.equal(view.current, "🇺🇸 a");
	assert.equal(paths[0], `/group/switchyard/delay?url=${encodeURIComponent(PROBE)}&timeout=5000&expected=200%2F401%2F405`);
});
