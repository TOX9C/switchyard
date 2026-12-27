// Runs mihomo as a child process for subscription-node egress: writes its
// config, starts it, waits for its controller, restarts it with capped
// backoff when it dies, and kills it on shutdown.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, fetch as localFetch } from "undici";
import type { NodesEndpoint } from "./egress.ts";
import { AUTO_NODES_GROUP, buildMihomoConfig, NODES_GROUP, SECONDARY_SUBSCRIPTION_PROVIDER, SUBSCRIPTION_PROVIDER } from "./mihomo-config.ts";
import { MihomoControllerError, readNodes, testNodes, type NodesView } from "./mihomo-status.ts";

export type MihomoState =
	| { status: "off"; reason: string }
	| { status: "starting" }
	| { status: "running"; pid: number }
	| { status: "failed"; error: string; at: number };

// What mihomo needs from Settings; null turns it off.
export type MihomoSettings = {
	subscriptionUrl: string | null;
	secondarySubscriptionUrl?: string | null;
	filter: string;
	excludeFilter: string;
	selectedNode?: string | null;
};

export type MihomoSupervisorDeps = {
	dataDir: string;
	bin?: string;
	mixedPort?: number;
	controllerPort?: number;
	now?: () => number;
	restartDelayMs?: { initial: number; max: number };
	readyTimeoutMs?: number;
	log?: (line: string) => void;
};

export type MihomoSupervisor = {
	state(): MihomoState;
	nodes(): NodesEndpoint;
	apply(settings: MihomoSettings | null): Promise<boolean>;
	selectNode(name: string | null): Promise<void>;
	refreshSubscriptions(): Promise<void>;
	stop(): Promise<void>;
	readNodes(probe?: boolean): Promise<NodesView>;
	// Probes every node now, so Auto leaves a node that just failed.
	recheckNodes(): void;
	// GET on mihomo's loopback controller; throws unless running.
	controller(path: string, timeoutMs?: number): Promise<unknown>;
};

export const DEFAULT_MIXED_PORT = 7891;
export const DEFAULT_CONTROLLER_PORT = 9091;
const NO_SUBSCRIPTION = "no subscription configured";
// A run this long resets the restart backoff.
const STABLE_RUN_MS = 30_000;
const NODE_REFRESH_MS = 3_000;
// Requests fail while no node is ready, so look more often until one is.
const NODE_WAIT_MS = 250;
// Parallel calls fail together when a node drops; one probe answers them all.
const RECHECK_GAP_MS = 5_000;
const LOOPBACK = new Agent();

export function resolveMihomoBin(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.SWITCHYARD_MIHOMO_BIN?.trim();
	if (configured !== undefined && configured !== "") return configured;
	return existsSync("/usr/local/bin/mihomo") ? "/usr/local/bin/mihomo" : "mihomo";
}

function writePrivate(path: string, content: string): void {
	writeFileSync(path, content, { mode: 0o600 });
	chmodSync(path, 0o600);
}

async function kill(child: ChildProcess): Promise<void> {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	const done = Promise.withResolvers<void>();
	child.once("exit", () => done.resolve());
	child.kill("SIGTERM");
	const forced = setTimeout(() => child.kill("SIGKILL"), 3_000);
	await done.promise;
	clearTimeout(forced);
}

export function createMihomoSupervisor(deps: MihomoSupervisorDeps): MihomoSupervisor {
	const dir = join(deps.dataDir, "mihomo");
	const configPath = join(dir, "config.yaml");
	const bin = deps.bin ?? resolveMihomoBin();
	const mixedPort = deps.mixedPort ?? DEFAULT_MIXED_PORT;
	const controllerPort = deps.controllerPort ?? DEFAULT_CONTROLLER_PORT;
	const now = deps.now ?? (() => Date.now());
	const delays = deps.restartDelayMs ?? { initial: 1_000, max: 60_000 };
	const readyTimeoutMs = deps.readyTimeoutMs ?? 20_000;
	const log = deps.log ?? ((line: string) => console.error(`[mihomo] ${line}`));
	const secret = randomBytes(24).toString("base64url");

	let state: MihomoState = { status: "off", reason: NO_SUBSCRIPTION };
	let child: ChildProcess | null = null;
	// Bumped by apply/stop so a stale child's exit never restarts anything.
	let generation = 0;
	let restartTimer: NodeJS.Timeout | null = null;
	let failures = 0;
	let pending = Promise.resolve();
	let nodeReady = false;
	let readinessVersion = 0;
	let recheckedAt = -Infinity;
	let desiredNode: string | null = null;
	// The pick mihomo last accepted; undefined until this child has one. mihomo
	// restores its own cached pick on start, so Auto (null) must be sent too.
	let appliedDesired: string | null | undefined;
	let activeSettings: MihomoSettings | null = null;

	const controller = async (path: string, timeoutMs = 5_000): Promise<unknown> => {
		const res = await localFetch(`http://127.0.0.1:${controllerPort}${path}`, {
			dispatcher: LOOPBACK,
			headers: { authorization: `Bearer ${secret}` },
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) {
			await res.body?.cancel();
			throw new MihomoControllerError(res.status);
		}
		return res.json();
	};
	const refreshProvider = async (provider: string): Promise<void> => {
		const res = await localFetch(`http://127.0.0.1:${controllerPort}/providers/proxies/${encodeURIComponent(provider)}`, {
			method: "PUT",
			dispatcher: LOOPBACK,
			headers: { authorization: `Bearer ${secret}` },
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		});
		await res.body?.cancel();
		if (!res.ok) throw new MihomoControllerError(res.status);
	};

	const changeGroup = async (method: "PUT" | "DELETE", group: string, body: unknown, timeoutMs: number): Promise<void> => {
		const res = await localFetch(`http://127.0.0.1:${controllerPort}/proxies/${encodeURIComponent(group)}`, {
			method,
			dispatcher: LOOPBACK,
			headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
			body: JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
		await res.body?.cancel();
		if (!res.ok) throw new MihomoControllerError(res.status);
	};
	const putSelection = (name: string | null, timeoutMs = 5_000): Promise<void> =>
		changeGroup("PUT", NODES_GROUP, { name: name ?? AUTO_NODES_GROUP }, timeoutMs);
	// mihomo keeps Auto's answer for 10 s, even "no node" from before any had
	// loaded. Clearing its pick makes it choose again now.
	const repickAuto = (): Promise<void> => changeGroup("DELETE", AUTO_NODES_GROUP, {}, 2_000);

	const fail = (error: string): void => {
		state = { status: "failed", error, at: now() };
		log(error);
	};

	const scheduleRestart = (gen: number): void => {
		const delay = Math.min(delays.max, delays.initial * 2 ** failures);
		failures += 1;
		restartTimer = setTimeout(() => {
			restartTimer = null;
			if (gen === generation) start(gen);
		}, delay);
		restartTimer.unref?.();
	};

	const watchNodes = async (proc: ChildProcess): Promise<void> => {
		while (child === proc) {
			const version = readinessVersion;
			let ready = false;
			try {
				let view = await readNodes(controller);
				const wanted = desiredNode;
				if (appliedDesired !== wanted && (wanted === null || view.nodes.some((node) => node.name === wanted))) {
					await putSelection(wanted, 2_000);
					appliedDesired = wanted;
					view = await readNodes(controller);
				}
				if (view.current === null && wanted === null && view.nodes.some((node) => node.alive && node.delayMs !== null)) {
					await repickAuto();
					view = await readNodes(controller);
				}
				ready = view.current !== null;
			} catch { /* fail closed */ }
			if (child !== proc) return;
			// Preserve a newer on-demand status read if the UI finished one while polling.
			if (version === readinessVersion) nodeReady = ready;
			await sleep(nodeReady ? NODE_REFRESH_MS : NODE_WAIT_MS, undefined, { ref: false });
		}
	};

	const waitReady = async (gen: number, proc: ChildProcess): Promise<void> => {
		const deadline = now() + readyTimeoutMs;
		while (gen === generation && child === proc) {
			try {
				const [config, group, autoGroup] = await Promise.all([
					controller("/configs", 1_000),
					controller(`/proxies/${NODES_GROUP}`, 1_000),
					controller(`/proxies/${AUTO_NODES_GROUP}`, 1_000),
				]);
				if (gen !== generation || child !== proc || proc.pid === undefined) return;
				const missingReject = (g: unknown) =>
					g !== null && typeof g === "object" && (!("emptyFallback" in g) || g.emptyFallback !== "REJECT");
				if (missingReject(group) || missingReject(autoGroup)) {
					await enqueue(async () => {
						if (child !== proc) return;
						fail("mihomo needs a core that supports REJECT fallback (v1.19.32 or newer).");
						await halt();
					});
					return;
				}
				if (group === null || typeof group !== "object" || config === null || typeof config !== "object"
					|| !("port" in config) || config.port !== mixedPort) {
					throw new Error("mihomo HTTP proxy is not ready");
				}
				const wanted = desiredNode;
				try {
					await putSelection(wanted, 2_000);
					appliedDesired = wanted;
				} catch {
					appliedDesired = undefined; // watchNodes tries again
				}
				state = { status: "running", pid: proc.pid };
				void watchNodes(proc);
				return;
			} catch (error) {
				if (gen !== generation || child !== proc) return;
				if (now() >= deadline) {
					fail(error instanceof MihomoControllerError ? `mihomo controller did not become ready (HTTP ${error.status}).`
						: `mihomo did not start the controller and HTTP proxy on port ${mixedPort} within ${readyTimeoutMs} ms.`);
					proc.kill("SIGKILL");
					return;
				}
				await sleep(200);
			}
		}
	};

	const start = (gen: number): void => {
		state = { status: "starting" };
		nodeReady = false;
		const startedAt = now();
		// Child output may contain the tokenized subscription URL. Never log or serve it.
		const proc = spawn(bin, ["-d", dir, "-f", configPath], {
			stdio: "ignore",
			env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, TZ: process.env.TZ },
		});
		child = proc;
		const killOnExit = () => proc.kill("SIGKILL");
		process.once("exit", killOnExit);
		proc.once("close", () => process.removeListener("exit", killOnExit));
		// Only the current child's death changes state: halt() and a spawn
		// error both clear `child` first.
		proc.once("error", (error: NodeJS.ErrnoException) => {
			if (child !== proc) return;
			child = null;
			// A missing binary will not appear by retrying; wait for the next apply.
			fail(error.code === "ENOENT" ? `mihomo binary not found (${bin})` : `mihomo failed to start: ${error.message}`);
		});
		proc.once("exit", (code, signal) => {
			if (child !== proc) return;
			child = null;
			if (now() - startedAt >= STABLE_RUN_MS) failures = 0;
			if (state.status !== "failed") {
				fail(`mihomo exited (${signal ?? `code ${code}`})`);
			}
			scheduleRestart(gen);
		});
		if (proc.pid !== undefined) void waitReady(gen, proc);
	};

	const halt = async (): Promise<void> => {
		generation += 1;
		if (restartTimer !== null) {
			clearTimeout(restartTimer);
			restartTimer = null;
		}
		const running = child;
		nodeReady = false;
		child = null;
		if (running !== null) await kill(running);
	};

	// The cached subscription belongs to one URL; drop it when the URL changes.
	const resetCacheOnNewUrl = (id: string, url: string | null): void => {
		const marker = join(dir, `${id}.url-sha256`);
		if (url === null) {
			rmSync(join(dir, `${id}.yaml`), { force: true });
			rmSync(marker, { force: true });
			return;
		}
		const digest = createHash("sha256").update(url).digest("hex");
		const previous = existsSync(marker) ? readFileSync(marker, "utf8") : null;
		if (previous === digest) return;
		rmSync(join(dir, `${id}.yaml`), { force: true });
		writePrivate(marker, digest);
	};

	const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
		const result = pending.then(run);
		pending = result.then(() => {}, () => {});
		return result;
	};
	const applyConfig = async (settings: MihomoSettings | null): Promise<boolean> => {
		state = { status: "starting" };
		desiredNode = settings?.selectedNode ?? null;
		appliedDesired = undefined;
		await halt();
		failures = 0;
		try {
			rmSync(configPath, { force: true });
			if (settings !== null) {
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				chmodSync(dir, 0o700);
			}
			resetCacheOnNewUrl(SUBSCRIPTION_PROVIDER, settings?.subscriptionUrl ?? null);
			resetCacheOnNewUrl(SECONDARY_SUBSCRIPTION_PROVIDER, settings?.secondarySubscriptionUrl ?? null);
			if (settings === null) {
				activeSettings = null;
				state = { status: "off", reason: NO_SUBSCRIPTION };
				return true;
			}
			activeSettings = settings;
			writePrivate(configPath, buildMihomoConfig({ mixedPort, controllerPort, secret, ...settings }));
		} catch {
			fail("Cannot update the private mihomo config directory.");
			return false;
		}
		start(generation);
		return true;
	};

	const readNodesNow = async (probe: boolean): Promise<NodesView> => {
		const proc = child;
		if (state.status !== "running" || proc === null) throw new Error("mihomo is not running");
		const view = await (probe ? testNodes : readNodes)(controller);
		if (child === proc) {
			readinessVersion += 1;
			nodeReady = view.current !== null;
		}
		return view;
	};

	return {
		state: () => state,
		nodes() {
			switch (state.status) {
				case "running":
					return nodeReady
						? { kind: "ready", proxyUrl: `http://127.0.0.1:${mixedPort}` }
						: { kind: "unavailable", reason: "no healthy subscription node; check Settings → Network" };
				case "off":
					return { kind: "unavailable", reason: `mihomo not running (${state.reason})` };
				case "starting":
					return { kind: "unavailable", reason: "mihomo is starting" };
				case "failed":
					return { kind: "unavailable", reason: `mihomo failed: ${state.error}` };
			}
		},
		apply: (settings) => enqueue(() => applyConfig(settings)),
		async selectNode(name) {
			const proc = child;
			if (state.status !== "running" || proc === null) {
				desiredNode = name;
				appliedDesired = undefined;
				return;
			}
			await putSelection(name);
			desiredNode = name;
			appliedDesired = name;
			const view = await readNodes(controller);
			if (child === proc) {
				readinessVersion += 1;
				nodeReady = view.current !== null;
			}
		},
		refreshSubscriptions: () => enqueue(async () => {
			if (state.status !== "running" || activeSettings === null) throw new Error("mihomo is not running");
			const providers = [
				[SUBSCRIPTION_PROVIDER, activeSettings.subscriptionUrl],
				[SECONDARY_SUBSCRIPTION_PROVIDER, activeSettings.secondarySubscriptionUrl ?? null],
			] as const;
			for (const [provider, url] of providers) {
				if (url !== null) await refreshProvider(provider);
			}
			await readNodesNow(true);
		}),
		stop: () => enqueue(async () => {
			state = { status: "off", reason: "Switchyard is shutting down" };
			await halt();
		}),
		readNodes: (probe = false) => readNodesNow(probe),
		recheckNodes() {
			if (state.status !== "running" || now() - recheckedAt < RECHECK_GAP_MS) return;
			recheckedAt = now();
			readNodesNow(true).catch(() => {}); // the 60 s probe still runs
		},
		controller(path, timeoutMs) {
			if (state.status !== "running") return Promise.reject(new Error("mihomo is not running"));
			return controller(path, timeoutMs);
		},
	};
}
