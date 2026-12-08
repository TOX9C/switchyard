// Runs mihomo as a child process for subscription-node egress: writes its
// config, starts it, waits for its controller, restarts it with capped
// backoff when it dies, and kills it on shutdown.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NodesEndpoint } from "./egress.ts";
import { buildMihomoConfig } from "./mihomo-config.ts";

export type MihomoState =
	| { status: "off"; reason: string }
	| { status: "starting" }
	| { status: "running"; pid: number }
	| { status: "failed"; error: string; at: number };

// What mihomo needs from Settings; null turns it off.
export type MihomoSettings = { subscriptionUrl: string; filter: string; excludeFilter: string };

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
	apply(settings: MihomoSettings | null): Promise<void>;
	stop(): Promise<void>;
	// GET on mihomo's loopback controller; throws unless running.
	controller(path: string, timeoutMs?: number): Promise<unknown>;
};

export const DEFAULT_MIXED_PORT = 7891;
export const DEFAULT_CONTROLLER_PORT = 9091;
const NO_SUBSCRIPTION = "no subscription configured";
// A run this long resets the restart backoff.
const STABLE_RUN_MS = 30_000;
const TAIL_LINES = 5;

export function resolveMihomoBin(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.SWITCHYARD_MIHOMO_BIN?.trim();
	if (configured !== undefined && configured !== "") return configured;
	return existsSync("/usr/local/bin/mihomo") ? "/usr/local/bin/mihomo" : "mihomo";
}

function writePrivate(path: string, content: string): void {
	writeFileSync(path, content, { mode: 0o600 });
	chmodSync(path, 0o600);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function exited(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function kill(child: ChildProcess): Promise<void> {
	const done = exited(child);
	child.kill("SIGTERM");
	const forced = setTimeout(() => child.kill("SIGKILL"), 3_000);
	await done;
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
	let tail: string[] = [];

	const controller = async (path: string, timeoutMs = 5_000): Promise<unknown> => {
		const res = await fetch(`http://127.0.0.1:${controllerPort}${path}`, {
			headers: { authorization: `Bearer ${secret}` },
			signal: AbortSignal.timeout(timeoutMs),
		});
		const text = await res.text();
		if (!res.ok) throw new Error(`mihomo controller ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
		return text === "" ? null : (JSON.parse(text) as unknown);
	};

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

	const waitReady = async (gen: number, proc: ChildProcess): Promise<void> => {
		const deadline = now() + readyTimeoutMs;
		while (gen === generation && proc.exitCode === null && proc.signalCode === null) {
			try {
				await controller("/version", 1_000);
				if (gen !== generation || proc.pid === undefined) return;
				state = { status: "running", pid: proc.pid };
				return;
			} catch {
				if (now() >= deadline) {
					fail(`mihomo controller did not answer within ${readyTimeoutMs} ms`);
					proc.kill("SIGKILL");
					return;
				}
				await sleep(200);
			}
		}
	};

	const start = (gen: number): void => {
		state = { status: "starting" };
		tail = [];
		const startedAt = now();
		const proc = spawn(bin, ["-d", dir, "-f", configPath], { stdio: ["ignore", "pipe", "pipe"] });
		child = proc;
		const remember = (chunk: Buffer): void => {
			const lines = chunk.toString("utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "");
			tail = [...tail, ...lines].slice(-TAIL_LINES);
		};
		proc.stdout?.on("data", remember);
		proc.stderr?.on("data", remember);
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
			const last = tail.at(-1);
			if (state.status !== "failed") {
				fail(`mihomo exited (${signal ?? `code ${code}`})${last === undefined ? "" : `: ${last}`}`);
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
		child = null;
		if (running !== null) await kill(running);
	};

	// The cached subscription belongs to one URL; drop it when the URL changes.
	const resetCacheOnNewUrl = (url: string): void => {
		const marker = join(dir, "subscription.url-sha256");
		const digest = createHash("sha256").update(url).digest("hex");
		const previous = existsSync(marker) ? readFileSync(marker, "utf8") : null;
		if (previous === digest) return;
		rmSync(join(dir, "subscription.yaml"), { force: true });
		writePrivate(marker, digest);
	};

	process.once("exit", () => child?.kill("SIGKILL"));

	return {
		state: () => state,
		nodes() {
			switch (state.status) {
				case "running":
					return { kind: "ready", proxyUrl: `http://127.0.0.1:${mixedPort}` };
				case "off":
					return { kind: "unavailable", reason: `mihomo not running (${state.reason})` };
				case "starting":
					return { kind: "unavailable", reason: "mihomo is starting" };
				case "failed":
					return { kind: "unavailable", reason: `mihomo failed: ${state.error}` };
			}
		},
		async apply(settings) {
			await halt();
			failures = 0;
			if (settings === null) {
				state = { status: "off", reason: NO_SUBSCRIPTION };
				return;
			}
			try {
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				resetCacheOnNewUrl(settings.subscriptionUrl);
				writePrivate(configPath, buildMihomoConfig({ mixedPort, controllerPort, secret, ...settings }));
			} catch (error) {
				fail(`cannot write mihomo config: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
			start(generation);
		},
		async stop() {
			await halt();
			state = { status: "off", reason: "Switchyard is shutting down" };
		},
		controller(path, timeoutMs) {
			if (state.status !== "running") return Promise.reject(new Error("mihomo is not running"));
			return controller(path, timeoutMs);
		},
	};
}
