import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute } from "../../src/domain/route.ts";
import { connectionKey } from "../../src/storage/repo.ts";
import { resolveRoute } from "../../src/pipeline/resolve.ts";
import { executeRequest } from "../../src/pipeline/execute.ts";
import { createMemorySink } from "../../src/pipeline/sink.ts";
import { createAdapterRegistry } from "../../src/providers/registry.ts";
import {
	newOpencodeRequestId,
	newOpencodeSessionId,
} from "../../src/providers/opencode.ts";
import type { OAuthService } from "../../src/oauth/service.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	chatRequestBody,
	jsonScript,
	makeDeps,
	makeRepoEnv,
	startMockUpstream,
	type MockScript,
} from "../pipeline/helpers.ts";

const CHAT_OK = {
	id: "chatcmpl-1",
	object: "chat.completion",
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "ok" },
			finish_reason: "stop",
		},
	],
	usage: { prompt_tokens: 1, completion_tokens: 1 },
};

test("opencode id generators match the reference shapes", () => {
	assert.match(newOpencodeSessionId(), /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
	assert.match(newOpencodeRequestId(), /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
	assert.notEqual(newOpencodeSessionId(), newOpencodeSessionId());
	assert.notEqual(newOpencodeRequestId(), newOpencodeRequestId());
});

test("opencode adds fingerprint headers without logging them", async () => {
	const mock = await startMockUpstream();
	const env = makeRepoEnv();
	try {
		const provider = addProvider(env.repo, {
			id: "opencode-go",
			kind: "builtin",
			baseUrl: mock.url,
			defaultUpstreamProtocol: "openai-chat",
		});
		const conn = addConnection(env.repo, { id: "main", providerId: provider.id });
		addCredential(env.repo, conn, "k1", "sec-OC", { priority: 1 });
		addCredential(env.repo, conn, "k2", "sec-OC2", { priority: 2 });

		const SESSION = "ses_fixedsessionid001";
		const seenSession: unknown[] = [];
		const seenRequest: unknown[] = [];
		let n = 0;
		const capture: MockScript = (req, res, ctx) => {
			seenSession.push(req.headers["x-opencode-session"]);
			seenRequest.push(req.headers["x-opencode-request"]);
			if (ctx.secret === "sec-OC") {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "boom" } }));
			} else {
				jsonScript(200, CHAT_OK)(req, res, ctx);
			}
		};
		mock.setScript("sec-OC", capture);
		mock.setScript("sec-OC2", capture);

		const OAUTH_STUB: OAuthService = {
			accessToken: () => Promise.resolve("unused"),
			projectId: () => null,
			ensureProjectId: async () => null,
			beginLogin: () => ({ authorizeUrl: "", state: "" }),
			completeLogin: () => Promise.resolve({ providerId: "", connectionId: "" }),
		};
		const depsEnv = makeDeps(env.repo, {
			adapters: createAdapterRegistry({
				sessionId: SESSION,
				newId: () => `msg_attempt_${++n}`,
				oauth: OAUTH_STUB,
			}),
		});
		const route = resolveRoute(
			parseRoute("opencode-go/main/m"),
			"openai-chat",
			env.repo,
		);
		assert.equal(route.connectionKey, connectionKey("opencode-go", "main"));

		const sink = createMemorySink();
		await executeRequest(
			{
				requestId: "req-oc",
				client: "test",
				route,
				body: chatRequestBody("m"),
				stream: false,
				signal: new AbortController().signal,
				sink,
			},
			depsEnv.deps,
		);

		assert.equal(sink.status, 200);
		assert.equal(mock.requests.length, 2);
		// Both attempts carried the session id; request ids are per-attempt.
		assert.deepEqual(seenSession, [SESSION, SESSION]);
		assert.deepEqual(seenRequest, ["msg_attempt_1", "msg_attempt_2"]);

		const logsText = JSON.stringify(depsEnv.logs.snapshot());
		assert.ok(!logsText.includes(SESSION), "session id must not reach the log");
		for (const r of seenRequest) {
			assert.ok(typeof r === "string");
			assert.ok(!logsText.includes(r), "request id must not reach the log");
		}
	} finally {
		env.cleanup();
		await mock.close();
	}
});
