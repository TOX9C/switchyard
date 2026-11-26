import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { localDay } from "../usage/day.ts";
import { registerProvidersApi } from "./api-providers.ts";
import { registerUsageApi } from "./api-usage.ts";
import { registerProxyApi } from "./api-proxy.ts";
import { registerOAuthApi } from "./api-oauth.ts";
import { registerQuotaApi } from "./api-quota.ts";
import { registerSettingsApi } from "./api-settings.ts";
import { installGuards } from "./guards.ts";
import { registerV1, type ServerDeps } from "./v1.ts";
import { isRecord, sendError } from "./validate.ts";

export type { ServerDeps } from "./v1.ts";

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".map": "application/json",
	".txt": "text/plain; charset=utf-8",
	".webmanifest": "application/manifest+json",
};

function insideDir(base: string, p: string): boolean {
	return p === base || p.startsWith(base + sep);
}

function registerOverviewAndLogs(app: FastifyInstance, deps: ServerDeps): void {
	app.get("/api/overview", async () => {
		const day = localDay(deps.now(), deps.tz);
		const snap = deps.logs.snapshot();
		return {
			today: deps.repo.usageTotals({ fromDay: day, toDay: day }),
			providers: deps.repo.listProviders().length,
			recent: snap.slice(-10).reverse(),
		};
	});

	// Finished requests from the on-disk archive, filtered and sorted.
	app.get("/api/logs", async (request) => {
		const q = (isRecord(request.query) ? request.query : {}) as Record<string, unknown>;
		const s = (k: string) => (typeof q[k] === "string" ? (q[k] as string) : undefined);
		const n = (k: string) => {
			const v = Number(s(k));
			return Number.isFinite(v) ? v : undefined;
		};
		const sort = s("sort");
		if (deps.archive === undefined) return { rows: [], total: 0, stats: { rows: 0, bytes: 0 } };
		const { rows, total } = deps.archive.list({
			q: s("q"),
			status: s("status"),
			providerId: s("provider"),
			model: s("model"),
			key: s("key"),
			client: s("client"),
			sort: sort === "latency" || sort === "tps" || sort === "tokens" ? sort : "time",
			dir: s("dir") === "asc" ? "asc" : "desc",
			limit: n("limit"),
			offset: n("offset"),
		});
		return { rows, total, stats: deps.archive.stats() };
	});

	app.get("/api/logs/facets", async () =>
		deps.archive === undefined ? { providers: [], models: [], keys: [], clients: [] } : deps.archive.facets(),
	);

	// One request with its conversation. A running request has no body yet.
	app.get("/api/logs/:requestId", async (request, reply) => {
		const id = (request.params as { requestId?: string }).requestId ?? "";
		const saved = deps.archive?.get(id) ?? null;
		if (saved !== null) return saved;
		const live = deps.logs.snapshot().find((e) => e.requestId === id);
		if (live !== undefined) return { entry: live, body: null };
		return sendError(reply, 404, "NOT_FOUND", "no such request in the logs");
	});

	app.get("/api/logs/stream", (request, reply) => {
		reply.hijack();
		const raw = reply.raw;
		raw.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			"x-accel-buffering": "no",
			connection: "keep-alive",
		});
		const send = (s: string) => {
			if (!raw.destroyed && !raw.writableEnded) raw.write(s);
		};
		send(`event: snapshot\ndata: ${JSON.stringify(deps.logs.snapshot())}\n\n`);
		const unsubscribe = deps.logs.subscribe((e) => {
			send(`event: upsert\ndata: ${JSON.stringify(e)}\n\n`);
		});
		const ping = setInterval(() => send(": ping\n\n"), 30_000);
		ping.unref();
		raw.on("close", () => {
			unsubscribe();
			clearInterval(ping);
		});
	});
}

function registerStatic(app: FastifyInstance, uiDir: string, hasUi: boolean): void {
	const notFound = { error: { code: "NOT_FOUND", message: "not found" } };

	app.get("/", async (_request, reply) => {
		if (!hasUi) return reply.code(404).send(notFound);
		const html = await readFile(join(uiDir, "index.html"));
		return reply
			.header("cache-control", "no-cache")
			.type("text/html; charset=utf-8")
			.send(html);
	});

	app.get("/assets/*", async (request, reply) => {
		if (!hasUi) return reply.code(404).send(notFound);
		const q = request.url.indexOf("?");
		const pathOnly = q === -1 ? request.url : request.url.slice(0, q);
		let rel: string;
		try {
			rel = decodeURIComponent(pathOnly);
		} catch {
			return reply.code(404).send(notFound);
		}
		const file = resolve(uiDir, rel.replace(/^\/+/, ""));
		if (!insideDir(uiDir, file)) return reply.code(404).send(notFound);
		let data: Buffer;
		try {
			data = await readFile(file);
		} catch {
			return reply.code(404).send(notFound);
		}
		return reply
			.header(
				"cache-control",
				"public, max-age=31536000, immutable",
			)
			.type(CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream")
			.send(data);
	});
}

export function buildServer(deps: ServerDeps): FastifyInstance {
	const app = Fastify({
		requestTimeout: 0,
		connectionTimeout: 0,
		bodyLimit: 64 * 1024 * 1024,
		logger: false,
		trustProxy: false,
	});
	// Only JSON bodies parse; anything else is a 415 before the handler runs.
	app.removeContentTypeParser("text/plain");

	// Uniform {error:{code,message}} shape for framework-level errors (bad JSON,
	// 404s, 415s, unexpected throws).
	app.setErrorHandler((error: FastifyError, _request, reply) => {
		const status = error.statusCode ?? 500;
		const code =
			status === 400
				? "INVALID_REQUEST"
				: status === 404
					? "NOT_FOUND"
					: status === 415
						? "UNSUPPORTED_MEDIA_TYPE"
						: "INTERNAL_ERROR";
		return reply.code(status).send({
			error: { code, message: status >= 500 ? "internal error" : error.message },
		});
	});

	installGuards(app, deps.allowedHosts);
	registerV1(app, deps);
	registerProvidersApi(app, deps);
	registerUsageApi(app, deps);
	registerProxyApi(app, deps);
	registerOAuthApi(app, deps);
	registerQuotaApi(app, deps);
	registerSettingsApi(app, deps);
	registerOverviewAndLogs(app, deps);

	const uiDir = resolve(
		deps.uiDir ?? fileURLToPath(new URL("../../dist/ui/", import.meta.url)),
	);
	const hasUi = existsSync(join(uiDir, "index.html"));
	registerStatic(app, uiDir, hasUi);

	return app;
}
