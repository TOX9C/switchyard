import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountView, CatalogEntry, ProviderView } from "../../ui/api/types.ts";
import {
	accountMatches,
	canGoBack,
	filterCatalog,
	flowAgain,
	flowBack,
	flowChoose,
	flowDone,
	flowPick,
	flowStart,
	flowSteps,
	hashParam,
	providerHealth,
	sortAccounts,
	splitKeys,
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
		availableModels: [],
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

test("account model rows merge synced availability with bench state", () => {
	const view = account({
		availableModels: [{ model: "model/b", enabled: false }, { model: "model/a", enabled: true }],
		models: [
			{ model: "model/c", reason: "quota", until: 100, active: true, lastError: null },
			{ model: "model/a", reason: "transient", until: 50, active: false, lastError: null },
		],
	});
	assert.equal(typeof providerModel.accountModelRows, "function");
	const rows = providerModel.accountModelRows(view);
	assert.deepEqual(rows.map((row) => ({ model: row.model, enabled: row.enabled, synced: row.synced, benched: row.bench?.active ?? null })), [
		{ model: "model/a", enabled: true, synced: true, benched: false },
		{ model: "model/b", enabled: false, synced: true, benched: null },
		{ model: "model/c", enabled: true, synced: false, benched: true },
	]);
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
