import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Connection } from "./domain/types.ts";
import { buildServer } from "./http/server.ts";
import { openLogArchive } from "./logs/archive.ts";
import { createLogStore } from "./logs/store.ts";
import { closeDispatchers, dispatcherFor, resolveRepoProxy } from "./net/proxy.ts";
import { createOAuthService } from "./oauth/service.ts";
import { createProductionAdapters, seedBuiltinModels } from "./providers/registry.ts";
import { createReasoningCache } from "./reasoning/cache.ts";
import { createAffinityStore } from "./routing/affinity.ts";
import { readAppSettings } from "./settings/app.ts";
import { createQuotaSampler } from "./quota/sampler.ts";
import { createAccountChecker, createAccountHooks } from "./accounts/health.ts";
import { createQuotaFetcher } from "./quota/fetch.ts";
import { createQuotaStore } from "./quota/store.ts";
import { openDb } from "./storage/db.ts";
import { loadSecretBox } from "./storage/secrets.ts";
import { createRepo } from "./storage/repo.ts";

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolvePromise, reject) => {
		const onAbort = () => {
			clearTimeout(t);
			reject(new Error("sleep aborted"));
		};
		const t = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		if (signal.aborted) {
			clearTimeout(t);
			reject(new Error("sleep aborted"));
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export async function main(): Promise<void> {
	const port = Number(process.env.PORT ?? "20128");
	const host = process.env.HOST ?? "127.0.0.1";
	const dataDir = process.env.DATA_DIR ?? "./data";
	const tz = process.env.TZ ?? "Asia/Baghdad";
	const allowedHosts = (process.env.DIRECT_ALLOWED_HOSTS ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "");

	const db = openDb(join(dataDir, "direct.sqlite"));
	const repo = createRepo(db, loadSecretBox(dataDir));
	seedBuiltinModels(repo);
	// Finished requests and their conversations: 30 days, at most 5 GB.
	// The router keeps serving without it if the file cannot be opened.
	let archive: ReturnType<typeof openLogArchive> | undefined;
	try {
		archive = openLogArchive(
			join(dataDir, "logs.sqlite"),
			{ maxAgeMs: 30 * 86_400_000, maxBytes: 5 * 1024 ** 3 },
			Date.now,
		);
		const saved = archive;
		setInterval(() => saved.prune(), 3_600_000).unref();
	} catch (e) {
		console.error(`request log archive disabled: ${e instanceof Error ? e.message : String(e)}`);
	}
	const logs = createLogStore(200, archive === undefined ? undefined : (entry, body) => archive?.write(entry, body));

	const dispatcher = (c: Connection) => dispatcherFor(resolveRepoProxy(repo, c));
	const oauth = createOAuthService({ repo, now: Date.now, dispatcher });
	const adapters = createProductionAdapters(oauth);
	const quotaStore = createQuotaStore();
	const quotaFetcher = createQuotaFetcher({
		repo,
		adapters,
		dispatcher,
		oauth,
		store: quotaStore,
		now: Date.now,
		minIntervalMs: 60_000,
	});
	const accountChecker = createAccountChecker({
		repo,
		adapters,
		dispatcher,
		oauth,
		quota: quotaFetcher,
		now: Date.now,
		autoDisable: () => readAppSettings(repo).autoDisableAccounts,
	});
	const accountHooks = createAccountHooks({
		checker: accountChecker,
		fetcher: quotaFetcher,
	});

	const app = buildServer({
		repo,
		logs,
		archive,
		adapters,
		dispatcher,
		now: Date.now,
		random: Math.random,
		sleep,
		tz,
		allowedHosts,
		oauth,
		reasoning: createReasoningCache({ maxEntries: 500, ttlMs: 3_600_000, now: Date.now }),
		affinity: createAffinityStore({
			ttlMs: () => readAppSettings(repo).affinityMinutes * 60_000,
			maxEntries: 10_000,
			now: Date.now,
		}),
		quotaStore,
		quotaFetcher,
		accountChecker,
		onAccountAuthFailed: accountHooks.onAccountAuthFailed,
		onRateLimited: accountHooks.onRateLimited,
	});

	await app.listen({ port, host });
	console.log(`switchyard listening on http://${host}:${port}`);
	if (readAppSettings(repo).startupChecks) void accountChecker.checkAll().catch(() => {});
	const stopSampler = createQuotaSampler({
		refreshAll: () => quotaFetcher.refreshAll(),
		minutes: () => readAppSettings(repo).quotaSampleMinutes,
	}).start(Date.now);

	let closing = false;
	const shutdown = () => {
		if (closing) return;
		closing = true;
		stopSampler();
		void (async () => {
			await app.close();
			db.close();
			await closeDispatchers();
		})().finally(() => process.exit(0));
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

const invoked = process.argv[1] !== undefined
	? resolve(process.argv[1]) === fileURLToPath(import.meta.url)
	: false;
if (invoked) {
	main().catch((e) => {
		console.error(e);
		process.exit(1);
	});
}
