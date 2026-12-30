import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAccountState, saveAccountState, upsertAccount } from "../../src/storage/accounts.ts";
import { setProviderModelEnabled, syncProviderModels } from "../../src/storage/providers.ts";
import { readCall } from "../../src/logs/rows.ts";
import { createAccountState, createModelState } from "../../src/domain/state.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { modelId } from "../../src/domain/ids.ts";
import { EgressUnavailableError } from "../../src/net/egress.ts";
import type { UpstreamResponse } from "../../src/providers/types.ts";
import { createPipeline } from "../../src/pipeline/index.ts";
import { createCodexExecutor } from "../../src/providers/codex.ts";
import { createQuotaSampler } from "../../src/quota/sampler.ts";
import {
	addAccount,
	chatBody,
	chatCompletion,
	collectSink,
	input,
	jsonUpstream,
	makeHarness,
	openAIChunk,
	SSE_DONE,
	stubExecutor,
	sseUpstream,
} from "./helpers.ts";

function nextTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function countStatements(db: DatabaseSync, fragment: string): () => number {
	const prepare = db.prepare.bind(db);
	let count = 0;
	db.prepare = (sql) => {
		if (sql.includes(fragment)) count += 1;
		return prepare(sql);
	};
	return () => count;
}

function lastCall(db: DatabaseSync) {
	const row = db.prepare("SELECT id FROM calls ORDER BY started_at DESC LIMIT 1").get() as
		| { id: string }
		| undefined;
	return row === undefined ? null : readCall(db, row.id);
}

test("openai-chat non-stream success writes call and usage rows", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion("hello")));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	const body = res.body as { choices: { message: { content: string } }[] };
	assert.equal(body.choices[0]!.message.content, "hello");
	assert.equal((executor.calls[0]!.call.body as { model: string }).model, "test-model", "upstream gets its own model id");

	const call = lastCall(h.db);
	assert.ok(call !== null);
	assert.equal(call.state, "done");
	assert.equal(call.accountId, "acct-a");
	assert.equal(call.status, 200);
	assert.ok(call.tokens !== null);

	const usage = h.db
		.prepare(
			"SELECT requests, failures, input_uncached, output_non_reasoning FROM daily_usage",
		)
		.all() as Array<{
		requests: number;
		failures: number;
		input_uncached: number;
		output_non_reasoning: number;
	}>;
	assert.equal(usage.length, 1);
	assert.equal(usage[0]!.requests, 1);
	assert.equal(usage[0]!.failures, 0);
	assert.equal(usage[0]!.input_uncached, 3);
	assert.equal(usage[0]!.output_non_reasoning, 2);
});

test("an hourly rollup failure rolls back terminal state and never publishes a terminal event or artifact", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const { db, dataDir, recorder, pipeline, secrets } = makeHarness(t, [executor]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
	db.exec(`CREATE TRIGGER reject_hourly BEFORE INSERT ON hourly_usage
		BEGIN SELECT RAISE(ABORT, 'synthetic rollup failure'); END`);
	const terminal: string[] = [];
	recorder.subscribe((event) => {
		if (event.type === "upsert" && event.call.endedAt !== null) terminal.push(event.call.id);
	});

	await assert.rejects(pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"))), /synthetic rollup failure/);
	await recorder.flush();
	assert.equal(lastCall(db)?.state, "pending");
	assert.equal(lastCall(db)?.tokens, null);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily_usage").get()?.n, 0);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hourly_usage").get()?.n, 0);
	assert.deepEqual(terminal, []);
	assert.equal(existsSync(join(dataDir, "calls")), false);

	db.exec("DROP TRIGGER reject_hourly");
	let published: [boolean, unknown, unknown] | undefined;
	recorder.subscribe((event) => {
		if (event.type !== "upsert" || event.call.state !== "done") return;
		published = [db.isTransaction, db.prepare("SELECT SUM(requests) AS n FROM daily_usage").get()?.n,
			db.prepare("SELECT SUM(requests) AS n FROM hourly_usage").get()?.n];
	});
	await pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	await recorder.flush();
	assert.deepEqual(published, [false, 1, 1]);
});

test("anthropic client protocol translates request and response", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		jsonUpstream(chatCompletion("claude says hi")),
	);
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const res = await h.pipeline.handleJson(
		input("anthropic", {
			model: "nvidia/test-model",
			max_tokens: 64,
			messages: [{ role: "user", content: "hi" }],
		}),
	);
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	const body = res.body as { type?: string; content?: unknown };
	assert.equal(body.type, "message");
	// The upstream request was translated to openai-chat shape.
	const sent = executor.calls[0]!.call.body as { model?: string; messages?: unknown };
	assert.equal(sent.model, "test-model");
	assert.ok(Array.isArray(sent.messages));
});

test("openai-responses client protocol succeeds", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion("resp ok")));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const res = await h.pipeline.handleJson(
		input("openai-responses", { model: "nvidia/test-model", input: "hi" }),
	);
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(typeof res.body, "object");
});

test("clean one-attempt success loads candidates once and skips account-state writes", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const candidateLoads = countStatements(h.db, "LEFT JOIN account_state");
	const accountStateWrites = countStatements(h.db, "INSERT INTO account_state");

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(candidateLoads(), 1);
	assert.equal(accountStateWrites(), 0);
});

test("429 on account A retries on account B and benches only that model", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => {
		if (account.id === "acct-a") {
			return jsonUpstream(
				{ error: { message: "rate limited", type: "rate_limit" } },
				{ status: 429, headers: { "retry-after": "30" } },
			);
		}
		return jsonUpstream(chatCompletion("from b"));
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const candidateLoads = countStatements(h.db, "LEFT JOIN account_state");

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(executor.calls.length, 2);
	assert.equal(executor.calls[0]!.account.id, "acct-a");
	assert.equal(executor.calls[1]!.account.id, "acct-b");
	assert.equal(candidateLoads(), 2, "a retry reloads candidates");

	const stateA = loadAccountState(h.db, "acct-a");
	const modelState = stateA.models.get(modelId("test-model"));
	assert.ok(modelState !== undefined);
	assert.equal(modelState.reason, "quota");
	assert.ok((modelState.retryAfter ?? 0) > Date.now());

	// A different model on the same account is not benched and still serves.
	const res2 = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/other-model")));
	assert.equal(res2.kind, "json");
	if (res2.kind !== "json") return;
	assert.equal(res2.status, 200);
	assert.equal(executor.calls[2]!.account.id, "acct-a");
});

test("late inference 401 cannot bench a rotated credential", { timeout: 1_000 }, async (t) => {
	const sent = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<UpstreamResponse>();
	const executor = stubExecutor("nvidia", () => assert.fail("unexpected executor"));
	executor.execute = async (_call, ctx) => {
		const credential = await ctx.credential();
		if (credential.kind === "api-key" && credential.key === "replacement") return jsonUpstream(chatCompletion());
		sent.resolve();
		return reply.promise;
	};
	const h = makeHarness(t, [executor]);
	const account = addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const request = input("openai-chat", chatBody("nvidia/test-model"));
	const pending = h.pipeline.handleJson(request);
	await sent.promise;
	upsertAccount(h.db, { ...account, secret: h.secrets.seal(JSON.stringify({ kind: "api-key", key: "replacement" })) });
	reply.resolve(jsonUpstream({ error: { message: "unauthorized" } }, { status: 401 }));
	await pending;
	assert.equal(loadAccountState(h.db, account.id).accountReason, null);
	const next = await h.pipeline.handleJson(request);
	assert.equal(next.kind === "json" && next.status, 200);
});

test("inference 401 still benches the credential just refreshed by that attempt", async (t) => {
	const executor = stubExecutor("claude-code", () => assert.fail("unexpected executor"));
	executor.execute = async (_call, ctx) => {
		const credential = await ctx.credential();
		assert.equal(credential.kind === "oauth" && credential.accessToken, "new");
		return jsonUpstream({ error: { message: "unauthorized" } }, { status: 401 });
	};
	const h = makeHarness(t, [executor]);
	const account = addAccount(h.db, h.secrets, { id: "acct-a", provider: "claude-code" });
	upsertAccount(h.db, { ...account, secret: h.secrets.seal(JSON.stringify({
		kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: 1, meta: {},
	})) });
	h.deps.oauthFetch = async () => Response.json({ access_token: "new", expires_in: 3600 });
	await h.pipeline.handleJson(input("openai-chat", chatBody("claude-code/test-model")));
	assert.equal(loadAccountState(h.db, account.id).accountReason, "unauthorized");
});

test("quota sampling and model listing share an inference refresh", async (t) => {
	const refresh = Promise.withResolvers<Response>();
	const seen: string[] = [];
	const executor = stubExecutor("claude-code", () => assert.fail("unexpected executor"));
	executor.execute = async (_call, ctx) => {
		const credential = await ctx.credential();
		seen.push(`inference:${credential.kind === "oauth" && credential.accessToken}`);
		return jsonUpstream(chatCompletion());
	};
	executor.listModels = async (ctx) => {
		const credential = await ctx.credential();
		seen.push(`models:${credential.kind === "oauth" && credential.accessToken}`);
		return [modelId("test-model")];
	};
	const h = makeHarness(t, [executor]);
	const account = addAccount(h.db, h.secrets, { id: "acct-a", provider: "claude-code" });
	upsertAccount(h.db, { ...account, secret: h.secrets.seal(JSON.stringify({
		kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: 1, meta: {},
	})) });
	let refreshes = 0;
	const oauthFetch = () => {
		refreshes++;
		return refresh.promise;
	};
	h.deps.oauthFetch = oauthFetch;
	const sampler = createQuotaSampler({ db: h.db, secrets: h.secrets, oauthFetch, fetch: async (_url, init) => {
		seen.push(`quota:${new Headers(init.headers).get("authorization")}`);
		return Response.json({ five_hour: { utilization: 30 } });
	} });
	const inference = h.pipeline.handleJson(input("openai-chat", chatBody("claude-code/test-model")));
	const models = h.pipeline.listModels();
	const quota = sampler.tick(undefined, "claude-code");
	refresh.resolve(Response.json({ access_token: "new", expires_in: 3600 }));
	const [response, entries, sample] = await Promise.all([inference, models, quota]);
	assert.equal(refreshes, 1);
	assert.equal(response.kind === "json" && response.status, 200);
	assert.deepEqual(entries.map((entry) => entry.id), ["claude-code/test-model"]);
	assert.equal(sample.windows, 1);
	assert.deepEqual(seen.sort(), ["inference:new", "models:new", "quota:Bearer new"]);
});

test("400 is returned immediately without retry or account-state writes", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		jsonUpstream({ error: { message: "bad request" } }, { status: 400 }),
	);
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const otherModelState = createModelState({
		retryAfter: Date.now() + 60_000,
		backoffLevel: 2,
		reason: "quota",
		lastError: { status: 429, summary: "still limited" },
	});
	saveAccountState(
		h.db,
		"acct-a",
		createAccountState({
			accountRetryAfter: Date.now() - 1_000,
			accountReason: "unauthorized",
			models: [[modelId("other-model"), otherModelState]],
		}),
	);
	const before = loadAccountState(h.db, "acct-a");
	const accountStateWrites = countStatements(h.db, "INSERT INTO account_state");

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 400);
	assert.equal(executor.calls.length, 1);
	const call = lastCall(h.db);
	assert.equal(call?.state, "failed");
	assert.equal(call?.failure, "bad_request");
	assert.equal(accountStateWrites(), 0);
	assert.deepEqual(loadAccountState(h.db, "acct-a"), before);
});

test("egress nodes unavailable fails the request at once without benching the key", async (t) => {
	const executor = stubExecutor("nvidia", () => {
		throw new EgressUnavailableError("mihomo not running (no subscription configured)");
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const accountStateWrites = countStatements(h.db, "INSERT INTO account_state");

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 503);
	assert.match(JSON.stringify(res.body), /egress nodes unavailable: mihomo not running/);
	assert.equal(executor.calls.length, 1);
	assert.equal(lastCall(h.db)?.state, "failed");
	assert.equal(accountStateWrites(), 0);
});

test("upstream no enabled accounts error is returned immediately without retry", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		jsonUpstream({ error: { message: "No accounts enabled for this model" } }, { status: 404 }),
	);
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const accountStateWrites = countStatements(h.db, "INSERT INTO account_state");

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 404);
	assert.equal(executor.calls.length, 1);
	assert.equal(accountStateWrites(), 0);
	assert.deepEqual(res.body, {
		error: {
			message: "No accounts enabled for this model",
			type: "invalid_request_error",
			code: "model_not_found",
		},
	});
});

test("success classifies against state written during the attempt", async (t) => {
	const otherModelState = createModelState({ retryAfter: Date.now() + 60_000, reason: "quota" });
	const executor = stubExecutor("nvidia", () => {
		saveAccountState(
			h.db,
			"acct-a",
			createAccountState({
				accountRetryAfter: Date.now() - 1_000,
				accountReason: "unauthorized",
				models: [
					[
						modelId("test-model"),
						createModelState({ retryAfter: Date.now() + 60_000, reason: "transient" }),
					],
					[modelId("other-model"), otherModelState],
				],
			}),
		);
		return jsonUpstream(chatCompletion());
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	const state = loadAccountState(h.db, "acct-a");
	assert.equal(state.accountRetryAfter, null);
	assert.equal(state.accountReason, null);
	assert.equal(state.models.has(modelId("test-model")), false);
	assert.deepEqual(state.models.get(modelId("other-model")), otherModelState);
});

test("all accounts blocked returns 429 with retryAfterSeconds", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	saveAccountState(
		h.db,
		"acct-a",
		createAccountState({
			accountRetryAfter: Date.now() + 60_000,
			accountReason: "unauthorized",
		}),
	);

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 429);
	assert.ok(res.retryAfterSeconds !== null && res.retryAfterSeconds > 0);
	assert.equal(executor.calls.length, 0);
	const body = res.body as { error?: { type?: string } };
	assert.equal(body.error?.type, "rate_limit_error");
});

test("all quota-benched accounts return their reset immediately", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	const resetAt = Date.now() + 60_000;
	for (const id of ["acct-a", "acct-b"]) {
		addAccount(h.db, h.secrets, { id, provider: "nvidia" });
		saveAccountState(
			h.db,
			id,
			createAccountState({
				models: [[modelId("test-model"), createModelState({ retryAfter: resetAt, reason: "quota" })]],
			}),
		);
	}

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 429);
	assert.equal(executor.calls.length, 0);
	assert.equal((res.body as { error: { message: string } }).error.message, "all accounts for nvidia/test-model are at their usage limit");
	assert.ok(res.retryAfterSeconds !== null && res.retryAfterSeconds > 0);
	assert.ok(res.resetsAt !== undefined);
	assert.ok(Math.abs(res.resetsAt - Math.floor(resetAt / 1000)) <= 1);
});

test("rate-limit JSON errors include the reset timestamp T3 uses for recovery", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		jsonUpstream({ error: { message: "five-hour limit reached" } }, { status: 429, headers: { "retry-after": "30" } }),
	);
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const before = Math.floor(Date.now() / 1000);
	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	const error = (res.body as { error: Record<string, unknown> }).error;
	assert.equal(res.status, 429);
	assert.ok(typeof error.resets_at === "number");
	assert.ok((error.resets_at as number) >= before + 29);
	assert.ok((error.resets_at as number) <= before + 31);
	assert.ok(res.resetsAt !== undefined);
	assert.ok(res.resetsAt >= before + 29);
	assert.ok(res.resetsAt <= before + 31);
});

test("unknown provider returns 404", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nope/model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 404);
});

test("no enabled accounts returns 503", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia", enabled: false });
	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 503);
});

test("an already cancelled request with no enabled accounts is not recorded as a routing rejection", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia", enabled: false });
	const result = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), {}, AbortSignal.abort()));
	assert.equal(result.kind, "cancelled");
	assert.deepEqual(h.db.prepare("SELECT state FROM calls").all().map((row) => row.state), ["cancelled"]);
});

test("a disabled provider model skips every account without affecting other models", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia", priority: 0 });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia", priority: 1 });
	syncProviderModels(h.db, "nvidia", [modelId("test-model"), modelId("other-model")]);
	setProviderModelEnabled(h.db, "nvidia", modelId("test-model"), false);

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 404);
	assert.equal(executor.calls.length, 0);

	const other = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/other-model")));
	assert.equal(other.kind, "json");
	if (other.kind !== "json") return;
	assert.equal(other.status, 200);
	assert.equal(executor.calls[0]!.account.id, "acct-a");
});

test("session stickiness keeps one account across requests", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });

	const headers = { "x-session-id": "sticky-1" };
	for (let i = 0; i < 2; i++) {
		const res = await h.pipeline.handleJson(
			input("openai-chat", chatBody("nvidia/test-model"), headers),
		);
		assert.equal(res.kind, "json");
	}
	assert.equal(executor.calls.length, 2);
	assert.equal(executor.calls[0]!.account.id, "acct-a");
	assert.equal(executor.calls[1]!.account.id, "acct-a");

	// A different session binds the other account.
	await h.pipeline.handleJson(
		input("openai-chat", chatBody("nvidia/test-model"), { "x-session-id": "sticky-2" }),
	);
	assert.equal(executor.calls[2]!.account.id, "acct-b");
});

test("a bound session ignores other-model benches but respects its model and account benches", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => jsonUpstream(chatCompletion(account.id)));
	const h = makeHarness(t, [executor]);
	for (const id of ["acct-a", "acct-b", "acct-c"]) addAccount(h.db, h.secrets, { id, provider: "nvidia" });
	const until = Date.now() + 60_000;
	const bench = createModelState({ retryAfter: until, reason: "quota" });
	saveAccountState(h.db, "acct-a", createAccountState({ models: [[modelId("another-model"), bench]] }));
	saveAccountState(h.db, "acct-b", createAccountState({ accountRetryAfter: until, accountReason: "unauthorized" }));
	const send = async () => {
		const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), { "x-session-id": "bench-session" }));
		assert.equal(res.kind === "json" && res.status, 200);
	};
	await send();
	await send();
	saveAccountState(h.db, "acct-a", createAccountState({ models: [[modelId("test-model"), bench], [modelId("another-model"), bench]] }));
	await send();
	assert.deepEqual(executor.calls.map(({ account }) => account.id), ["acct-a", "acct-a", "acct-c"]);
	assert.deepEqual(loadAccountState(h.db, "acct-a").models.get(modelId("another-model")), bench);
});

test("provider alias resolves agy to antigravity", async (t) => {
	const executor = stubExecutor("antigravity", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "agy-1", provider: "antigravity" });
	putSetting(h.db, "provider_alias.agy", "antigravity");

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("agy/gemini-3")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(executor.calls.length, 1);
});

test("stream success emits client events and usage", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		sseUpstream(`${openAIChunk("hi")}data: ${JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n${SSE_DONE}`),
	);
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.ok(sink.events.length >= 2);
	const call = lastCall(h.db);
	assert.equal(call?.state, "done");
	assert.equal(call?.firstByteAt !== null, true);
});

test("native Responses forwards one nested failure, records failure and does not retry committed output", async (t) => {
	const created = { type: "response.created", response: { id: "resp_1", status: "in_progress", error: null } };
	const failed = { type: "response.failed", response: { id: "resp_1", status: "failed", error: { code: "server_error", message: "Synthetic failure" } } };
	const executor = stubExecutor("codex", () => sseUpstream(`data: ${JSON.stringify(created)}\n\nevent: response.failed\ndata: ${JSON.stringify(failed)}\n\n`), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
	const sink = collectSink();
	const result = await h.pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.equal(result.kind, "done");
	assert.deepEqual(sink.events, [{ event: null, data: JSON.stringify(created) }, { event: "response.failed", data: JSON.stringify(failed) }]);
	assert.equal(lastCall(h.db)?.state, "failed");
	assert.match(lastCall(h.db)?.errorSummary ?? "", /Synthetic failure/);
	assert.equal(executor.calls.length, 1);
});

// The exact order OpenAI sent in prod on 2026-12-13: the response opens, then
// the server rejects it before producing any output.
const overloadedPreamble = [
	{ type: "response.created", response: { id: "resp_busy", status: "in_progress", error: null } },
	{ type: "response.in_progress", response: { id: "resp_busy", status: "in_progress", error: null } },
	{ type: "response.metadata", headers: {} },
];
const overloadedError = {
	type: "error",
	error: {
		type: "service_unavailable_error",
		code: "server_is_overloaded",
		headers: { "retry-after": "331", "retry-after-ms": "331000" },
		message: "Our servers are currently overloaded. Please try again later.",
	},
	sequence_number: 3,
};
const sseOf = (events: readonly unknown[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

test("an overload after response.created swaps accounts and hides the failed opening", async (t) => {
	const created = { type: "response.created", response: { id: "resp_ok", status: "in_progress", error: null } };
	const completed = { type: "response.completed", response: { id: "resp_ok", status: "completed", output: [] } };
	const executor = stubExecutor("codex", ({ account }) => sseUpstream(
		sseOf(account.id === "acct-a" ? [...overloadedPreamble, overloadedError] : [created, completed]),
	), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex", priority: -1 });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
	const sink = collectSink();
	const before = Date.now();
	const result = await h.pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.equal(result.kind, "done");
	assert.deepEqual(executor.calls.map(({ account }) => account.id), ["acct-a", "acct-b"]);
	assert.deepEqual(sink.events.map((event) => JSON.parse(event.data)), [created, completed]);
	assert.equal(lastCall(h.db)?.state, "done");
	const until = loadAccountState(h.db, "acct-a").models.get(modelId("test-model"))?.retryAfter ?? 0;
	assert.ok(until >= before + 15_000 && until <= Date.now() + 15_000, "the bench is capped well below the server's 331 s hint");
});

test("an Anthropic client also survives an overload after the response opened", async (t) => {
	const executor = stubExecutor("codex", ({ account }) => sseUpstream(sseOf(account.id === "acct-a"
		? [...overloadedPreamble, overloadedError]
		: [
			{ type: "response.created", response: { id: "resp_ok", model: "test-model", status: "in_progress" } },
			{ type: "response.completed", response: { id: "resp_ok", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } },
		])), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex", priority: -1 });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
	const sink = collectSink();
	await h.pipeline.handleStream(input("anthropic", { model: "codex/test-model", max_tokens: 16, messages: [{ role: "user", content: "hi" }], stream: true }), sink);
	assert.equal(executor.calls.length, 2);
	assert.equal(sink.events.filter((event) => event.data.includes('"message_start"')).length, 1);
	assert.equal(lastCall(h.db)?.state, "done");
});

test("an overload on every account reaches the client as a 503 with retry-after", async (t) => {
	const executor = stubExecutor("codex", () => sseUpstream(sseOf([...overloadedPreamble, overloadedError])), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
	const sink = collectSink();
	const result = await h.pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.deepEqual(result, { kind: "error", status: 503, message: overloadedError.error.message, retryAfterSeconds: 331 });
	assert.deepEqual(sink.events, []);
	assert.equal(executor.calls.length, 2);
});

test("when every account is overloaded the request waits and then answers", async (t) => {
	const busy = { ...overloadedError, error: { ...overloadedError.error, headers: { "retry-after-ms": "40" } } };
	const completed = { type: "response.completed", response: { id: "resp_ok", status: "completed", output: [] } };
	let n = 0;
	const executor = stubExecutor("codex", () => sseUpstream(sseOf(++n <= 2 ? [...overloadedPreamble, busy] : [completed])), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
	const sink = collectSink();
	const pipeline = createPipeline({ ...h.deps, retryBudgetMs: 5_000 });
	await pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.equal(executor.calls.length, 3);
	assert.deepEqual(sink.events.map((event) => JSON.parse(event.data)), [completed]);
});

test("a non-stream Codex overload keeps its status and retry-after", async (t) => {
	const executor = createCodexExecutor({ fetch: async () => new Response(sseOf([...overloadedPreamble, overloadedError])) });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	const result = await h.pipeline.handleJson(input("openai-responses", { model: "codex/test-model", input: "hi" }));
	assert.equal(result.kind === "json" && result.status, 503);
	assert.equal(result.kind === "json" && result.retryAfterSeconds, 331);
});

test("an overload after output has reached the client is never replayed", async (t) => {
	const delta = { type: "response.output_text.delta", delta: "partial" };
	const events = [...overloadedPreamble, delta, overloadedError];
	const executor = stubExecutor("codex", () => sseUpstream(sseOf(events)), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
	const sink = collectSink();
	await h.pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.equal(executor.calls.length, 1);
	assert.deepEqual(sink.events.map((event) => JSON.parse(event.data)), events);
});

test("a permanent failure after response.created still reaches the client at once", async (t) => {
	const failed = { type: "response.failed", response: { id: "resp_busy", status: "failed", error: { code: "context_length_exceeded", message: "Too long" } } };
	const executor = stubExecutor("codex", () => sseUpstream(sseOf([...overloadedPreamble, failed])), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
	const sink = collectSink();
	await h.pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.equal(executor.calls.length, 1);
	assert.deepEqual(sink.events.map((event) => JSON.parse(event.data)), [...overloadedPreamble, failed]);
});

test("a retryable first Responses failure swaps accounts without forwarding the failure", async (t) => {
	const failure = { type: "error", code: "rate_limit_exceeded", message: "Synthetic quota" };
	const completed = { type: "response.completed", response: { id: "resp_2", status: "completed", output: [] } };
	const executor = stubExecutor("codex", ({ account }) => sseUpstream(
		`data: ${JSON.stringify(account.id === "acct-a" ? failure : completed)}\n\n`,
	), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex", priority: -1 });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
	const sink = collectSink();
	const result = await h.pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.equal(result.kind, "done");
	assert.deepEqual(sink.events, [{ event: null, data: JSON.stringify(completed) }]);
	assert.deepEqual(executor.calls.map(({ account }) => account.id), ["acct-a", "acct-b"]);
	assert.equal(loadAccountState(h.db, "acct-a").models.get(modelId("test-model"))?.reason, "quota");
});

test("a streamed Responses usage limit preserves resets_at for the client and local cooldown", async (t) => {
	const resetAt = Math.floor(Date.now() / 1_000) + 11;
	const failure = {
		type: "error",
		error: {
			type: "usage_limit_reached",
			message: "Synthetic quota",
			resets_at: resetAt,
		},
	};
	const executor = stubExecutor("codex", () => sseUpstream(`data: ${JSON.stringify(failure)}\n\n`), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	const sink = collectSink();
	const result = await h.pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.deepEqual(result, { kind: "error", status: 429, message: failure.error.message, retryAfterSeconds: null, resetsAt: resetAt });
	assert.equal(sink.events.length, 0);
	assert.equal(loadAccountState(h.db, "acct-a").models.get(modelId("test-model"))?.retryAfter, resetAt * 1_000);
});

test("code-only Responses request failures do not commit, retry or bench", async (t) => {
	for (const code of ["invalid_value", "previous_response_not_found"]) {
		await t.test(code, async (t) => {
			const error = { code, message: "Synthetic invalid request" };
			const executor = stubExecutor("codex", ({ call }) => call.stream
				? sseUpstream(`event: response.failed\ndata: ${JSON.stringify({ response: { status: "failed", error } })}\n\n`)
				: jsonUpstream({ status: "failed", error }), { protocol: "openai-responses" });
			const h = makeHarness(t, [executor]);
			addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex", priority: -1 });
			addAccount(h.db, h.secrets, { id: "acct-b", provider: "codex" });
			const sink = collectSink();
			const request = { model: "codex/test-model", input: "hi" };
			const stream = await h.pipeline.handleStream(input("openai-responses", { ...request, stream: true }), sink);
			assert.deepEqual(stream, { kind: "error", status: 400, message: error.message, retryAfterSeconds: null });
			assert.equal(sink.committed, false);
			assert.deepEqual(sink.events, []);
			const json = await h.pipeline.handleJson(input("openai-responses", request));
			assert.equal(json.kind === "json" && json.status, 400);
			assert.deepEqual(executor.calls.map(({ account }) => account.id), ["acct-a", "acct-a"]);
			assert.equal(loadAccountState(h.db, "acct-a").models.size, 0);
		});
	}
});

test("native Responses JSON distinguishes a failed response from success", async (t) => {
	const executor = stubExecutor("codex", () => jsonUpstream({ id: "resp_1", object: "response", status: "failed", error: { code: "server_error", message: "Synthetic JSON failure" } }), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	const result = await h.pipeline.handleJson(input("openai-responses", { model: "codex/test-model", input: "hi" }));
	assert.equal(result.kind, "json");
	assert.equal(result.kind === "json" && result.status, 502);
	assert.match(JSON.stringify(result), /Synthetic JSON failure/);
	assert.equal(lastCall(h.db)?.state, "failed");
});

test("native Responses still completes successfully with error:null", async (t) => {
	const completed = { type: "response.completed", response: { id: "resp_1", status: "completed", error: null, output: [] } };
	const executor = stubExecutor("codex", () => sseUpstream(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "codex" });
	const sink = collectSink();
	const result = await h.pipeline.handleStream(input("openai-responses", { model: "codex/test-model", input: "hi", stream: true }), sink);
	assert.equal(result.kind, "done");
	assert.deepEqual(sink.events, [{ event: "response.completed", data: JSON.stringify(completed) }]);
	assert.equal(lastCall(h.db)?.state, "done");
});

test("stream dropped before first byte retries on next account", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => {
		if (account.id === "acct-a") return sseUpstream("");
		return sseUpstream(`${openAIChunk("from b")}${SSE_DONE}`);
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 2);
	assert.ok(sink.events.some((e) => e.data.includes("from b")));
	const stateA = loadAccountState(h.db, "acct-a");
	assert.equal(stateA.models.get(modelId("test-model"))?.reason, "stream_truncated");
});

test("stream truncated after bytes ends with error event and failed call", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		sseUpstream(openAIChunk("partial")),
	);
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 1);
	const last = sink.events[sink.events.length - 1]!;
	assert.ok(last.data.includes('"error"'));
	const call = lastCall(h.db);
	assert.equal(call?.state, "failed");
	assert.equal(call?.failure, "stream_truncated");
});

test("client abort aborts the upstream signal", async (t) => {
	let upstreamSignal: AbortSignal | null = null;
	const executor = stubExecutor("nvidia", ({ signal }) => {
		upstreamSignal = signal;
		return {
			status: 200,
			headers: new Headers({ "content-type": "text/event-stream" }),
			body: new ReadableStream<Uint8Array>({ start() {} }),
		};
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const controller = new AbortController();
	const sink = collectSink();

	const pending = h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true }), {}, controller.signal),
		sink,
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	controller.abort();
	const res = await pending;
	assert.equal(res.kind, "done");
	assert.equal((upstreamSignal as AbortSignal | null)?.aborted, true);
	const call = lastCall(h.db);
	assert.equal(call?.state, "cancelled");
});

test("model bench does not block account-level serving of other models", async (t) => {
	const executor = stubExecutor("nvidia", ({ call }) => {
		if (call.model === "bad-model") {
			return jsonUpstream({ error: { message: "not found" } }, { status: 404 });
		}
		return jsonUpstream(chatCompletion());
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/bad-model")));
	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/good-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
});

test("per-key concurrency queues a request only when every key is full", async (t) => {
	const releases: Array<() => void> = [];
	const executor = stubExecutor("nvidia", async () => {
		await new Promise<void>((resolve) => releases.push(resolve));
		return jsonUpstream(chatCompletion());
	});
	const h = makeHarness(t, [executor]);
	h.deps.retryBudgetMs = 60_000;
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const request = () => h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));

	const first = request();
	const second = request();
	await nextTurn();
	assert.equal(executor.calls.length, 2);
	assert.equal(new Set(executor.calls.map((call) => call.account.id)).size, 2);

	const third = request();
	await nextTurn();
	assert.equal(executor.calls.length, 2, "the third request must wait for a free key slot");
	releases[0]!();
	await nextTurn();
	assert.equal(executor.calls.length, 3);
	for (const release of releases.slice(1)) release();
	const results = await Promise.all([first, second, third]);
	assert.deepEqual(results.map((result) => result.kind), ["json", "json", "json"]);
});

test("a client disconnect cancels a request waiting for a key slot", async (t) => {
	let releaseFirst!: () => void;
	const executor = stubExecutor("nvidia", async () => {
		if (executor.calls.length === 1) {
			await new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
		}
		return jsonUpstream(chatCompletion());
	});
	const h = makeHarness(t, [executor]);
	h.deps.retryBudgetMs = 60_000;
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const first = h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	await nextTurn();
	const controller = new AbortController();
	const queued = h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), {}, controller.signal));
	await nextTurn();
	controller.abort();
	assert.equal((await queued).kind, "cancelled");
	releaseFirst();
	assert.equal((await first).kind, "json");
	assert.equal(executor.calls.length, 1);
});

test("a queued request sees a model disable before acquiring an account", async (t) => {
	const { promise: gate, resolve: release } = Promise.withResolvers<void>();
	const executor = stubExecutor("nvidia", async () => {
		await gate;
		return jsonUpstream(chatCompletion());
	});
	const h = makeHarness(t, [executor]);
	h.deps.retryBudgetMs = 60_000;
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const model = modelId("test-model");
	syncProviderModels(h.db, "nvidia", [model]);
	const first = h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	const queued = h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	setProviderModelEnabled(h.db, "nvidia", model, false);
	release();
	const results = await Promise.all([first, queued]);
	assert.deepEqual(results.map((r) => r.kind === "json" ? r.status : r.kind), [200, 404]);
	assert.equal(executor.calls.length, 1);
});

test("handleMedia returns binary audio unchanged and propagates its operation", async (t) => {
	const bytes = new Uint8Array([0, 255, 128, 65]);
	const executor = stubExecutor("nvidia", () => ({
		status: 200,
		headers: new Headers({ "content-type": "audio/L16" }),
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		}),
	}));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const result = await h.pipeline.handleMedia({
		...input("openai-chat", { model: "nvidia/nvidia/magpie-tts-multilingual", text: "hello" }),
		operation: "text-to-speech",
	});
	assert.equal(result.kind, "media");
	if (result.kind !== "media") return;
	assert.equal(result.status, 200);
	assert.equal(result.contentType, "audio/L16");
	assert.deepEqual(result.body, bytes);
	assert.equal(executor.calls[0]!.call.operation, "text-to-speech");
});

test("handleMedia preserves upstream errors", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream({ error: { message: "bad voice" } }, { status: 400 }));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const result = await h.pipeline.handleMedia({
		...input("openai-chat", { model: "nvidia/nvidia/magpie-tts-multilingual", text: "hello" }),
		operation: "text-to-speech",
	});
	assert.equal(result.kind, "json");
	if (result.kind !== "json") return;
	assert.equal(result.status, 400);
	assert.match(JSON.stringify(result.body), /bad voice/);
});

test("handleMedia rejects an upstream body over its byte limit", async (t) => {
	const executor = stubExecutor("nvidia", () => ({
		status: 200,
		headers: new Headers({ "content-type": "application/octet-stream" }),
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2, 3, 4]));
				controller.close();
			},
		}),
	}));
	const h = makeHarness(t, [executor]);
	h.deps.mediaBodyLimit = 3;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const result = await h.pipeline.handleMedia({
		...input("openai-chat", { model: "nvidia/nvidia/magpie-tts-multilingual", text: "hello" }),
		operation: "text-to-speech",
	});
	assert.equal(result.kind, "json");
	if (result.kind !== "json") return;
	assert.equal(result.status, 502);
	assert.match(JSON.stringify(result.body), /exceeds 3 bytes/);
});

test("per-model pre-seeded bench leaves other models available", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	saveAccountState(
		h.db,
		"acct-a",
		createAccountState({
			models: [
				[
					modelId("bench-model"),
					createModelState({ retryAfter: Date.now() + 60_000, reason: "quota" }),
				],
			],
		}),
	);
	const blocked = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/bench-model")));
	assert.equal(blocked.kind, "json");
	if (blocked.kind === "json") assert.equal(blocked.status, 429);
	const ok = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/free-model")));
	assert.equal(ok.kind, "json");
	if (ok.kind === "json") assert.equal(ok.status, 200);
});
