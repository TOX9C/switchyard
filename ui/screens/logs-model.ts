// Pure logic behind the Logs screen and its detail sheet: filters, the
// deep-link hash, keyboard selection, sorting and the timing bar. No DOM.
import type { Call, CallListItem } from "../api/types.ts";
import { listCalls, type LogsPage, type LogsQuery } from "../api/logs.ts";

export type StateFilter = "all" | "running" | "failed";

export type LogsFilters = {
	readonly state: StateFilter;
	readonly provider: string;
	readonly model: string;
	readonly account: string;
	readonly client: string;
	readonly q: string;
};

export const EMPTY_FILTERS: LogsFilters = { state: "all", provider: "", model: "", account: "", client: "", q: "" };

export type FacetKey = "provider" | "model" | "account" | "client";

export function hasFacetFilter(f: LogsFilters): boolean {
	return f.provider !== "" || f.model !== "" || f.account !== "" || f.client !== "";
}

export function clearFacets(f: LogsFilters): LogsFilters {
	return { ...f, provider: "", model: "", account: "", client: "" };
}

export type SortKey = "state" | "time" | "provider" | "model" | "account" | "client" | "tokens" | "tps" | "ttft" | "duration";
export type SortDir = "asc" | "desc";

// The server sorts these; the rest sort client-side over the loaded page.
const SERVER_SORTS: ReadonlySet<SortKey> = new Set<SortKey>(["time", "duration", "tps", "tokens"]);

export function isServerSort(key: SortKey): boolean {
	return SERVER_SORTS.has(key);
}

export function toQuery(f: LogsFilters, key: SortKey, dir: SortDir, offset: number, limit: number): LogsQuery {
	const server = isServerSort(key);
	return {
		state: f.state === "all" ? undefined : f.state,
		provider: f.provider || undefined,
		model: f.model || undefined,
		account: f.account || undefined,
		client: f.client || undefined,
		q: f.q || undefined,
		sort: server ? (key as NonNullable<LogsQuery["sort"]>) : "time",
		order: server ? dir : "desc",
		limit,
		offset,
	};
}

// Re-read a contiguous window rather than appending against a stale offset.
// The API caps each individual read at 500 rows.
export async function loadLogWindow(query: LogsQuery, depth: number, signal: AbortSignal, previousTotal?: number): Promise<LogsPage> {
	const now = Date.now();
	const page = await listCalls({ ...query, offset: 0, limit: Math.min(depth, 500), now }, signal);
	// New matches can push previously loaded rows past the old end of the window.
	const growth = Math.max(0, page.total - (previousTotal ?? page.total));
	const target = Math.min(page.total, depth + growth);
	if (page.calls.length >= target || page.calls.length === 0) return page;
	const calls = new Map(page.calls.map((call) => [call.id, call]));
	let offset = page.calls.length;
	while (offset < target) {
		signal.throwIfAborted();
		const next = await listCalls({ ...query, offset, limit: Math.min(target - offset, 500), now }, signal);
		if (next.calls.length === 0) break;
		for (const call of next.calls) calls.set(call.id, call);
		offset += next.calls.length;
	}
	return { ...page, calls: [...calls.values()] };
}

// Whether an in-flight call from the live stream belongs in the current view.
// Text search runs server-side, so a live row only shows with an empty query.
export function matchesLive(f: LogsFilters, call: Pick<Call, "provider" | "model" | "accountId" | "client">): boolean {
	if (f.state === "failed" || f.q !== "") return false;
	if (f.provider !== "" && call.provider !== f.provider) return false;
	if (f.model !== "" && call.model !== f.model) return false;
	if (f.account !== "" && call.accountId !== f.account) return false;
	if (f.client !== "" && call.client !== f.client) return false;
	return true;
}

function sortValue(row: CallListItem, key: SortKey): string | number | null {
	switch (key) {
		case "state": return row.state;
		case "time": return row.startedAt;
		case "provider": return row.provider;
		case "model": return row.model;
		case "account": return row.accountLabel ?? row.accountId ?? "";
		case "client": return row.client;
		case "tokens": return row.tokens?.total ?? null;
		case "tps": return row.tps;
		case "ttft": return row.ttftMs;
		case "duration": return row.durationMs;
	}
}

// Nulls sink to the bottom in either direction; ties fall back to newest first.
export function compareRows(a: CallListItem, b: CallListItem, key: SortKey, dir: SortDir): number {
	const av = sortValue(a, key);
	const bv = sortValue(b, key);
	if (av === null && bv === null) return b.startedAt - a.startedAt;
	if (av === null) return 1;
	if (bv === null) return -1;
	const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv));
	return cmp !== 0 ? cmp * (dir === "asc" ? 1 : -1) : b.startedAt - a.startedAt;
}

// Live rows (newest first) sit above fetched rows; a client-side sort key
// reorders the merged list.
export function mergeRows(live: readonly CallListItem[], fetched: readonly CallListItem[], key: SortKey, dir: SortDir): CallListItem[] {
	const fetchedIds = new Set(fetched.map((c) => c.id));
	const fresh = live.filter((c) => !fetchedIds.has(c.id)).sort((a, b) => b.startedAt - a.startedAt);
	const merged = [...fresh, ...fetched];
	return isServerSort(key) ? merged : merged.sort((a, b) => compareRows(a, b, key, dir));
}

export function nextSort(current: { key: SortKey; dir: SortDir }, clicked: SortKey): { key: SortKey; dir: SortDir } {
	if (current.key === clicked) return { key: clicked, dir: current.dir === "asc" ? "desc" : "asc" };
	return { key: clicked, dir: clicked === "time" ? "desc" : "asc" };
}

// ---------- deep link: #/logs?call=<id> ----------

export function callFromHash(hash: string): string | null {
	const query = hash.replace(/^#\/?/, "").split("?")[1];
	if (query === undefined) return null;
	const id = new URLSearchParams(query).get("call");
	return id === null || id === "" ? null : id;
}

export function logsHash(callId: string | null): string {
	return callId === null ? "#/logs" : `#/logs?call=${encodeURIComponent(callId)}`;
}

// ---------- keyboard selection ----------

export function stepDirection(key: string): 1 | -1 | null {
	if (key === "ArrowDown" || key === "j") return 1;
	if (key === "ArrowUp" || key === "k") return -1;
	return null;
}

// The neighbour of `current` in `ids`, or null at either end. A selection
// that is not in the list (a deep link to an old call) steps onto the first row.
export function stepSelection(ids: readonly string[], current: string | null, dir: 1 | -1): string | null {
	if (ids.length === 0) return null;
	const i = current === null ? -1 : ids.indexOf(current);
	if (i === -1) return ids[0] ?? null;
	return ids[i + dir] ?? null;
}

// ---------- empty state copy ----------

export type EmptyCopy = { title: string; sub: string; action: "clear" | "all" | "providers" };

export function emptyCopy(f: LogsFilters): EmptyCopy {
	if (f.q !== "") return { title: `No calls match “${f.q}”`, sub: "Search covers call ids, models and error text.", action: "clear" };
	if (hasFacetFilter(f)) return { title: "No calls match these filters", sub: "Try a different provider, model, account or client.", action: "clear" };
	if (f.state === "failed") return { title: "No failed calls", sub: "Calls that fail upstream show up here.", action: "all" };
	if (f.state === "running") return { title: "Nothing running", sub: "Requests in flight appear here live.", action: "all" };
	return { title: "No calls yet", sub: "Requests through /v1 appear here as they arrive.", action: "providers" };
}

// ---------- timing bar ----------

// Fractions of the bar spent waiting for the first byte and streaming after
// it. A call with no first byte is all wait; an in-flight call ends at `now`.
export type TimingSplit = { totalMs: number; waitMs: number; streamMs: number; wait: number; stream: number };

export function timingSplit(c: Pick<Call, "startedAt" | "firstByteAt" | "endedAt">, now: number): TimingSplit {
	const end = Math.max(c.startedAt, c.endedAt ?? now);
	const totalMs = end - c.startedAt;
	const firstByte = c.firstByteAt === null ? end : Math.min(end, Math.max(c.startedAt, c.firstByteAt));
	const waitMs = firstByte - c.startedAt;
	const streamMs = end - firstByte;
	if (totalMs <= 0) return { totalMs: 0, waitMs: 0, streamMs: 0, wait: 0, stream: 0 };
	return { totalMs, waitMs, streamMs, wait: waitMs / totalMs, stream: streamMs / totalMs };
}

// Long turns start collapsed: system and developer prompts sooner, since
// they repeat on every call; any other turn only when it is a wall of text.
export const LONG_PROMPT_CHARS = 600;
export const LONG_TURN_CHARS = 4000;

export function isLongTurn(role: string, text: string): boolean {
	const limit = role === "system" || role === "developer" ? LONG_PROMPT_CHARS : LONG_TURN_CHARS;
	return text.length > limit;
}
