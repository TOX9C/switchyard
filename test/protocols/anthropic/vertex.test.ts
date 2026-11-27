import assert from "node:assert/strict";
import { test } from "node:test";
import { VertexPartialArgsAssembler } from "../../../src/protocols/anthropic/gemini/vertex.ts";

test("partial args with a reserved key are rejected and never touch Object.prototype", () => {
	const assembler = new VertexPartialArgsAssembler();
	const out = assembler.pushFunctionCall({
		name: "t",
		partialArgs: [
			{ jsonPath: "$.__proto__.polluted", stringValue: "yes" },
			{ jsonPath: "$.constructor.prototype.polluted", stringValue: "yes" },
			{ jsonPath: "$.city", stringValue: "Erbil" },
		],
	});
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	assert.notEqual(assembler.err(), null);
	assert.equal(out.done, true);
	assert.deepEqual(JSON.parse(out.delta), { city: "Erbil" });
});
