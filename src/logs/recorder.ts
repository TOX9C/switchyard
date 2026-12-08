// Ported from omniroute/src/lib/usage/callLogs.ts @ d3f06ea6 (index row written
// at start, updated per state change, artifact published after the call ends,
// throttled retention after each save), reshaped to the CallRecorder contract
// and SSE subscribers instead of polling.
import type { DatabaseSync } from "node:sqlite";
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
	prepareArtifactForStorage,
	writeArtifactFile,
} from "./artifact.ts";
import {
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

export type CallRecorder = {
	begin(call: Call): Call;
	update(id: string, patch: CallPatch): Call | null;
	addAttempt(id: string, attempt: Attempt): Call | null;
	finish(id: string, final: CallFinish, artifact: CallArtifact | null, usage?: UsageCall): Call | null;
	subscribe(listener: (event: CallRecorderEvent) => void): () => void;
	flush(): Promise<void>;
};

const RETENTION_THROTTLE_MS = 60_000;

export function createCallRecorder(options: CallRecorderOptions): CallRecorder {
	const { db, dataDir } = options;
	const now = options.now ?? (() => Date.now());
	const listeners = new Set<(event: CallRecorderEvent) => void>();
	const pendingWrites = new Set<Promise<void>>();
	let lastRetentionAt = Number.NEGATIVE_INFINITY;
	let retentionInFlight = false;
	let retentionTimer: NodeJS.Timeout | null = null;

	function emit(event: CallRecorderEvent): void {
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

	function scheduleArtifactWrite(call: Call, artifact: CallArtifact): void {
		const write = (async () => {
			try {
				const relativePath = artifactRelativePath(call.startedAt, call.id);
				const stored = prepareArtifactForStorage(call, artifact);
				const result = writeArtifactFile(dataDir, relativePath, stored);
				setArtifact(db, call.id, result.relativePath, result.bytes, result.sha256);
			} catch (error) {
				console.error(
					`[logs] failed to write call artifact for ${call.id}:`,
					error instanceof Error ? error.message : error,
				);
			}
		})();
		pendingWrites.add(write);
		void write.then(
			() => pendingWrites.delete(write),
			() => pendingWrites.delete(write),
		);
	}

	function scheduleRetention(): void {
		if (retentionTimer !== null) return;
		const elapsed = now() - lastRetentionAt;
		if (elapsed >= RETENTION_THROTTLE_MS) {
			void runRetentionPass();
			return;
		}
		retentionTimer = setTimeout(() => {
			retentionTimer = null;
			void runRetentionPass();
		}, RETENTION_THROTTLE_MS - elapsed).unref();
	}

	function runRetentionPass(): void {
		if (retentionInFlight) return;
		retentionInFlight = true;
		try {
			lastRetentionAt = now();
			const result = runRetention(db, dataDir, options.retention ?? {}, now());
			if (result.deletedIds.length > 0) {
				emit({ type: "delete", ids: result.deletedIds });
			}
		} catch (error) {
			console.error(
				"[logs] retention pass failed:",
				error instanceof Error ? error.message : error,
			);
		} finally {
			retentionInFlight = false;
		}
	}

	cancelStaleCalls();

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
			if (artifact !== null) scheduleArtifactWrite(call, artifact);
			scheduleRetention();
			return call;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async flush() {
			while (pendingWrites.size > 0) {
				await Promise.allSettled([...pendingWrites]);
			}
		},
	};
}
