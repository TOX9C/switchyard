import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallListItem } from "../../ui/api/types.ts";
import {
	callFromHash,
	clearFacets,
	EMPTY_FILTERS,
	emptyCopy,
	isLongTurn,
	loadLogWindow,
	logsHash,
	matchesLive,
	mergeRows,
	nextSort,
	stepDirection,
	stepSelection,
	timingSplit,
	toQuery,
} from "../../ui/screens/logs-model.ts";

function row(id: string, startedAt: number, extra: Partial<CallListItem> = {}): CallListItem {
	return {
		id, state: "done", startedAt, firstByteAt: null, endedAt: startedAt + 10, client: "cli", clientProtocol: "openai", stream: true,
		provider: "nvidia", model: "m", sessionId: null, accountId: "a1", accountLabel: "A", sticky: null, status: 200, failure: null,
		errorSummary: null, tokens: null, attemptCount: 1, durationMs: 10, ttftMs: null, tps: null, artifactBytes: null, ...extra,
	};
}

test("deep link round-trips the selected call through the hash", () => {
	assert.equal(callFromHash(logsHash("abc 123/x")), "abc 123/x");
	assert.equal(callFromHash("#/logs"), null);
	assert.equal(callFromHash("#/logs?call="), null);
	assert.equal(callFromHash("#/logs?call=xyz"), "xyz");
	assert.equal(logsHash(null), "#/logs");
});

test("arrow keys and j/k step through rows and stop at the ends", () => {
	const ids = ["a", "b", "c"];
	assert.equal(stepDirection("j"), 1);
	assert.equal(stepDirection("ArrowUp"), -1);
	assert.equal(stepDirection("x"), null);
	assert.equal(stepSelection(ids, "a", 1), "b");
	assert.equal(stepSelection(ids, "c", 1), null);
	assert.equal(stepSelection(ids, "a", -1), null);
	assert.equal(stepSelection(ids, "gone", 1), "a");
	assert.equal(stepSelection([], "a", 1), null);
});

test("empty state names the filter that emptied the list", () => {
	assert.equal(emptyCopy({ ...EMPTY_FILTERS, state: "failed" }).title, "No failed calls");
	assert.equal(emptyCopy({ ...EMPTY_FILTERS, state: "running" }).title, "Nothing running");
	assert.equal(emptyCopy({ ...EMPTY_FILTERS, state: "failed", model: "m" }).action, "clear");
	assert.match(emptyCopy({ ...EMPTY_FILTERS, q: "boom" }).title, /boom/);
	assert.equal(emptyCopy(EMPTY_FILTERS).action, "providers");
});

test("clearing facets keeps the state filter and search", () => {
	const f = clearFacets({ state: "failed", provider: "p", model: "m", account: "a", client: "c", q: "x" });
	assert.deepEqual(f, { state: "failed", provider: "", model: "", account: "", client: "", q: "x" });
});

test("query sends only set filters and falls back to time for client-side sorts", () => {
	const q = toQuery({ ...EMPTY_FILTERS, state: "running", model: "m" }, "account", "asc", 100, 50);
	assert.equal(q.state, "running");
	assert.equal(q.model, "m");
	assert.equal(q.provider, undefined);
	assert.equal(q.sort, "time");
	assert.equal(q.order, "desc");
	assert.equal(toQuery(EMPTY_FILTERS, "tps", "asc", 0, 50).sort, "tps");
	assert.equal(toQuery(EMPTY_FILTERS, "tps", "asc", 0, 50).state, undefined);
});

test("live rows show only when they match the facets and no search is set", () => {
	const call = { provider: "nvidia", model: "m", accountId: "a1", client: "cli" };
	assert.equal(matchesLive(EMPTY_FILTERS, call), true);
	assert.equal(matchesLive({ ...EMPTY_FILTERS, state: "failed" }, call), false);
	assert.equal(matchesLive({ ...EMPTY_FILTERS, q: "x" }, call), false);
	assert.equal(matchesLive({ ...EMPTY_FILTERS, model: "other" }, call), false);
});

test("live rows sit above fetched rows without duplicates; client sorts reorder", () => {
	const fetched = [row("f2", 20), row("f1", 10)];
	const live = [row("l1", 30), row("f2", 20), row("l2", 40)];
	assert.deepEqual(mergeRows(live, fetched, "time", "desc").map((r) => r.id), ["l2", "l1", "f2", "f1"]);
	const byAccount = mergeRows([], [row("x", 1, { accountLabel: "B" }), row("y", 2, { accountLabel: "A" })], "account", "asc");
	assert.deepEqual(byAccount.map((r) => r.id), ["y", "x"]);
	const nulls = mergeRows([], [row("n", 1), row("v", 2, { ttftMs: 5 })], "ttft", "desc");
	assert.deepEqual(nulls.map((r) => r.id), ["v", "n"]);
});

test("refresh keeps the older loaded row when a new terminal call shifts the window", async (t) => {
	const first = row("new-terminal", 40);
	const previous = [row("old-head", 30), row("loaded-tail", 20)];
	const all = [first, ...previous, row("not-yet-loaded", 10)];
	t.mock.method(globalThis, "fetch", async (url: string) => {
		const { searchParams } = new URL(url, "http://localhost");
		const offset = Number(searchParams.get("offset"));
		const limit = Number(searchParams.get("limit"));
		return Response.json({ calls: all.slice(offset, offset + limit), total: all.length, facets: { providers: [], models: [], accounts: [], clients: [] } });
	});
	const result = await loadLogWindow({ sort: "time", order: "desc" }, previous.length, new AbortController().signal, 3);
	assert.deepEqual(result.calls.map((r) => r.id), ["new-terminal", "old-head", "loaded-tail"]);
});

test("clicking a header toggles direction, a new column starts ascending except time", () => {
	assert.deepEqual(nextSort({ key: "time", dir: "desc" }, "time"), { key: "time", dir: "asc" });
	assert.deepEqual(nextSort({ key: "time", dir: "desc" }, "model"), { key: "model", dir: "asc" });
	assert.deepEqual(nextSort({ key: "model", dir: "asc" }, "time"), { key: "time", dir: "desc" });
});

test("timing bar splits wait and stream, in-flight calls end at now", () => {
	const s = timingSplit({ startedAt: 0, firstByteAt: 250, endedAt: 1000 }, 5000);
	assert.equal(s.totalMs, 1000);
	assert.equal(s.wait, 0.25);
	assert.equal(s.stream, 0.75);
	const live = timingSplit({ startedAt: 0, firstByteAt: null, endedAt: null }, 400);
	assert.equal(live.totalMs, 400);
	assert.equal(live.wait, 1);
	assert.equal(timingSplit({ startedAt: 10, firstByteAt: null, endedAt: 10 }, 0).totalMs, 0);
});

test("system prompts collapse sooner than other turns", () => {
	assert.equal(isLongTurn("system", "x".repeat(700)), true);
	assert.equal(isLongTurn("user", "x".repeat(700)), false);
	assert.equal(isLongTurn("user", "x".repeat(5000)), true);
	assert.equal(isLongTurn("system", "short"), false);
});
