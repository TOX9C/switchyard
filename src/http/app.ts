// Application composition: access guard + /health (server.ts), /v1 proxy
// routes, and the /api usage/logs/quota routes.
import type { FastifyInstance } from "fastify";
import type { Server } from "node:http";
import { createQuotaSampler, type QuotaSampler } from "../quota/sampler.ts";
import type { UpstreamFetch } from "../net/egress.ts";
import { createPipeline } from "../pipeline/index.ts";
import type { Pipeline, PipelineDeps } from "../pipeline/index.ts";
import { fileURLToPath } from "node:url";
import { usageRoutes } from "./api-usage.ts";
import { pricingRoutes } from "./api-pricing.ts";
import { logRoutes } from "./api-logs.ts";
import { quotaApi } from "./api-quota.ts";
import { managementRoutes } from "./api-management.ts";
import { providerRoutes } from "./api-providers.ts";
import { accountRoutes } from "./api-accounts.ts";
import { settingsRoutes } from "./api-settings.ts";
import { egressRoutes, type EgressSettings } from "./api-egress.ts";
import type { MihomoSupervisor } from "../net/mihomo.ts";
import { oauthRoutes } from "./api-oauth.ts";
import { catalogRoutes } from "./api-catalog.ts";
import type { SignInFlow } from "../oauth/flow.ts";
import { overviewRoutes } from "./api-overview.ts";
import { staticPlugin } from "./static.ts";
import { v1Routes } from "./v1.ts";
import { mcpRoutes } from "./mcp.ts";
import { buildServer } from "./server.ts";
import { installCodexWebSockets } from "./codex-websocket.ts";
import type { CodexSocketFactory } from "../providers/codex-socket.ts";

export type AppDeps = PipelineDeps & {
	dataDir: string;
	allowedHosts?: readonly string[];
	network?: { settings: EgressSettings; supervisor: MihomoSupervisor };
	// Per-provider upstream fetch & proxy lookup from the egress router.
	fetchFor?: (provider: string) => UpstreamFetch;
	proxyFor?: (provider: string) => string | null;
	// Upstream fetch used by the quota sampler's quota-endpoint reads.
	upstreamFetch?: UpstreamFetch;
	quotaSampler?: Pick<QuotaSampler, "tick" | "lastFailure"> & Partial<Pick<QuotaSampler, "checkAccount" | "lastCheck">>;
	// Injectable pipeline for tests; defaults to createPipeline(deps).
	pipeline?: Pipeline;
	// Sign-in flow registry override for tests; defaults to SIGN_IN_FLOWS.
	flows?: readonly SignInFlow[];
	codexCallback?: Server;
	codexWebSockets?: boolean;
	codexSocket?: CodexSocketFactory;
	maxBodyBytes?: number;
	managementKey?: string;
	// Dashboard bundle directory; defaults to <repo>/ui/dist.
	uiDir?: string;
};

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
	const app = buildServer({
		allowedHosts: deps.allowedHosts ?? [],
		...(deps.maxBodyBytes === undefined ? {} : { bodyLimit: deps.maxBodyBytes }),
	});
	app.addHook("onClose", () => deps.recorder.close());
	const pipeline = deps.pipeline ?? createPipeline(deps);
	if (deps.codexWebSockets === true) {
		const codexProxy = deps.proxyFor === undefined ? undefined : () => deps.proxyFor!("codex");
		installCodexWebSockets(app, deps.db, pipeline, deps.allowedHosts ?? [], deps.codexSocket, deps.maxBodyBytes, codexProxy);
	}
	app.get("/api/diagnostics", async () => ({ artifacts: deps.recorder.artifactStats(), pipeline: pipeline.timings }));
	await app.register(v1Routes(pipeline));
	await app.register(mcpRoutes(pipeline, deps.db));
	await app.register(usageRoutes(deps.db));
	await app.register(
		pricingRoutes({
			db: deps.db,
			...(deps.now === undefined ? {} : { now: deps.now }),
		}),
	);
	await app.register(logRoutes({ recorder: deps.recorder, db: deps.db, dataDir: deps.dataDir }));
	const sampler = deps.quotaSampler ?? createQuotaSampler({
		db: deps.db,
		secrets: deps.secrets,
		fetch: deps.upstreamFetch,
		fetchFor: deps.fetchFor,
		oauthFetch: deps.oauthFetch,
		oauthFetchFor: deps.oauthFetchFor,
		now: deps.now,
	});
	await app.register(quotaApi({ db: deps.db, secrets: deps.secrets, sampler, now: deps.now }));
	await app.register(managementRoutes({
		db: deps.db,
		secrets: deps.secrets,
		sampler: { checkAccount: sampler.checkAccount ?? (async () => undefined) },
		now: deps.now,
		managementKey: deps.managementKey,
	}));
	const now = deps.now;
	await app.register(providerRoutes({
		db: deps.db,
		secrets: deps.secrets,
		executors: deps.executors,
		...(deps.oauthFetch === undefined ? {} : { oauthFetch: deps.oauthFetch }),
		...(deps.oauthFetchFor === undefined ? {} : { oauthFetchFor: deps.oauthFetchFor }),
		...(deps.network === undefined ? {} : { egress: deps.network.settings }),
		...(now === undefined ? {} : { now }),
	}));
	await app.register(catalogRoutes({ db: deps.db, secrets: deps.secrets, ...(now === undefined ? {} : { now }) }));
	await app.register(
		accountRoutes({
			sampler,
			executors: deps.executors,
			oauthFetch: deps.oauthFetch,
			oauthFetchFor: deps.oauthFetchFor,
			upstreamFetch: deps.upstreamFetch,
			fetchFor: deps.fetchFor,
			db: deps.db,
			secrets: deps.secrets,
			...(now === undefined ? {} : { now }),
		}),
	);
	await app.register(settingsRoutes({
		db: deps.db,
		reconcileRetention: deps.recorder.reconcileRetention,
		...(now === undefined ? {} : { now }),
	}));
	if (deps.network !== undefined) await app.register(egressRoutes(deps.network.settings, deps.network.supervisor));
	await app.register(
		oauthRoutes({
			db: deps.db,
			secrets: deps.secrets,
			...(deps.oauthFetch === undefined ? {} : { oauthFetch: deps.oauthFetch }),
			...(deps.oauthFetchFor === undefined ? {} : { oauthFetchFor: deps.oauthFetchFor }),
			...(deps.flows === undefined ? {} : { flows: deps.flows }),
			...(deps.codexCallback === undefined ? {} : { codexCallback: deps.codexCallback }),
			...(now === undefined ? {} : { now }),
		}),
	);
	await app.register(overviewRoutes({ db: deps.db, ...(now === undefined ? {} : { now }) }));
	await app.register(
		staticPlugin(deps.uiDir ?? fileURLToPath(new URL("../../ui/dist/", import.meta.url))),
	);
	return app;
}
