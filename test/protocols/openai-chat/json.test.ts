import assert from "node:assert/strict";
import { test } from "node:test";
import { get, set } from "../../../src/protocols/openai-chat/json.ts";
import { getPath, setPath } from "../../../src/protocols/openai-chat/schema-paths.ts";

test("prototype-named keys stay plain properties and never touch Object.prototype", () => {
	const doc: Record<string, unknown> = { a: 1 };
	set(doc, "__proto__.polluted", "yes");
	set(doc, "constructor.prototype.polluted", "yes");
	setPath(doc, "x.__proto__.polluted", "yes");
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	assert.equal(Object.getPrototypeOf(doc), Object.prototype);
	assert.equal(get(doc, "__proto__.polluted"), "yes");
});

test("a schema property named constructor is read as the schema's own field", () => {
	const schema = JSON.parse('{"properties":{"constructor":{"type":"string"}}}');
	assert.deepEqual(getPath(schema, "properties.constructor"), { type: "string" });
	assert.equal(getPath({ properties: {} }, "properties.constructor"), undefined);
});
