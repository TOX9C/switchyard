import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Connection } from "./domain/types.ts";
import { buildServer } from "./http/server.ts";
import { createLogStore } from "./logs/store.ts";
import { closeDispatchers, dispatcherFor, resolveRepoProxy } from "./net/proxy.ts";
import { createOAuthService } from "./oauth/service.ts";
import { createProductionAdapters, seedBuiltinModels } from "./providers/registry.ts";
import { createReasoningCache } from "./reasoning/cache.ts";
import { AFFINITY_TTL_MS, createAffinityStore } from "./routing/affinity.ts";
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
	const logs = createLogStore(200);

	const dispatcher = (c: Connection) => dispatcherFor(resolveRepoProxy(repo, c));
	const oauth = createOAuthService({ repo, now: Date.now, dispatcher });
	const adapters = createProductionAdapters(oauth);

	const app = buildServer({
		repo,
		logs,
		adapters,
		dispatcher,
		now: Date.now,
		random: Math.random,
		sleep,
		tz,
		allowedHosts,
		oauth,
		reasoning: createReasoningCache({ maxEntries: 500, ttlMs: 3_600_000, now: Date.now }),
		affinity: createAffinityStore({ ttlMs: AFFINITY_TTL_MS, maxEntries: 10_000, now: Date.now }),
	});

	await app.listen({ port, host });
	console.log(`omniroute-direct listening on http://${host}:${port}`);

	let closing = false;
	const shutdown = () => {
		if (closing) return;
		closing = true;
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
