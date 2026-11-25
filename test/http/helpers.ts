import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { buildServer, type ServerDeps } from "../../src/http/server.ts";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { createRepo, type Repo } from "../../src/storage/repo.ts";
import { createLogStore, type LogStore } from "../../src/logs/store.ts";
import { createGenericAdapter, type AdapterRegistry } from "../../src/providers/adapter.ts";
import type { OAuthService } from "../../src/oauth/service.ts";
import { AFFINITY_TTL_MS, createAffinityStore } from "../../src/routing/affinity.ts";

export function realSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(t);
			reject(new Error("sleep aborted"));
		};
		const t = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		if (signal.aborted) {
			clearTimeout(t);
			reject(new Error("sleep aborted"));
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export type HttpEnv = {
	app: FastifyInstance;
	base: string;
	port: number;
	repo: Repo;
	logs: LogStore;
	db: DatabaseSync;
	dir: string;
	cleanup(): Promise<void>;
};

export type HttpEnvOptions = {
	allowedHosts?: string[];
	adapters?: AdapterRegistry;
	uiDir?: string;
	seed?: (repo: Repo) => void;
	now?: () => number;
	tz?: string;
	oauth?: OAuthService;
	// Extra ServerDeps fields (quota store/fetcher, account checker, pipeline
	// hooks) built once the repo and adapters exist.
	extras?: (ctx: {
		repo: Repo;
		adapters: AdapterRegistry;
		now: () => number;
	}) => Partial<ServerDeps>;
};

export async function makeHttpEnv(over: HttpEnvOptions = {}): Promise<HttpEnv> {
	const dir = mkdtempSync(join(tmpdir(), "od-http-"));
	const db = openDb(join(dir, "direct.sqlite"));
	const repo = createRepo(db, loadSecretBox(dir));
	over.seed?.(repo);
	const logs = createLogStore(200);
	const now = over.now ?? (() => Date.now());
	const adapters = over.adapters ?? { forProvider: () => createGenericAdapter() };
	const deps: ServerDeps = {
		repo,
		logs,
		adapters,
		dispatcher: () => undefined,
		now,
		random: () => Math.random(),
		sleep: realSleep,
		tz: over.tz ?? "UTC",
		allowedHosts: over.allowedHosts ?? [],
		uiDir: over.uiDir,
		oauth: over.oauth,
		affinity: createAffinityStore({ ttlMs: AFFINITY_TTL_MS, maxEntries: 10_000, now }),
		...over.extras?.({ repo, adapters, now }),
	};
	const app = buildServer(deps);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const port = (app.server.address() as AddressInfo).port;
	return {
		app,
		base: `http://127.0.0.1:${port}`,
		port,
		repo,
		logs,
		db,
		dir,
		async cleanup() {
			await app.close();
			db.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function postJson(
	base: string,
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<Response> {
	return fetch(`${base}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

export function putJson(
	base: string,
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<Response> {
	return fetch(`${base}${path}`, {
		method: "PUT",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}
