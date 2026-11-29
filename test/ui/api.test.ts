import assert from "node:assert/strict";
import { test } from "node:test";
import { callToListItem } from "../../ui/api/logs.ts";
import {
	accountEmail,
	accountKeyTail,
	accountTitle,
	accountTokenExpiresAt,
} from "../../ui/api/providers.ts";
import type { AccountView, Call } from "../../ui/api/types.ts";

function account(overrides: Partial<AccountView> = {}): AccountView {
	return {
		id: "nvidia--main--key",
		provider: "nvidia",
		label: "main",
		priority: 0,
		enabled: true,
		credential: { kind: "api-key", keyTail: "…1234" },
		bench: null,
		models: [],
		availableModels: [],
		lastUsedAt: null,
		...overrides,
	};
}

test("account display helpers read the credential union", () => {
	const apiKey = account();
	assert.equal(accountTitle(apiKey), "main");
	assert.equal(accountKeyTail(apiKey), "…1234");
	assert.equal(accountEmail(apiKey), null);
	assert.equal(accountTokenExpiresAt(apiKey), null);

	const oauth = account({
		credential: { kind: "oauth", email: "me@example.com", expiresAt: 1_800_000_000_000 },
	});
	assert.equal(accountEmail(oauth), "me@example.com");
	assert.equal(accountTokenExpiresAt(oauth), 1_800_000_000_000);
	assert.equal(accountKeyTail(oauth), null);

	const unknown = account({ credential: { kind: "unknown" } });
	assert.equal(accountKeyTail(unknown), null);
	assert.equal(accountEmail(unknown), null);
	assert.equal(accountTokenExpiresAt(unknown), null);

	assert.equal(accountTitle(account({ label: "" })), "nvidia--main--key");
});

function call(overrides: Partial<Call> = {}): Call {
	return {
		id: "call-1",
		state: "done",
		startedAt: 1_000,
		firstByteAt: 1_200,
		endedAt: 3_000,
		client: "test",
		clientProtocol: "openai-chat",
		stream: true,
		provider: "nvidia",
		model: "m",
		sessionId: null,
		accountId: "a",
		accountLabel: "acct",
		sticky: null,
		status: 200,
		failure: null,
		errorSummary: null,
		tokens: null,
		attempts: [],
		...overrides,
	};
}

test("callToListItem mirrors the server-side toListItem math", () => {
	const now = 10_000;
	const item = callToListItem(
		call({
			endedAt: null,
			firstByteAt: 1_500,
			tokens: {
				quality: "complete",
				total: 100,
				input: { total: 60, uncached: 60, cacheRead: 0, cacheWrite: 0 },
				output: { total: 40, nonReasoning: 30, reasoning: 10 },
				unclassified: 0,
			},
			attempts: [
				{
					accountId: "a",
					accountLabel: "acct",
					startedAt: 1_000,
					endedAt: 2_000,
					status: 200,
					failure: null,
					errorSummary: null,
					benched: null,
				},
			],
		}),
		now,
	);
	assert.equal(item.attemptCount, 1);
	// Still running: duration runs to `now`, tps uses the same window.
	assert.equal(item.durationMs, 9_000);
	assert.equal(item.ttftMs, 500);
	assert.ok(item.tps !== null);
	assert.ok(Math.abs((item.tps ?? 0) - 40 / ((now - 1_500) / 1000)) < 1e-9);
	assert.equal(item.artifactBytes, null);
	assert.equal("attempts" in item, false);
});

test("callToListItem reports nulls honestly", () => {
	const item = callToListItem(call({ firstByteAt: null, endedAt: 2_000 }), 5_000);
	assert.equal(item.ttftMs, null);
	assert.equal(item.tps, null);
	assert.equal(item.durationMs, 1_000);
});
