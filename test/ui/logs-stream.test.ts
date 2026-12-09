import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogsHub, type StreamSource } from "../../ui/api/logs-stream.ts";
import type { Call } from "../../ui/api/types.ts";

class FakeSource implements StreamSource {
	readonly listeners = new Map<string, ((event: Event) => void)[]>();
	closed = false;
	addEventListener(type: string, fn: (event: Event) => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
	}
	close(): void {
		this.closed = true;
	}
	signal(type: "open" | "error"): void {
		for (const fn of this.listeners.get(type) ?? []) fn(new Event(type));
	}
	fire(type: string, data: unknown): void {
		for (const fn of this.listeners.get(type) ?? []) fn(new MessageEvent(type, { data: JSON.stringify(data) }));
	}
}

function harness(hidden = false) {
	const sources: FakeSource[] = [];
	let isHidden = hidden;
	let onChange: (() => void) | null = null;
	const hub = createLogsHub({
		open: () => {
			const s = new FakeSource();
			sources.push(s);
			return s;
		},
		isHidden: () => isHidden,
		onVisibilityChange: (fn) => {
			onChange = fn;
			return () => {
				onChange = null;
			};
		},
	});
	const setHidden = (value: boolean) => {
		isHidden = value;
		onChange?.();
	};
	const live = () => sources.filter((s) => !s.closed);
	return { hub, sources, live, setHidden, listening: () => onChange !== null };
}

const call = { id: "c1", state: "streaming" } as Call;

test("subscribers in one tab share a single stream", () => {
	const h = harness();
	const seenA: string[] = [];
	const seenB: string[] = [];
	h.hub.subscribe({ onUpsert: (c) => seenA.push(c.id) });
	h.hub.subscribe({ onUpsert: (c) => seenB.push(c.id) });
	assert.equal(h.sources.length, 1);
	h.sources[0]!.fire("upsert", { type: "upsert", call });
	assert.deepEqual(seenA, ["c1"]);
	assert.deepEqual(seenB, ["c1"]);
});

test("delete events reach every subscriber", () => {
	const h = harness();
	const gone: { ids: string[]; revision: string }[] = [];
	h.hub.subscribe({ onUpsert: () => {}, onDelete: (ids, revision) => gone.push({ ids, revision }) });
	h.sources[0]!.fire("delete", { type: "delete", ids: ["a", "b"], revision: "snapshot-4" });
	assert.deepEqual(gone, [{ ids: ["a", "b"], revision: "snapshot-4" }]);
});

test("the stream closes when the last subscriber leaves", () => {
	const h = harness();
	const offA = h.hub.subscribe({ onUpsert: () => {} });
	const offB = h.hub.subscribe({ onUpsert: () => {} });
	offA();
	assert.equal(h.live().length, 1);
	offB();
	assert.equal(h.live().length, 0);
	assert.equal(h.listening(), false);
});

test("a hidden tab holds no stream and reopens with a resync when shown", () => {
	const h = harness();
	let resyncs = 0;
	h.hub.subscribe({ onUpsert: () => {}, onResync: () => resyncs++ });
	h.sources[0]!.signal("open");
	assert.equal(resyncs, 0, "first open needs no resync");

	h.setHidden(true);
	assert.equal(h.live().length, 0);

	h.setHidden(false);
	assert.equal(h.live().length, 1);
	h.live()[0]!.signal("open");
	assert.equal(resyncs, 1);
});

test("a tab that starts hidden opens the stream only once shown", () => {
	const h = harness(true);
	h.hub.subscribe({ onUpsert: () => {} });
	assert.equal(h.sources.length, 0);
	h.setHidden(false);
	assert.equal(h.live().length, 1);
});

test("a dropped connection reports an error, then resyncs on reconnect", () => {
	const h = harness();
	let errors = 0;
	let resyncs = 0;
	h.hub.subscribe({ onUpsert: () => {}, onError: () => errors++, onResync: () => resyncs++ });
	const s = h.sources[0]!;
	s.signal("open");
	s.signal("error");
	assert.equal(errors, 1);
	s.signal("open");
	assert.equal(resyncs, 1);
});

test("a malformed event is ignored", () => {
	const h = harness();
	const seen: string[] = [];
	h.hub.subscribe({ onUpsert: (c) => seen.push(c.id) });
	for (const fn of h.sources[0]!.listeners.get("upsert") ?? []) fn(new MessageEvent("upsert", { data: "{nope" }));
	assert.deepEqual(seen, []);
});
