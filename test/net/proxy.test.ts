import assert from "node:assert/strict";
import { test } from "node:test";
import { ProxyAgent } from "undici";
import { UPSTREAM_PROXY_ENV, upstreamDispatcher, upstreamFetch } from "../../src/net/proxy.ts";

test("no proxy env means a direct fetch", () => {
	assert.equal(upstreamDispatcher({}), undefined);
	assert.equal(upstreamDispatcher({ [UPSTREAM_PROXY_ENV]: "" }), undefined);
	assert.equal(upstreamDispatcher({ [UPSTREAM_PROXY_ENV]: "   " }), undefined);
	assert.equal(typeof upstreamFetch({}), "function");
});

test("proxy env builds one cached ProxyAgent per URL", () => {
	const env = { [UPSTREAM_PROXY_ENV]: "http://127.0.0.1:8888" };
	const first = upstreamDispatcher(env);
	const second = upstreamDispatcher(env);
	assert.ok(first instanceof ProxyAgent);
	assert.equal(first, second);
	const other = upstreamDispatcher({ [UPSTREAM_PROXY_ENV]: "http://127.0.0.1:9999" });
	assert.notEqual(first, other);
	assert.equal(typeof upstreamFetch(env), "function");
});
