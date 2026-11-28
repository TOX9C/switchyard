import assert from "node:assert/strict";
import { test } from "node:test";
import {
	checkField,
	editDraft,
	formatValue,
	pendingChanges,
	RETENTION_FIELDS,
	ROUTING_FIELDS,
	strategyField,
	type IntSpec,
} from "../../ui/screens/settings-model.ts";

const FIELDS = [...ROUTING_FIELDS, ...RETENTION_FIELDS, strategyField("nvidia", "NVIDIA NIM")];
const STORED = {
	"routing.firstByteTimeoutMs": 300_000,
	"routing.rebindOn": "any",
	"logs.retentionDays": 7,
	"routing.strategy.nvidia": "round-robin",
};

const timeout = ROUTING_FIELDS[0] as IntSpec;

test("integer fields accept whole numbers inside the server's range", () => {
	assert.deepEqual(checkField(timeout, " 30000 "), { ok: true, value: 30_000 });
	assert.equal(checkField(timeout, "").ok, false);
	assert.equal(checkField(timeout, "1.5").ok, false);
	assert.equal(checkField(timeout, "abc").ok, false);
	const low = checkField(timeout, "999");
	assert.equal(low.ok, false);
	assert.match(low.ok ? "" : low.error, /1,000 to 600,000 ms/);
	assert.equal(checkField(timeout, "600001").ok, false);
});

test("choice fields accept only listed values", () => {
	const rebind = ROUTING_FIELDS[2];
	assert.ok(rebind !== undefined);
	assert.deepEqual(checkField(rebind, "quota"), { ok: true, value: "quota" });
	assert.equal(checkField(rebind, "sometimes").ok, false);
});

test("values echo in readable units", () => {
	const bytes = RETENTION_FIELDS.find((f) => f.key === "logs.retentionBytes") as IntSpec;
	const days = RETENTION_FIELDS[0] as IntSpec;
	assert.equal(formatValue(timeout, 300_000), "5m 00s");
	assert.equal(formatValue(bytes, 2 * 1024 ** 3), "2.0 GB");
	assert.equal(formatValue(bytes, 0), "no cap");
	assert.equal(formatValue(days, 1), "1 day");
	assert.equal(formatValue(days, 30), "30 days");
});

test("typing a value back to the stored one clears the change", () => {
	let draft = editDraft({}, "logs.retentionDays", "14", 7);
	assert.deepEqual(draft, { "logs.retentionDays": "14" });
	draft = editDraft(draft, "logs.retentionDays", "7", 7);
	assert.deepEqual(draft, {});
});

test("pending changes split into a patch and per-field errors", () => {
	const draft = {
		"routing.firstByteTimeoutMs": "60000",
		"routing.rebindOn": "any",
		"logs.retentionDays": "0",
		"routing.strategy.nvidia": "p2c",
	};
	const pending = pendingChanges(FIELDS, STORED, draft);
	assert.equal(pending.count, 3);
	assert.deepEqual(pending.patch, { "routing.firstByteTimeoutMs": 60_000, "routing.strategy.nvidia": "p2c" });
	assert.deepEqual(Object.keys(pending.errors), ["logs.retentionDays"]);
});

test("nothing is pending once the saved settings catch up with the draft", () => {
	const draft = { "logs.retentionDays": "14" };
	assert.equal(pendingChanges(FIELDS, { ...STORED, "logs.retentionDays": 14 }, draft).count, 0);
});
