import { test } from "node:test";
import assert from "node:assert/strict";
import { maskEmail, formatCount } from "../../ui/display.ts";

test("maskEmail keeps a short prefix and the top-level domain", () => {
	assert.equal(maskEmail("someone.long@gmail.com"), "so**********@*****.com");
	assert.equal(maskEmail("ab@x.io"), "ab@*.io");
	assert.equal(maskEmail("not an email"), "not an email");
});

test("formatCount compact vs full", () => {
	assert.equal(formatCount(1_234_567, true), "1.2M");
	assert.equal(formatCount(1_234_567, false), "1,234,567");
	assert.equal(formatCount(950, true), "950");
});
