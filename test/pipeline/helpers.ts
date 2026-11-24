import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import {
	connectionKey,
	createRepo,
	type Repo,
} from "../../src/storage/repo.ts";
import { createLogStore, type LogStore } from "../../src/logs/store.ts";
import { createMemorySink, type ClientSink } from "../../src/pipeline/sink.ts";
import { createGenericAdapter, type AdapterRegistry } from "../../src/providers/adapter.ts";
import type { PipelineDeps } from "../../src/pipeline/execute.ts";
import type {
	Connection,
	Credential,
	KeyPolicy,
	ProviderDefinition,
} from "../../src/domain/types.ts";
import { DEFAULT_KEY_POLICY } from "../../src/domain/types.ts";

// ---------------------------------------------------------------------------
// Mock upstream: a node:http server on an ephemeral port. Behavior is scripted
// per bearer secret (the credential's stored secret -> Authorization header).
// ---------------------------------------------------------------------------

export type MockCtx = { secret: string | null; body: string; url: string };
export type MockScript = (req: IncomingMessage, res: ServerResponse, ctx: MockCtx) => void;

export type RecordedHit = { secret: string | null; url: string; body: string };

export type MockUpstream = {
	url: string;
	port: number;
	requests: RecordedHit[];
	hitCount(secret: string): number;
	setScript(secret: string, fn: MockScript): void;
	setFallback(fn: MockScript): void;
	openSocketCount(): number;
	closedSocketCount(): number;
	close(): Promise<void>;
};

const encoder = new TextEncoder();

export function jsonScript(
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): MockScript {
	return (_req, res) => {
		res.writeHead(status, { "content-type": "application/json", ...headers });
		res.end(typeof body === "string" ? body : JSON.stringify(body));
	};
}

// Each entry is an SSE `data:` payload line (use "[DONE]" for the terminator).
export function sseScript(
	events: string[],
	opts: { status?: number; headers?: Record<string, string>; end?: boolean } = {},
): MockScript {
	return (_req, res) => {
		res.writeHead(opts.status ?? 200, {
			"content-type": "text/event-stream",
			...opts.headers,
		});
		for (const e of events) res.write(`data: ${e}\n\n`);
		if (opts.end !== false) res.end();
	};
}

// Writes raw chunks verbatim; optionally destroys the socket afterwards.
export function rawScript(
	chunks: string[],
	opts: { destroyAfter?: boolean } = {},
): MockScript {
	return (_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		let i = 0;
		const next = () => {
			if (i < chunks.length) {
				res.write(chunks[i++] as string, next);
			} else if (opts.destroyAfter) {
				res.socket?.destroy();
			} else {
				res.end();
			}
		};
		next();
	};
}

// Writes some chunks then holds the socket open until the client goes away.
export function hangScript(chunks: string[] = []): MockScript {
	return (_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const c of chunks) res.write(c);
	};
}

export function chatChunk(content: string, extra = ""): string {
	return `{"id":"chatcmpl-x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":${JSON.stringify(content)}}${extra},"finish_reason":null}]}`;
}

export function chatDoneChunk(finish = "stop"): string {
	return `{"id":"chatcmpl-x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":${JSON.stringify(finish)}}],"usage":{"prompt_tokens":3,"completion_tokens":2}}`;
}

export async function startMockUpstream(): Promise<MockUpstream> {
	const scripts = new Map<string, MockScript>();
	let fallback: MockScript = (_req, res) => {
		res.writeHead(500, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "no script for key" } }));
	};
	const requests: RecordedHit[] = [];
	const counts = new Map<string, number>();
	const sockets = new Set<import("node:net").Socket>();
	let closed = 0;

	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			const auth = req.headers.authorization ?? "";
			const secret = auth.startsWith("Bearer ") ? auth.slice(7) : null;
			// Gemini-style keys arrive in x-goog-api-key / x-api-key instead.
			const alt =
				(typeof req.headers["x-goog-api-key"] === "string"
					? req.headers["x-goog-api-key"]
					: typeof req.headers["x-api-key"] === "string"
						? req.headers["x-api-key"]
						: null) ?? null;
			const key = secret ?? alt;
			requests.push({ secret: key, url: req.url ?? "", body });
			counts.set(key ?? "", (counts.get(key ?? "") ?? 0) + 1);
			const script =
				(key !== null ? scripts.get(key) : undefined) ??
				scripts.get("*") ??
				fallback;
			script(req, res, { secret: key, body, url: req.url ?? "" });
		});
	});
	server.on("connection", (s) => {
		sockets.add(s);
		s.on("close", () => {
			sockets.delete(s);
			closed++;
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;

	return {
		url: `http://127.0.0.1:${port}`,
		port,
		requests,
		hitCount(secret: string) {
			return counts.get(secret) ?? 0;
		},
		setScript(secret, fn) {
			scripts.set(secret, fn);
		},
		setFallback(fn) {
			fallback = fn;
		},
		openSocketCount() {
			return sockets.size;
		},
		closedSocketCount() {
			return closed;
		},
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

// ---------------------------------------------------------------------------
// Repo fixture on a temp DB.
// ---------------------------------------------------------------------------

export type RepoEnv = {
	dir: string;
	db: DatabaseSync;
	repo: Repo;
	cleanup(): void;
};

export function makeRepoEnv(): RepoEnv {
	const dir = mkdtempSync(join(tmpdir(), "od-pipe-"));
	const db = openDb(join(dir, "direct.sqlite"));
	const repo = createRepo(db, loadSecretBox(dir));
	return {
		dir,
		db,
		repo,
		cleanup() {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function addProvider(
	repo: Repo,
	over: Partial<ProviderDefinition> = {},
): ProviderDefinition {
	const p: ProviderDefinition = {
		id: "nvidia",
		name: "NVIDIA NIM",
		kind: "openai-compatible",
		baseUrl: "http://127.0.0.1:9",
		defaultUpstreamProtocol: "openai-chat",
		...over,
	};
	repo.upsertProvider(p);
	return p;
}

export function addConnection(
	repo: Repo,
	over: Partial<Connection> & { providerId?: string } = {},
): Connection {
	const c: Connection = {
		id: "main",
		providerId: over.providerId ?? "nvidia",
		label: "Main",
		keyPolicy: { ...DEFAULT_KEY_POLICY },
		proxy: "direct",
		...over,
	};
	repo.upsertConnection(c);
	return c;
}

export function addCredential(
	repo: Repo,
	conn: Connection,
	id: string,
	secret: string,
	over: Partial<Credential> = {},
): Credential {
	const cred: Credential = {
		id,
		connectionId: connectionKey(conn.providerId, conn.id),
		label: over.label ?? id,
		credentialRef: `ref-${id}`,
		priority: over.priority ?? 1,
		enabled: over.enabled ?? true,
	};
	repo.upsertCredential(cred, secret);
	return cred;
}

export function setPolicy(conn: Connection, policy: Partial<KeyPolicy>): Connection {
	return { ...conn, keyPolicy: { ...conn.keyPolicy, ...policy } };
}

// ---------------------------------------------------------------------------
// Deps fixture: fake clock, recording sleep, memory logs, generic adapter.
// ---------------------------------------------------------------------------

export type FakeClock = {
	now: number;
	sleepCalls: number[];
	pendingSleeps: { ms: number; resolve: () => void; reject: (e: Error) => void }[];
	releaseSleep(): void;
	releaseAllSleeps(): void;
};

export type DepsEnv = {
	deps: PipelineDeps;
	clock: FakeClock;
	logs: LogStore;
};

export function makeDeps(
	repo: Repo,
	over: Partial<PipelineDeps> = {},
): DepsEnv {
	const clock: FakeClock = {
		now: 1_000_000,
		sleepCalls: [],
		pendingSleeps: [],
		releaseSleep() {
			const s = this.pendingSleeps.shift();
			s?.resolve();
		},
		releaseAllSleeps() {
			for (const s of this.pendingSleeps.splice(0)) s.resolve();
		},
	};
	const logs = createLogStore(200);
	const deps: PipelineDeps = {
		repo,
		adapters: { forProvider: () => createGenericAdapter() },
		dispatcher: () => undefined,
		now: () => clock.now,
		random: () => 0,
		sleep: (ms, signal) =>
			new Promise<void>((resolve, reject) => {
				clock.sleepCalls.push(ms);
				const onAbort = () => reject(new Error("sleep aborted"));
				if (signal.aborted) {
					reject(new Error("sleep aborted"));
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
				clock.pendingSleeps.push({
					ms,
					resolve: () => {
						signal.removeEventListener("abort", onAbort);
						resolve();
					},
					reject: (e) => {
						signal.removeEventListener("abort", onAbort);
						reject(e);
					},
				});
			}),
		logs,
		tz: "UTC",
		usage: (d, failed) => repo.addUsage(d, failed),
		...over,
	};
	return { deps, clock, logs };
}

export function chatRequestBody(model: string, stream = false): unknown {
	return {
		model,
		stream,
		messages: [{ role: "user", content: "say hi" }],
	};
}

export type RunResult = {
	sink: ReturnType<typeof createMemorySink>;
	controller: AbortController;
};

export function sseOkStream(model = "m"): string[] {
	return [chatChunk("Hello "), chatChunk("world"), chatDoneChunk()];
}

export { encoder as textEncoder };

// ---------------------------------------------------------------------------
// Forward proxy fixture: plain-HTTP forwarding plus CONNECT tunneling. When
// `expectAuth` is set, requests without that exact Proxy-Authorization value
// get a 407.
// ---------------------------------------------------------------------------

export type ForwardProxy = {
	url: string;
	port: number;
	seenAuth: (string | undefined)[];
	close(): Promise<void>;
};

export async function startForwardProxy(
	opts: { expectAuth?: string } = {},
): Promise<ForwardProxy> {
	const seenAuth: (string | undefined)[] = [];
	const check = (auth: string | undefined): boolean =>
		opts.expectAuth === undefined || auth === opts.expectAuth;

	const server = createServer((req, res) => {
		seenAuth.push(req.headers["proxy-authorization"]);
		if (!check(req.headers["proxy-authorization"])) {
			res.writeHead(407, { "proxy-authenticate": 'Basic realm="proxy"' });
			res.end();
			return;
		}
		let target: URL;
		try {
			target = new URL(req.url ?? "");
		} catch {
			res.writeHead(400);
			res.end();
			return;
		}
		const headers = { ...req.headers };
		delete headers["proxy-authorization"];
		delete headers["proxy-connection"];
		headers.host = target.host;
		const forward = httpRequest(
			{
				hostname: target.hostname,
				port: target.port,
				path: `${target.pathname}${target.search}`,
				method: req.method,
				headers,
			},
			(proxyRes) => {
				res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
				proxyRes.pipe(res);
			},
		);
		forward.on("error", () => {
			res.writeHead(502);
			res.end();
		});
		req.pipe(forward);
	});
	server.on("connect", (req, socket, head) => {
		seenAuth.push(req.headers["proxy-authorization"]);
		if (!check(req.headers["proxy-authorization"])) {
			socket.end(
				'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy"\r\n\r\n',
			);
			return;
		}
		const [host, port] = (req.url ?? "").split(":");
		const upstream = tcpConnect(Number(port), host ?? "", () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) upstream.write(head);
			upstream.pipe(socket);
			socket.pipe(upstream);
		});
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}`,
		port,
		seenAuth,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
