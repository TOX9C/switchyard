import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountView, CatalogEntry, ProviderView } from "../../ui/api/types.ts";
import {
	accountMatches,
	canGoBack,
	filterCatalog,
	filterModels,
	flowAgain,
	flowBack,
	flowChoose,
	flowDone,
	flowPick,
	flowStart,
	flowSteps,
	hashParam,
	parseKeyLimit,
	providerHealth,
	sortAccounts,
	splitKeys,
	syncModelsMessage,
	targetFromCatalog,
	targetFromProvider,
	withHashParam,
} from "../../ui/screens/providers-model.ts";
import * as providerModel from "../../ui/screens/providers-model.ts";

function entry(over: Partial<CatalogEntry>): CatalogEntry {
	return { id: "x", name: "X", logo: "x", group: "api-key", methods: ["api-key"], description: "", ...over };
}

function provider(over: Partial<ProviderView>): ProviderView {
	return {
		id: "p",
		label: "P",
		enabled: true,
		custom: false,
		oauthCapable: false,
		aliases: [],
		baseUrl: null,
		defaultProtocol: null,
		strategy: "round-robin",
		maxConcurrent: 0,
		egress: { mode: "direct" },
		availableModels: [],
		accounts: { total: 2, enabled: 2, benched: 0, broken: 0 },
		...over,
	};
}

function account(over: Partial<AccountView>): AccountView {
	return {
		id: "a",
		provider: "p",
		label: "",
		priority: 1,
		enabled: true,
		credential: { kind: "api-key", keyTail: "…abcd" },
		bench: null,
		models: [],
		lastUsedAt: null,
		...over,
	};
}

test("catalog entries map to the ways an account can be added", () => {
	assert.deepEqual(targetFromCatalog(entry({ group: "subscription", methods: ["oauth", "token-import"] })).methods, ["browser", "token-import"]);
	assert.deepEqual(targetFromCatalog(entry({ group: "subscription", methods: ["device-code", "token-import"] })).methods, ["device", "token-import"]);
	assert.deepEqual(targetFromCatalog(entry({ methods: ["api-key"], keyUrl: "https://k" })).methods, ["api-keys"]);
	assert.equal(targetFromCatalog(entry({ keyUrl: "https://k" })).keyUrl, "https://k");
	assert.deepEqual(targetFromCatalog(entry({ group: "custom", methods: ["api-key"] })).methods, ["custom"]);
});

test("connected providers keep the connect forms they had", () => {
	assert.deepEqual(targetFromProvider(provider({ id: "antigravity" })).methods, ["browser"]);
	assert.deepEqual(targetFromProvider(provider({ id: "claude-code" })).methods, ["browser", "token-import"]);
	assert.deepEqual(targetFromProvider(provider({ id: "copilot" })).methods, ["device", "token-import"]);
	assert.deepEqual(targetFromProvider(provider({ id: "nvidia" })).methods, ["api-keys"]);
	assert.deepEqual(targetFromProvider(provider({ id: "mine", custom: true })).methods, ["account-key"]);
	assert.equal(targetFromProvider(provider({ id: "nvidia", label: "" })).name, "nvidia");
});

test("the add flow walks pick, method, connect, done and back again", () => {
	const multi = targetFromCatalog(entry({ group: "subscription", methods: ["oauth", "token-import"] }));
	let s = flowStart(null);
	assert.equal(s.step, "pick");
	assert.equal(canGoBack(s), false);
	s = flowPick(s, multi);
	assert.equal(s.step, "method");
	assert.deepEqual(flowSteps(s), ["pick", "method", "connect", "done"]);
	s = flowChoose(s, "token-import");
	assert.equal(s.step, "connect");
	assert.equal(s.method, "token-import");
	const back = flowBack(s);
	assert.equal(back.step, "method");
	assert.equal(back.dir, -1);
	assert.equal(flowBack(back).step, "pick");
	assert.equal(flowBack(back).target, null);
	s = flowDone(s, "Imported");
	assert.equal(s.result, "Imported");
	assert.equal(canGoBack(s), false);
	assert.equal(flowAgain(s).step, "pick");
});

test("a single-method provider skips the method step both ways", () => {
	const one = targetFromCatalog(entry({}));
	const s = flowPick(flowStart(null), one);
	assert.equal(s.step, "connect");
	assert.equal(s.method, "api-keys");
	assert.deepEqual(flowSteps(s), ["pick", "connect", "done"]);
	assert.equal(flowBack(s).step, "pick");
});

test("a flow started on a connected provider never offers the picker", () => {
	const fixedOne = flowStart(targetFromProvider(provider({ id: "nvidia" })));
	assert.equal(fixedOne.step, "connect");
	assert.equal(canGoBack(fixedOne), false);
	assert.deepEqual(flowSteps(fixedOne), ["connect", "done"]);
	const fixedMulti = flowStart(targetFromProvider(provider({ id: "codex" })));
	assert.equal(fixedMulti.step, "method");
	assert.equal(canGoBack(fixedMulti), false);
	const chosen = flowChoose(fixedMulti, "browser");
	assert.equal(flowBack(chosen).step, "method");
	assert.equal(flowAgain(flowDone(chosen, "ok")).step, "method");
});

test("health summary names the worst problem first", () => {
	assert.equal(providerHealth(provider({})).summary, "All 2 healthy");
	assert.equal(providerHealth(provider({ accounts: { total: 1, enabled: 1, benched: 0, broken: 0 } })).summary, "Healthy");
	assert.deepEqual(
		[providerHealth(provider({ accounts: { total: 4, enabled: 4, benched: 2, broken: 1 } }))].map((h) => [h.tone, h.summary, h.healthy]),
		[["bad", "1 need attention", 2]],
	);
	assert.equal(providerHealth(provider({ accounts: { total: 4, enabled: 4, benched: 2, broken: 0 } })).tone, "warn");
	assert.equal(providerHealth(provider({ accounts: { total: 4, enabled: 3, benched: 0, broken: 0 } })).summary, "3 of 4 on");
	assert.equal(providerHealth(provider({ accounts: { total: 0, enabled: 0, benched: 0, broken: 0 } })).summary, "No accounts");
	assert.equal(providerHealth(provider({ enabled: false })).tone, "dim");
});

test("search matches names, ids and credentials", () => {
	const list = [entry({ id: "groq", name: "Groq" }), entry({ id: "openai", name: "OpenAI", description: "GPT models" })];
	assert.deepEqual(filterCatalog(list, " gpt ").map((e) => e.id), ["openai"]);
	assert.equal(filterCatalog(list, "").length, 2);
	assert.equal(accountMatches(account({ label: "Work" }), "wor"), true);
	assert.equal(accountMatches(account({ credential: { kind: "oauth", email: "me@x.io", expiresAt: null } }), "x.io"), true);
	assert.equal(accountMatches(account({}), "abcd"), true);
	assert.equal(accountMatches(account({}), "zzz"), false);
});

test("accounts sort by priority then name; keys split per line", () => {
	const sorted = sortAccounts([account({ id: "b", priority: 2 }), account({ id: "key-10", priority: 1 }), account({ id: "key-2", priority: 1 })]);
	assert.deepEqual(sorted.map((a) => a.id), ["key-2", "key-10", "b"]);
	assert.deepEqual(splitKeys(" a \r\n\n b\n"), ["a", "b"]);
});

test("hash params read and write without disturbing the route", () => {
	assert.equal(hashParam("#/providers?add=1", "add"), "1");
	assert.equal(hashParam("#/providers", "add"), null);
	assert.equal(withHashParam("#/providers?add=1", "add", null), "#/providers");
	assert.equal(withHashParam("#/providers", "p", "nvidia"), "#/providers?p=nvidia");
	assert.equal(withHashParam("#/providers?p=a&add=1", "add", null), "#/providers?p=a");
});

test("filterModels matches every query word against the model id, case-insensitively", () => {
	const models = [
		{ model: "moonshotai/kimi-k3.1-pro", enabled: true },
		{ model: "nvidia/nemotron-3.5-embed-1b", enabled: false },
		{ model: "nvidia/nemotron-3-ultra-550b-a55b", enabled: true },
	];
	assert.deepEqual(filterModels(models, ""), models);
	assert.deepEqual(filterModels(models, "  KIMI "), [models[0]]);
	assert.deepEqual(filterModels(models, "nemotron embed"), [models[1]]);
	assert.deepEqual(filterModels(models, "deepseek"), []);
});

test("syncModelsMessage counts new model IDs without double-counting duplicates", () => {
	const before = [{ model: "a" }, { model: "b" }];
	assert.equal(syncModelsMessage(before, [...before, { model: "c" }, { model: "d" }]), "2 new models added · 4 total");
	assert.equal(syncModelsMessage([{ model: "a" }], [{ model: "a" }, { model: "b" }]), "1 new model added · 2 total");
	assert.equal(syncModelsMessage([{ model: "a" }], [{ model: "a" }, { model: "b" }, { model: "b" }]), "1 new model added · 3 total");
});

test("syncModelsMessage reports catalogs with no additions as up to date", () => {
	const before = [{ model: "a" }, { model: "b" }];
	assert.equal(syncModelsMessage(before, [{ model: "b" }, { model: "a" }]), "Models up to date · 2 total");
	assert.equal(syncModelsMessage(before, [{ model: "b" }]), "Models up to date · 1 total");
	assert.equal(syncModelsMessage([], []), "Models up to date · 0 total");
});

test("the per-key limit box accepts whole numbers from 1 and ignores the rest", () => {
	assert.equal(parseKeyLimit("4"), 4);
	assert.equal(parseKeyLimit(" 12 "), 12);
	for (const bad of ["", "0", "-1", "2.5", "abc", "1000"]) assert.equal(parseKeyLimit(bad), null, bad);
});

test("failed checks mark the provider and exclude an account from healthy only once", () => {
	const check = { status: "credential" as const, at: 123 };
	const failed = account({ check });
	const ok = account({ id: "b", check: { status: "quota", at: 123 } });
	const health = providerHealth(provider({}), [failed, ok]);
	assert.equal(health.summary, "1 failed check");
	assert.equal(health.healthy, 1);
	assert.equal(health.tone, "bad");
	assert.equal(providerHealth(provider({ accounts: { total: 2, enabled: 2, benched: 1, broken: 1 } }),
		[{ ...failed, bench: { reason: "unauthorized", active: true, until: 200 } }, ok]).healthy, 1);
	assert.equal(providerHealth(provider({}), [ok, { ...failed, enabled: false }]).failed, 0);
	assert.equal(providerModel.checkLabel(failed, "credential"), "Check key");
	assert.equal(providerModel.checkLabel(account({ credential: { kind: "oauth", email: null, expiresAt: null } }), "credential"), "Check sign-in");
});

test("Test all checks enabled accounts once with at most three in flight and continues after errors", async () => {
	const accounts = ["a", "b", "off", "c", "d", "e", "f"].map(id => account({ id, enabled: id !== "off" }));
	const gate = Promise.withResolvers<void>();
	const seen: string[] = [];
	const progress: number[] = [];
	let active = 0;
	let peak = 0;
	const result = providerModel.checkAccounts(accounts, async id => {
		seen.push(id);
		peak = Math.max(peak, ++active);
		await gate.promise;
		active--;
		if (id === "b") throw new Error("Account changed");
		return { check: { status: id === "d" ? "credential" : "quota" } };
	}, n => progress.push(n));
	assert.deepEqual(seen, ["a", "b", "c"]);
	gate.resolve();
	assert.deepEqual(await result, new Map([["b", "Account changed"]]));
	assert.equal(peak, 3);
	assert.deepEqual(seen, ["a", "b", "c", "d", "e", "f"]);
	assert.deepEqual(progress, [1, 2, 3, 4, 5, 6]);
});

test("Test all leaves disabled accounts alone even when none are enabled", async () => {
	const errors = await providerModel.checkAccounts([account({ enabled: false })], async () => assert.fail(), () => assert.fail());
	assert.equal(errors.size, 0);
});

test("validateProxyUrlInput and egressSummary validate and format per-provider proxies", () => {
	assert.equal(providerModel.validateProxyUrlInput("http://127.0.0.1:8080"), null);
	assert.equal(providerModel.validateProxyUrlInput("https://user:pass@proxy.example.com:8443"), null);
	assert.notEqual(providerModel.validateProxyUrlInput(""), null);
	assert.notEqual(providerModel.validateProxyUrlInput("socks5://127.0.0.1:1080"), null);
	assert.notEqual(providerModel.validateProxyUrlInput("http://proxy.example.com/path"), null);
	assert.notEqual(providerModel.validateProxyUrlInput("http://proxy.example.com?a=1"), null);

	assert.equal(providerModel.egressSummary({ mode: "direct" }), "Direct");
	assert.equal(providerModel.egressSummary({ mode: "nodes" }), "Subscription nodes");
	assert.equal(
		providerModel.egressSummary({ mode: "proxy", proxyUrl: "http://proxy.example.com:8080", hasAuth: false }),
		"http://proxy.example.com:8080",
	);
	assert.equal(
		providerModel.egressSummary({ mode: "proxy", proxyUrl: "http://proxy.example.com:8080", hasAuth: true }),
		"http://proxy.example.com:8080 (auth saved)",
	);
});
