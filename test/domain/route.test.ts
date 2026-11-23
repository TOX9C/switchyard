import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute } from "../../src/domain/route.ts";
import { DirectError } from "../../src/domain/errors.ts";

function assertRouteError(raw: string, status: number, code: string) {
	assert.throws(
		() => parseRoute(raw),
		(err: unknown) => {
			assert.ok(err instanceof DirectError);
			assert.equal(err.status, status);
			assert.equal(err.code, code);
			return true;
		},
	);
}

test("parses provider and slash model", () => {
	assert.deepEqual(parseRoute("nvidia/moonshotai/kimi-k3.1-pro"), {
		providerId: "nvidia",
		connectionId: null,
		model: "moonshotai/kimi-k3.1-pro",
	});
});

test("parses explicit connection", () => {
	assert.deepEqual(parseRoute("antigravity@work/gemini-3.1-pro"), {
		providerId: "antigravity",
		connectionId: "work",
		model: "gemini-3.1-pro",
	});
});

test("at-sign after first slash belongs to model", () => {
	assert.deepEqual(parseRoute("nvidia/org/model@v2"), {
		providerId: "nvidia",
		connectionId: null,
		model: "org/model@v2",
	});
});

test("bare model is ROUTE_REQUIRED", () => {
	assertRouteError("gpt-5", 400, "ROUTE_REQUIRED");
});

test("empty model is INVALID_ROUTE", () => {
	assertRouteError("nvidia/", 400, "INVALID_ROUTE");
});

test("bad slug is INVALID_ROUTE", () => {
	for (const raw of ["NVIDIA/x", "nv idia/x", "a@/x"]) {
		assertRouteError(raw, 400, "INVALID_ROUTE");
	}
});
