import { test } from "node:test";
import assert from "node:assert/strict";
import {
	createAccountChecker,
	getAccountHealth,
	markUnhealthy,
} from "../../src/accounts/health.ts";
import { DirectError } from "../../src/domain/errors.ts";
import { connectionKey } from "../../src/storage/repo.ts";
import type { OAuthService } from "../../src/oauth/service.ts";
import type { ProviderAdapter } from "../../src/providers/adapter.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	makeRepoEnv,
	type RepoEnv,
} from "../pipeline/helpers.ts";

function oauthOk(): OAuthService {
	return {
		accessToken: () => Promise.resolve("tok"),
		projectId: () => "proj",
		ensureProjectId: async () => "proj",
		beginLogin: () => ({ authorizeUrl: "", state: "" }),
		completeLogin: () => Promise.resolve({ providerId: "", connectionId: "" }),
	};
}

function oauthThrow(e: unknown): OAuthService {
	return {
		accessToken: () => Promise.reject(e),
		projectId: () => "proj",
		ensureProjectId: async () => "proj",
		beginLogin: () => ({ authorizeUrl: "", state: "" }),
		completeLogin: () => Promise.resolve({ providerId: "", connectionId: "" }),
	};
}

function adapterWith(
	listModels?: ProviderAdapter["listModels"],
): ProviderAdapter {
	return {
		prepareRequest: async () => {
			throw new Error("unused");
		},
		...(listModels === undefined ? {} : { listModels }),
	};
}

function seedOAuth(env: RepoEnv, providerId = "antigravity", connId = "main") {
	addProvider(env.repo, { id: providerId, baseUrl: "http://127.0.0.1:9" });
	const conn = addConnection(env.repo, { id: connId, providerId });
	addCredential(env.repo, conn, "oauth", "sealed");
	return conn;
}

function makeChecker(
	env: RepoEnv,
	over: {
		oauth?: OAuthService;
		adapter?: ProviderAdapter;
		now?: () => number;
	},
) {
	return createAccountChecker({
		repo: env.repo,
		adapters: { forProvider: () => over.adapter ?? adapterWith(async () => ["m1", "m2"]) },
		dispatcher: () => undefined,
		oauth: over.oauth ?? oauthOk(),
		now: over.now ?? (() => 5_000),
	});
}

test("checker: renewal 401 disables the account and surfaces a notification", async () => {
	const env = makeRepoEnv();
	try {
		seedOAuth(env);
		const checker = makeChecker(env, {
			oauth: oauthThrow(
				new DirectError(502, "UPSTREAM_ERROR", "token refresh rejected", {
					upstreamStatus: 401,
				}),
			),
		});
		const result = await checker.check("antigravity", "main");
		assert.equal(result, "unhealthy");
		const health = getAccountHealth(env.repo, "antigravity/main");
		assert.ok(health !== null);
		assert.match(health.reason, /401/);
		assert.equal(health.at, 5_000);
		assert.equal(health.dismissed, false);
		// Re-checking with the same reason keeps the original timestamp.
		await checker.check("antigravity", "main");
		assert.equal(getAccountHealth(env.repo, "antigravity/main")?.at, 5_000);
	} finally {
		env.cleanup();
	}
});

test("checker: network error during renewal is unknown and changes nothing", async () => {
	const env = makeRepoEnv();
	try {
		seedOAuth(env);
		markUnhealthy(env.repo, "antigravity/main", "earlier", 1);
		const checker = makeChecker(env, {
			oauth: oauthThrow(new TypeError("fetch failed")),
		});
		const result = await checker.check("antigravity", "main");
		assert.equal(result, "unknown");
		const health = getAccountHealth(env.repo, "antigravity/main");
		assert.equal(health?.reason, "earlier");
		assert.equal(health?.at, 1);
	} finally {
		env.cleanup();
	}
});

test("checker: healthy listing stores model rows and re-enables the account", async () => {
	const env = makeRepoEnv();
	try {
		seedOAuth(env);
		markUnhealthy(env.repo, "antigravity/main", "sign-in renewal failed (HTTP 401)", 1);
		const seen: unknown[] = [];
		const adapter = adapterWith(async (args) => {
			seen.push(args);
			return ["gemini-3", "gemini-3", "gemini-2.5"];
		});
		const checker = makeChecker(env, { adapter });
		const detail = await checker.checkDetail("antigravity", "main");
		assert.equal(detail.result, "healthy");
		assert.equal(detail.added, 2);
		assert.equal(detail.total, 2);
		assert.equal(getAccountHealth(env.repo, "antigravity/main"), null);
		// listModels received the connection and credential for renewal-aware use.
		assert.equal(seen.length, 1);
		const args = seen[0] as { connection?: { id: string }; credential?: { id: string } };
		assert.equal(args.connection?.id, "main");
		assert.equal(args.credential?.id, "oauth");
		const models = env.repo
			.listModels("antigravity")
			.filter((m) => m.connectionId === "antigravity/main");
		assert.deepEqual(
			models.map((m) => m.model).sort(),
			["gemini-2.5", "gemini-3"],
		);
	} finally {
		env.cleanup();
	}
});

test("checker: listModels 403 disables; non-OAuth providers are never checked", async () => {
	const env = makeRepoEnv();
	try {
		seedOAuth(env);
		const adapter = adapterWith(async () => {
			throw new DirectError(502, "UPSTREAM_ERROR", "forbidden", {
				upstreamStatus: 403,
			});
		});
		const checker = makeChecker(env, { adapter });
		assert.equal(await checker.check("antigravity", "main"), "unhealthy");
		assert.match(getAccountHealth(env.repo, "antigravity/main")?.reason ?? "", /403/);

		// A non-OAuth provider reports unknown and is left alone.
		addProvider(env.repo, { id: "nvidia", baseUrl: "http://127.0.0.1:9" });
		addConnection(env.repo, { id: "main", providerId: "nvidia" });
		assert.equal(await checker.check("nvidia", "main"), "unknown");
		assert.equal(getAccountHealth(env.repo, "nvidia/main"), null);

		// Unknown connections report unknown.
		assert.equal(await checker.check("antigravity", "ghost"), "unknown");
	} finally {
		env.cleanup();
	}
});

test("checker: empty model list disables; adapter without listModels stays enabled", async () => {
	const env = makeRepoEnv();
	try {
		seedOAuth(env);
		const empty = makeChecker(env, { adapter: adapterWith(async () => []) });
		assert.equal(await empty.check("antigravity", "main"), "unhealthy");
		assert.match(
			getAccountHealth(env.repo, "antigravity/main")?.reason ?? "",
			/empty model list/,
		);

		// Clear state, then an adapter without listModels marks healthy anyway.
		env.repo.deleteSetting("account.disabled.antigravity/main");
		const noList = makeChecker(env, { adapter: adapterWith() });
		assert.equal(await noList.check("antigravity", "main"), "healthy");
	} finally {
		env.cleanup();
	}
});

test("checkAll visits every OAuth connection and survives failures", async () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, { id: "antigravity", baseUrl: "http://127.0.0.1:9" });
		const c1 = addConnection(env.repo, { id: "a", providerId: "antigravity" });
		const c2 = addConnection(env.repo, { id: "b", providerId: "antigravity" });
		addCredential(env.repo, c1, "oauth", "s1");
		addCredential(env.repo, c2, "oauth", "s2");
		let calls = 0;
		const oauth: OAuthService = {
			accessToken: (_c, cred) => {
				calls++;
				return cred.id === "oauth" && calls === 1
					? Promise.reject(new TypeError("net down"))
					: Promise.resolve("tok");
			},
			projectId: () => "proj",
			ensureProjectId: async () => "proj",
			beginLogin: () => ({ authorizeUrl: "", state: "" }),
			completeLogin: () => Promise.resolve({ providerId: "", connectionId: "" }),
		};
		const checker = makeChecker(env, { oauth });
		await checker.checkAll();
		assert.equal(calls, 2);
		// Both are healthy (accessToken resolved for both after the first oddity).
		assert.equal(getAccountHealth(env.repo, connectionKey("antigravity", "a")), null);
		assert.equal(getAccountHealth(env.repo, connectionKey("antigravity", "b")), null);
	} finally {
		env.cleanup();
	}
});

test("checker: an account with no Antigravity project is disabled with that reason", async () => {
	const env = makeRepoEnv();
	try {
		seedOAuth(env);
		const adapter = adapterWith(async () => {
			throw new DirectError(
				400,
				"UPSTREAM_ERROR",
				"antigravity@main: Google returned no Antigravity project for this account",
				{ upstreamStatus: 400 },
			);
		});
		const checker = makeChecker(env, { adapter });
		assert.equal(await checker.check("antigravity", "main"), "unhealthy");
		const reason = getAccountHealth(env.repo, "antigravity/main")?.reason ?? "";
		assert.match(reason, /no Antigravity project/);
		assert.doesNotMatch(reason, /antigravity@main/);
	} finally {
		env.cleanup();
	}
});

test("checker: with auto-disable off a broken account is reported but stays in use", async () => {
	const env = makeRepoEnv();
	try {
		seedOAuth(env);
		const checker = createAccountChecker({
			repo: env.repo,
			adapters: { forProvider: () => adapterWith(async () => ["m1"]) },
			dispatcher: () => undefined,
			oauth: oauthThrow(new DirectError(502, "UPSTREAM_ERROR", "x", { upstreamStatus: 401 })),
			now: () => 5_000,
			autoDisable: () => false,
		});
		assert.equal(await checker.check("antigravity", "main"), "unhealthy");
		assert.equal(getAccountHealth(env.repo, "antigravity/main"), null);
	} finally {
		env.cleanup();
	}
});
