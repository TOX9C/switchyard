import { test } from "node:test";
import assert from "node:assert/strict";
import { selectKey, type KeyCandidate, type KeySelection } from "../../src/keys/select.ts";
import { credentialKey, type KeyState } from "../../src/storage/repo.ts";
import type { Credential, KeyPolicy } from "../../src/domain/types.ts";

const CONN = "nvidia/work";
const NOW = 1_000_000;

function cred(id: string, priority: number, enabled = true): Credential {
	return {
		id,
		connectionId: CONN,
		label: id,
		credentialRef: `ref-${id}`,
		priority,
		enabled,
	};
}

function keyState(id: string): KeyState {
	return {
		credentialId: credentialKey(CONN, id),
		status: "active",
		consecutiveFailures: 0,
		cooldownUntil: null,
		lastUsedAt: null,
		consecutiveUses: 0,
		backoffLevel: 0,
		requests: 0,
		failures: 0,
		inputTokens: 0,
		outputTokens: 0,
	};
}

function cands(): KeyCandidate[] {
	return [
		{ credential: cred("A", 1), state: keyState("A") },
		{ credential: cred("B", 2), state: keyState("B") },
		{ credential: cred("C", 3), state: keyState("C") },
	];
}

function policy(strategy: KeyPolicy["strategy"], over: Partial<KeyPolicy> = {}): KeyPolicy {
	return { strategy, stickyLimit: 3, cooldownMs: 60_000, retryDelayMs: 0, ...over };
}

function ctx(over: Partial<Parameters<typeof selectKey>[2]> = {}) {
	return { now: NOW, attempted: new Set<string>(), random: () => 0, ...over };
}

function selectedId(sel: KeySelection): string {
	assert.equal(sel.kind, "selected");
	if (sel.kind !== "selected") throw new Error("unreachable");
	return sel.credentialId;
}

const keyA = credentialKey(CONN, "A");
const keyB = credentialKey(CONN, "B");
const keyC = credentialKey(CONN, "C");

test("fill-first picks lowest priority", () => {
	const cs = cands();
	assert.equal(selectedId(selectKey(cs, policy("fill-first"), ctx())), keyA);

	cs[0]!.state = { ...cs[0]!.state, cooldownUntil: NOW + 60_000 };
	assert.equal(selectedId(selectKey(cs, policy("fill-first"), ctx())), keyB);
});

test("priority behaves like fill-first", () => {
	const cs = cands();
	assert.equal(selectedId(selectKey(cs, policy("priority"), ctx())), keyA);

	cs[0]!.state = { ...cs[0]!.state, cooldownUntil: NOW + 60_000 };
	assert.equal(selectedId(selectKey(cs, policy("priority"), ctx())), keyB);
});

test("least-used prefers never-used then oldest", () => {
	const cs = cands();
	cs[0]!.state = { ...cs[0]!.state, lastUsedAt: 10 };
	cs[1]!.state = { ...cs[1]!.state, lastUsedAt: 5 };
	assert.equal(selectedId(selectKey(cs, policy("least-used"), ctx())), keyC);

	cs[2]!.state = { ...cs[2]!.state, lastUsedAt: 20 };
	assert.equal(selectedId(selectKey(cs, policy("least-used"), ctx())), keyB);

	cs[1]!.state = { ...cs[1]!.state, backoffLevel: 1 };
	assert.equal(selectedId(selectKey(cs, policy("least-used"), ctx())), keyA);
});

test("round-robin sticks for stickyLimit then rotates", () => {
	const cs = cands();
	const p = policy("round-robin", { stickyLimit: 3 });
	const picks: string[] = [];
	for (let i = 0; i < 6; i++) {
		const sel = selectKey(cs, p, {
			now: NOW + i,
			attempted: new Set<string>(),
			random: () => 0,
		});
		const id = selectedId(sel);
		picks.push(id);
		const idx = cs.findIndex(
			(c) => credentialKey(c.credential.connectionId, c.credential.id) === id,
		);
		if (sel.kind === "selected") cs[idx]!.state = sel.next;
	}
	assert.deepEqual(picks, [keyA, keyA, keyA, keyB, keyB, keyB]);
});

test("round-robin inside a retry uses least-used", () => {
	const cs = cands();
	const sel = selectKey(
		cs,
		policy("round-robin"),
		ctx({ attempted: new Set([keyA]) }),
	);
	const id = selectedId(sel);
	assert.notEqual(id, keyA);
	assert.equal(id, keyB);
});

test("random uses injected source", () => {
	const sel = selectKey(cands(), policy("random"), ctx({ random: () => 0.99 }));
	assert.equal(selectedId(sel), keyC);
});

test("attempted keys are never reselected", () => {
	const sel = selectKey(
		cands(),
		policy("fill-first"),
		ctx({ attempted: new Set([keyA, keyB, keyC]) }),
	);
	assert.equal(sel.kind, "unavailable");
	if (sel.kind !== "unavailable") return;
	assert.deepEqual(sel.reasons, {
		[keyA]: "attempted",
		[keyB]: "attempted",
		[keyC]: "attempted",
	});
	assert.equal(sel.retryAfterMs, null);
});

test("unavailable reports earliest cooldown", () => {
	const cs = cands();
	cs[0]!.state = { ...cs[0]!.state, cooldownUntil: NOW + 5000 };
	cs[1]!.state = { ...cs[1]!.state, cooldownUntil: NOW + 2000 };
	cs[2]!.state = { ...cs[2]!.state, status: "invalid" };
	const sel = selectKey(cs, policy("fill-first"), ctx());
	assert.equal(sel.kind, "unavailable");
	if (sel.kind !== "unavailable") return;
	assert.equal(sel.retryAfterMs, 2000);
	assert.deepEqual(sel.reasons, {
		[keyA]: "cooling",
		[keyB]: "cooling",
		[keyC]: "invalid",
	});
});

test("disabled and invalid are skipped", () => {
	const cs = cands();
	cs[0]!.credential = { ...cs[0]!.credential, enabled: false };
	cs[1]!.state = { ...cs[1]!.state, status: "invalid" };
	assert.equal(selectedId(selectKey(cs, policy("fill-first"), ctx())), keyC);

	cs[2]!.credential = { ...cs[2]!.credential, enabled: false };
	const sel = selectKey(cs, policy("fill-first"), ctx());
	assert.equal(sel.kind, "unavailable");
});
