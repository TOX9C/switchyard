import assert from "node:assert/strict";
import { test } from "node:test";
import { del, get, set } from "../../../src/protocols/openai-chat/json.ts";

test("paths through prototype keys never read or write Object.prototype", () => {
	const doc: Record<string, unknown> = { a: 1 };
	set(doc, "__proto__.polluted", "yes");
	set(doc, "constructor.prototype.polluted", "yes");
	del(doc, "__proto__.toString");
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	assert.equal(get(doc, "__proto__"), undefined);
	assert.deepEqual(doc, { a: 1 });
	set(doc, "b.c", 2);
	assert.equal(get(doc, "b.c"), 2);
});
