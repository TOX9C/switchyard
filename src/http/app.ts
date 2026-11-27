// Application composition: access guard + /health (server.ts), /v1 proxy
// routes, and the /api usage/logs/quota routes.
import type { FastifyInstance } from "fastify";
import type { UpstreamFetch } from "../net/proxy.ts";
import { createPipeline } from "../pipeline/index.ts";
import type { Pipeline, PipelineDeps } from "../pipeline/index.ts";
import { fileURLToPath } from "node:url";
import { usageRoutes } from "./api-usage.ts";
import { logRoutes } from "./api-logs.ts";
import { quotaApi } from "./api-quota.ts";
import { staticPlugin } from "./static.ts";
import { v1Routes } from "./v1.ts";
import { buildServer } from "./server.ts";

export type AppDeps = PipelineDeps & {
	dataDir: string;
	allowedHosts?: readonly string[];
	// Upstream fetch used by the quota sampler's quota-endpoint reads.
	upstreamFetch?: UpstreamFetch;
	// Injectable pipeline for tests; defaults to createPipeline(deps).
	pipeline?: Pipeline;
	// Dashboard bundle directory; defaults to <repo>/ui/dist.
	uiDir?: string;
};

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
	const app = buildServer({ allowedHosts: deps.allowedHosts ?? [] });
	const pipeline = deps.pipeline ?? createPipeline(deps);
	await app.register(v1Routes(pipeline));
	await app.register(usageRoutes(deps.db));
	await app.register(logRoutes({ recorder: deps.recorder, db: deps.db, dataDir: deps.dataDir }));
	await app.register(
		quotaApi({
			db: deps.db,
			secrets: deps.secrets,
			...(deps.upstreamFetch === undefined ? {} : { fetch: deps.upstreamFetch }),
			...(deps.oauthFetch === undefined ? {} : { oauthFetch: deps.oauthFetch }),
			...(deps.now === undefined ? {} : { now: deps.now }),
		}),
	);
	await app.register(
		staticPlugin(deps.uiDir ?? fileURLToPath(new URL("../../ui/dist/", import.meta.url))),
	);
	return app;
}
