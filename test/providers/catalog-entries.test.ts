import assert from "node:assert/strict";
import { test } from "node:test";
import { API_KEY_ENTRIES, SUBSCRIPTION_ENTRIES } from "../../src/providers/catalog-entries.ts";
import { CUSTOM_ENTRY } from "../../src/providers/catalog.ts";
import { SIGN_IN_FLOWS } from "../../src/oauth/flows.ts";

// One provider id names one executor and one providers row, so two catalog
// entries with the same id would silently shadow each other.
test("catalog provider ids are unique", () => {
	const ids = [...SUBSCRIPTION_ENTRIES, ...API_KEY_ENTRIES, CUSTOM_ENTRY].map((entry) => entry.id);
	const dupes = ids.filter((id, index) => ids.indexOf(id) !== index);
	assert.deepEqual(dupes, []);
});

test("every subscription entry has a sign-in flow and every flow has an entry", () => {
	const flowIds = SIGN_IN_FLOWS.map((flow) => String(flow.provider)).sort();
	const entryIds = SUBSCRIPTION_ENTRIES.map((entry) => entry.id).sort();
	assert.deepEqual(entryIds, flowIds);
});
