import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent } from "undici";
import { createAntigravityAdapter } from "../../src/providers/antigravity.ts";
import { createClaudeCodeAdapter } from "../../src/providers/claude-code.ts";
import { fetchOpencodeGoQuota } from "../../src/providers/opencode.ts";
import { BUILTIN_PROVIDERS } from "../../src/providers/registry.ts";
import type { OAuthService } from "../../src/oauth/service.ts";
import type { Connection, Credential } from "../../src/domain/types.ts";
import { DEFAULT_KEY_POLICY } from "../../src/domain/types.ts";
import { DirectError } from "../../src/domain/errors.ts";
import { startMockUpstream, type MockUpstream } from "../pipeline/helpers.ts";

const OAUTH_STUB: OAuthService = {
	accessToken: () => Promise.resolve("quota-access-token"),
	projectId: () => "proj-9",
	ensureProjectId: async () => "proj-9",
	beginLogin: () => ({ authorizeUrl: "", state: "" }),
	completeLogin: () => Promise.resolve({ providerId: "", connectionId: "" }),
};

const CONN: Connection = {
	id: "main",
	providerId: "antigravity",
	label: "main",
	keyPolicy: { ...DEFAULT_KEY_POLICY },
	proxy: "direct",
};

const CRED: Credential = {
	id: "oauth",
	connectionId: "antigravity/main",
	label: "main",
	credentialRef: "oauth",
	priority: 1,
	enabled: true,
};

function builtin(id: string) {
	const p = BUILTIN_PROVIDERS.find((b) => b.id === id);
	assert.ok(p !== undefined);
	return p;
}

test("antigravity fetchQuota maps quotaInfo per model and skips models without it", async () => {
	const mock = await startMockUpstream();
	try {
		mock.setScript(
			"quota-access-token",
			(_req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						models: {
							"gemini-3-flash": {
								quotaInfo: {
									remainingFraction: 0.25,
									resetTime: "2026-11-25T12:00:00Z",
								},
							},
							"gemini-3.1-pro": {},
							"gemini-2.5": {
								quotaInfo: { remainingFraction: 0 },
							},
						},
					}),
				);
			},
		);
		const adapter = createAntigravityAdapter(OAUTH_STUB);
		assert.ok(adapter.fetchQuota !== undefined);
		const windows = await adapter.fetchQuota({
			provider: builtin("antigravity"),
			connection: CONN,
			credential: CRED,
			baseUrl: mock.url,
			secret: () => "unused",
			dispatcher: undefined,
			signal: new AbortController().signal,
		});
		assert.equal(windows.length, 2);
		assert.deepEqual(windows[0], {
			scope: "gemini-3-flash",
			label: "gemini-3-flash",
			fractionLeft: 0.25,
			resetAt: Date.parse("2026-11-25T12:00:00Z"),
			kind: "model",
			group: "Gemini Models",
		});
		assert.equal(windows[1]?.scope, "gemini-2.5");
		assert.equal(windows[1]?.fractionLeft, 0);
		assert.equal(windows[1]?.resetAt, null);
		assert.equal(mock.hitCount("quota-access-token"), 2);
	} finally {
		await mock.close();
	}
});

test("antigravity fetchQuota adds group limits from the quota summary", async () => {
	const mock = await startMockUpstream();
	try {
		mock.setScript("quota-access-token", (req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			if (String(req.url).includes("retrieveUserQuotaSummary")) {
				res.end(
					JSON.stringify({
						groups: [
							{
								displayName: "Gemini Models",
								buckets: [
									{ bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", resetTime: "2026-12-02T01:00:00Z", remainingFraction: 0.5 },
									{ bucketId: "gemini-session", displayName: "Session Limit Remaining", window: "session", resetTime: "2026-11-25T06:00:00Z", remainingFraction: 0 },
								],
							},
							{
								displayName: "Claude and GPT models",
								buckets: [{ bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 }],
							},
						],
					}),
				);
				return;
			}
			res.end(
				JSON.stringify({
					models: {
						"claude-sonnet-4-6": { quotaInfo: { remainingFraction: 1 } },
						"gpt-oss-120b-medium": { quotaInfo: { remainingFraction: 1 } },
					},
				}),
			);
		});
		const adapter = createAntigravityAdapter(OAUTH_STUB);
		const windows = await adapter.fetchQuota!({
			provider: builtin("antigravity"),
			connection: CONN,
			credential: CRED,
			baseUrl: mock.url,
			secret: () => "unused",
			dispatcher: undefined,
			signal: new AbortController().signal,
		});
		const limits = windows.filter((w) => w.kind === "limit");
		assert.deepEqual(
			limits.map((w) => [w.scope, w.label, w.group, w.fractionLeft]),
			[
				["family:gemini", "Weekly", "Gemini Models", 0.5],
				["family:gemini", "Session", "Gemini Models", 0],
				["family:claude-gpt", "Weekly", "Claude and GPT models", 1],
			],
		);
		assert.equal(limits[0]?.resetAt, Date.parse("2026-12-02T01:00:00Z"));
		assert.deepEqual(
			windows.filter((w) => w.kind === "model").map((w) => w.group),
			["Claude and GPT models", "Claude and GPT models"],
		);
	} finally {
		await mock.close();
	}
});

test("antigravity fetchQuota keeps model quotas when the summary call fails", async () => {
	const mock = await startMockUpstream();
	try {
		mock.setScript("quota-access-token", (req, res) => {
			if (String(req.url).includes("retrieveUserQuotaSummary")) {
				res.writeHead(500);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ models: { "gemini-3-flash": { quotaInfo: { remainingFraction: 1 } } } }));
		});
		const adapter = createAntigravityAdapter(OAUTH_STUB);
		const windows = await adapter.fetchQuota!({
			provider: builtin("antigravity"),
			connection: CONN,
			credential: CRED,
			baseUrl: mock.url,
			secret: () => "unused",
			dispatcher: undefined,
			signal: new AbortController().signal,
		});
		assert.deepEqual(windows.map((w) => w.scope), ["gemini-3-flash"]);
	} finally {
		await mock.close();
	}
});

test("claude-code fetchQuota maps five_hour and seven_day windows", async () => {
	const agent = new MockAgent();
	agent.disableNetConnect();
	try {
		const pool = agent.get("https://api.anthropic.com");
		pool
			.intercept({ path: "/api/oauth/usage", method: "GET" })
			.reply(200, {
				five_hour: { utilization: 40, resets_at: "2026-11-25T18:00:00Z" },
				seven_day: { utilization: 80.5, resets_at: "2026-11-30T00:00:00Z" },
				seven_day_opus: null,
				ignored: { utilization: "not-a-number" },
			});
		const adapter = createClaudeCodeAdapter(OAUTH_STUB);
		assert.ok(adapter.fetchQuota !== undefined);
		const windows = await adapter.fetchQuota({
			provider: builtin("claude-code"),
			connection: { ...CONN, providerId: "claude-code" },
			credential: CRED,
			baseUrl: "https://api.anthropic.com/v1",
			secret: () => "unused",
			dispatcher: agent,
			signal: new AbortController().signal,
		});
		assert.equal(windows.length, 2);
		assert.deepEqual(windows[0], {
			scope: "*",
			label: "5-hour",
			fractionLeft: 0.6,
			resetAt: Date.parse("2026-11-25T18:00:00Z"),
			kind: "limit",
			group: "Claude",
		});
		assert.equal(windows[1]?.label, "7-day");
		assert.ok(Math.abs((windows[1]?.fractionLeft ?? 0) - 0.195) < 1e-9);
	} finally {
		await agent.close();
	}
});

test("opencode-go fetchQuota maps usage windows and surfaces entitlement errors", async () => {
	const agent = new MockAgent();
	agent.disableNetConnect();
	try {
		const pool = agent.get("https://opencode.ai");
		pool
			.intercept({ path: "/zen/go/v1/usage", method: "GET" })
			.reply(200, {
				requests: {
					status: "ok",
					percent: 30,
					resetsAt: "2026-11-26T00:00:00Z",
				},
				weekly: { status: "rate-limited", percent: 10, resetsAt: "bad-date" },
				skipped: { status: "paused", percent: 5, resetsAt: "2026-11-26T00:00:00Z" },
			});
		const windows = await fetchOpencodeGoQuota({
			provider: builtin("opencode-go"),
			secret: () => "oc-key",
			dispatcher: agent,
			signal: new AbortController().signal,
		});
		assert.equal(windows.length, 2);
		assert.deepEqual(windows[0], {
			scope: "*",
			label: "requests",
			fractionLeft: 0.7,
			resetAt: Date.parse("2026-11-26T00:00:00Z"),
			kind: "limit",
			group: "OpenCode Go",
		});
		assert.equal(windows[1]?.label, "weekly");
		assert.equal(windows[1]?.fractionLeft, 0);
		assert.equal(windows[1]?.resetAt, null);

		pool
			.intercept({ path: "/zen/go/v1/usage", method: "GET" })
			.reply(403, { error: { type: "EntitlementError", message: "subscription required" } });
		await assert.rejects(
			fetchOpencodeGoQuota({
				provider: builtin("opencode-go"),
				secret: () => "oc-key",
				dispatcher: agent,
				signal: new AbortController().signal,
			}),
			(e: unknown) => {
				assert.ok(e instanceof DirectError);
				assert.ok(e.message.includes("subscription required"), e.message);
				assert.ok(e.message.length <= 200, e.message);
				return true;
			},
		);
	} finally {
		await agent.close();
	}
});
