// Ported from omniroute/src/lib/usage/callLogs.ts @ d3f06ea6 (index row written
// at start, updated per state change, artifact published after the call ends,
// throttled retention after each save), reshaped to the CallRecorder contract
// and SSE subscribers instead of polling.
import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { Attempt, Call, CallArtifact, CallState } from "../domain/call.ts";
import { withTransaction } from "../storage/db.ts";
import { recordCall, type UsageCall } from "../usage/rollup.ts";
import {
	callExists,
	insertAttemptRow,
	insertCall,
	readCall,
	setArtifact,
	updateCall,
	type CallPatch,
} from "./rows.ts";
import {
	artifactRelativePath,
	type CompressedArtifact,
	writeArtifactFile,
} from "./artifact.ts";
import { captureArtifactJob, type ArtifactJob } from "./capture.ts";
import {
	evictArtifactBytes,
	retentionBytes,
	runRetention,
	type RetentionOverrides,
} from "./retention.ts";

export type CallFinish = CallPatch & { state: CallState };

export type CallRecorderEvent =
	| { type: "upsert"; call: Call }
	| { type: "delete"; ids: string[] };

export type CallRecorderOptions = {
	db: DatabaseSync;
	dataDir: string;
	now?: () => number;
	retention?: RetentionOverrides;
};

function artifactCounters() {
	return { written: 0, disabled: 0, queueDrops: 0, workerFailures: 0, captureFailures: 0, publishFailures: 0, evicted: 0, overBudget: 0 };
}

export type CallRecorder = {
	artifactStats(): ReturnType<typeof artifactCounters>;
	begin(call: Call): Call;
	update(id: string, patch: CallPatch): Call | null;
	addAttempt(id: string, attempt: Attempt): Call | null;
	finish(id: string, final: CallFinish, artifact: CallArtifact | null, usage?: UsageCall): Call | null;
	subscribe(listener: (event: CallRecorderEvent) => void): () => void;
	reconcileRetention(): void;
	revision(): string;
	flush(): Promise<void>;
	close(): Promise<void>;
};

const RETENTION_THROTTLE_MS = 60_000;
const MAX_PENDING_ARTIFACTS = 8;

function compressInWorker(worker: Worker, job: ArtifactJob): Promise<CompressedArtifact | null> {
	const { promise, resolve, reject } = Promise.withResolvers<CompressedArtifact | null>();
	const cleanup = () => {
		worker.off("message", onMessage);
		worker.off("exit", onExit);
		worker.unref();
	};
	const onMessage = (result: CompressedArtifact | null) => {
		cleanup();
		resolve(result);
	};
	const onExit = () => {
		cleanup();
		reject(new Error("artifact worker exited"));
	};
	worker.once("message", onMessage);
	worker.once("exit", onExit);
	worker.ref();
	try {
		worker.postMessage(job);
	} catch (error) {
		cleanup();
		reject(error);
	}
	return promise;
}

export function createCallRecorder(options: CallRecorderOptions): CallRecorder {
	const { db, dataDir } = options;
	const now = options.now ?? (() => Date.now());
	const listeners = new Set<(event: CallRecorderEvent) => void>();
	// ponytail: one serial lane owns the budget ledger and all file mutations.
	let background = Promise.resolve();
	const stats = artifactCounters();
	let pendingArtifacts = 0;
	let worker: Worker | null = null;
	let closePromise: Promise<void> | null = null;
	// null until the first sweep (or after an uncertain write); fail closed.
	let storedBytes: number | null = null;
	let lastRetentionAt = Number.NEGATIVE_INFINITY;
	let retentionQueued = false;
	let retentionTimer: NodeJS.Timeout | null = null;
	const epoch = randomUUID();
	let revision = 0;

	function emit(event: CallRecorderEvent): void {
		revision++;
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// A broken subscriber must not break recording.
			}
		}
	}

	function emitUpsert(id: string): void {
		const call = readCall(db, id);
		if (call !== null) emit({ type: "upsert", call });
	}

	// Rows left pending/streaming by a previous process never finished: mark
	// them cancelled so the live list does not show ghosts after a restart.
	function cancelStaleCalls(): void {
		const rows = db
			.prepare("SELECT id FROM calls WHERE state IN ('pending', 'streaming')")
			.all() as Array<{ id: string }>;
		if (rows.length === 0) return;
		const at = now();
		for (const row of rows) {
			updateCall(db, row.id, { state: "cancelled", endedAt: at });
			emitUpsert(row.id);
		}
	}

	function enqueue(task: () => Promise<void>, failure: string): void {
		background = background.then(task).catch((error: unknown) => {
			console.error(`[logs] ${failure}:`, error instanceof Error ? error.message : error);
		});
	}

	function getWorker(): Worker {
		if (worker !== null) return worker;
		const thread = new Worker(new URL("./artifact-worker.ts", import.meta.url));
		// Worker errors are followed by exit, which rejects any in-flight job.
		thread.on("error", () => {});
		thread.once("exit", () => { worker = null; });
		worker = thread;
		return thread;
	}

	function scheduleArtifactWrite(call: Call, artifact: CallArtifact): void {
		let job: ArtifactJob | null;
		try {
			if (retentionBytes(db, options.retention) === 0) { stats.disabled++; return; }
			if (pendingArtifacts >= MAX_PENDING_ARTIFACTS) { stats.queueDrops++; return; }
			job = captureArtifactJob(call, artifact);
		} catch {
			stats.captureFailures++;
			return; // A payload that cannot be snapshotted must not break the call.
		}
		if (job === null) { stats.captureFailures++; return; }
		const { id, startedAt } = call;
		pendingArtifacts++;
		enqueue(async () => {
			try {
				if (storedBytes === null) { stats.publishFailures++; return; }
				if (!callExists(db, id)) return;
				let payload: CompressedArtifact | null;
				try {
					payload = await compressInWorker(getWorker(), job);
					if (payload === null) throw new Error("could not encode payload");
				} catch (error) {
					stats.workerFailures++;
					throw error;
				}
				const cap = retentionBytes(db, options.retention);
				const bytes = payload.compressed.byteLength;
				const reserve = bytes <= cap ? bytes : 0;
				const { freedBytes, evictedIds } = await evictArtifactBytes(db, dataDir, storedBytes + reserve - cap, emitUpsert);
				storedBytes -= freedBytes;
				stats.evicted += evictedIds.length;
				if (cap === 0) { stats.disabled++; return; }
				if (reserve === 0 || storedBytes + reserve > cap) { stats.overBudget++; return; }
				const relativePath = artifactRelativePath(startedAt, id);
				const prior = db.prepare("SELECT artifact_path, artifact_bytes FROM calls WHERE id = ?").get(id);
				const replaced = prior?.artifact_path === relativePath ? Number(prior.artifact_bytes ?? 0) : 0;
				try {
					await writeArtifactFile(dataDir, relativePath, payload.compressed);
					setArtifact(db, id, relativePath, bytes, payload.sha256);
				} catch (error) {
					stats.publishFailures++;
					// A failed publish may have left a temp file or an unindexed file.
					storedBytes = null;
					throw error;
				}
				stats.written++;
				storedBytes += bytes - replaced;
				emitUpsert(id);
			} finally {
				pendingArtifacts--;
			}
		}, `failed to write call artifact for ${id}`);
	}

	function scheduleRetention(): void {
		if (retentionQueued || retentionTimer !== null) return;
		const elapsed = now() - lastRetentionAt;
		if (elapsed >= RETENTION_THROTTLE_MS) {
			queueRetention();
			return;
		}
		retentionTimer = setTimeout(() => {
			retentionTimer = null;
			queueRetention();
		}, RETENTION_THROTTLE_MS - elapsed).unref();
	}

	function reconcileRetention(): void {
		if (closePromise !== null) return;
		if (retentionTimer !== null) {
			clearTimeout(retentionTimer);
			retentionTimer = null;
		}
		queueRetention();
	}

	function queueRetention(): void {
		if (retentionQueued) return;
		retentionQueued = true;
		enqueue(async () => {
			await setImmediate();
			// Once this pass reads settings, a change must queue a new pass.
			retentionQueued = false;
			lastRetentionAt = now();
			storedBytes = null;
			const result = await runRetention(db, dataDir, options.retention, lastRetentionAt, {
				onDelete: (ids) => emit({ type: "delete", ids }),
				onEvict: emitUpsert,
			});
			stats.evicted += result.deletedArtifacts;
			storedBytes = result.indexedBytes + result.orphanBytes;
		}, "retention pass failed");
	}

	async function flush(): Promise<void> {
		let current;
		do {
			current = background;
			await current;
		} while (current !== background);
	}

	cancelStaleCalls();
	queueRetention();

	return {
		begin(call) {
			insertCall(db, call);
			emitUpsert(call.id);
			return readCall(db, call.id) as Call;
		},
		update(id, patch) {
			if (!callExists(db, id)) return null;
			if (!updateCall(db, id, patch)) return null;
			emitUpsert(id);
			return readCall(db, id);
		},
		addAttempt(id, attempt) {
			if (!callExists(db, id)) return null;
			const row = db
				.prepare("SELECT COALESCE(MAX(ordinal), -1) + 1 AS next FROM call_attempts WHERE call_id = ?")
				.get(id) as { next: number };
			insertAttemptRow(db, id, row.next, attempt);
			emitUpsert(id);
			return readCall(db, id);
		},
		finish(id, final, artifact, usage) {
			const call = withTransaction(db, () => {
				if (!updateCall(db, id, final)) return null;
				if (usage !== undefined) recordCall(db, usage);
				return readCall(db, id);
			});
			if (call === null) return null;
			emit({ type: "upsert", call });
			if (closePromise === null) {
				scheduleRetention();
				if (artifact !== null) scheduleArtifactWrite(call, artifact);
			}
			return call;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		artifactStats: () => ({ ...stats }),
		revision: () => `${epoch}:${String(revision).padStart(16, "0")}`,
		reconcileRetention,
		flush,
		close() {
			if (closePromise !== null) return closePromise;
			if (retentionTimer !== null) {
				clearTimeout(retentionTimer);
				retentionTimer = null;
				queueRetention();
			}
			closePromise = flush().then(async () => {
				await worker?.terminate();
				listeners.clear();
			});
			return closePromise;
		},
	};
}
