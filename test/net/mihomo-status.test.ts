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

test("reads the auto group's pick through switchyard selector and each node's last probe delay", async () => {
	const { get } = controller({
		"/proxies/switchyard-auto": { now: "🇺🇸 a", all: ["🇺🇸 a", "🇺🇸 b"] },
		"/proxies/switchyard": { now: "switchyard-auto", all: ["switchyard-auto", "🇺🇸 a", "🇺🇸 b"] },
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

test("reads a manually pinned node directly from the selector group", async () => {
	const { get } = controller({
		"/proxies/switchyard-auto": { now: "🇺🇸 a", all: ["🇺🇸 a", "🇺🇸 b"] },
		"/proxies/switchyard": { now: "🇺🇸 b", all: ["switchyard-auto", "🇺🇸 a", "🇺🇸 b"] },
		"/providers/proxies": { providers: { subscription: provider } },
	});
	assert.equal((await readNodes(get)).current, "🇺🇸 b");
});

test("a placeholder pick with every node down reads as no current node", async () => {
	const { get } = controller({
		"/proxies/switchyard-auto": { now: "COMPATIBLE", all: ["🇺🇸 a"] },
		"/proxies/switchyard": { now: "switchyard-auto", all: ["switchyard-auto", "🇺🇸 a"] },
		"/providers/proxies": { providers: { subscription: provider } },
	});
	assert.equal((await readNodes(get)).current, null);
});

test("aggregate health does not admit a node without an NVIDIA probe in auto mode", async () => {
	const { get } = controller({
		"/proxies/switchyard-auto": { now: "node", all: ["node"] },
		"/proxies/switchyard": { now: "switchyard-auto", all: ["switchyard-auto", "node"] },
		"/providers/proxies": { providers: { subscription: { proxies: [{ name: "node", alive: true, history: [{ delay: 2 }] }] } } },
	});
	assert.equal((await readNodes(get)).current, null);
});

test("testing nodes probes the url-test group and survives an all-timeout answer", async () => {
	const { get, paths } = controller({
		"/group/switchyard-auto/delay": new MihomoControllerError(504),
		"/proxies/switchyard-auto": { now: "🇺🇸 a", all: ["🇺🇸 a"] },
		"/proxies/switchyard": { now: "switchyard-auto", all: ["switchyard-auto", "🇺🇸 a"] },
		"/providers/proxies": { providers: { subscription: provider } },
	});
	const view = await testNodes(get);
	assert.equal(view.current, "🇺🇸 a");
	assert.equal(paths[0], `/group/switchyard-auto/delay?url=${encodeURIComponent(PROBE)}&timeout=5000&expected=200%2F401%2F405`);
});
