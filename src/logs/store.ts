import type { RequestLog } from "../domain/types.ts";
import type { KeyOutcome } from "../keys/outcome.ts";

export type AttemptRecord = {
	credentialLabel: string;
	connectionId?: string;
	outcome: KeyOutcome["kind"];
	httpStatus: number | null;
	cooldownUntil: number | null;
	waitedMs: number;
};

export type LogEntry = RequestLog & { attemptDetails: AttemptRecord[] };

export type LogEvent = { type: "upsert"; entry: LogEntry };

export interface LogStore {
	begin(e: Omit<LogEntry, "sequence">): number;
	update(sequence: number, patch: Partial<Omit<LogEntry, "sequence" | "requestId">>): void;
	snapshot(): LogEntry[];
	subscribe(fn: (e: LogEvent) => void): () => void;
}

function cloneEntry(e: LogEntry): LogEntry {
	return {
		...e,
		credentialLabels: [...e.credentialLabels],
		attemptDetails: e.attemptDetails.map((a) => ({ ...a })),
		error: e.error ? { ...e.error } : null,
	};
}

function clonePatch(
	patch: Partial<Omit<LogEntry, "sequence" | "requestId">>,
): Partial<Omit<LogEntry, "sequence" | "requestId">> {
	const out = { ...patch };
	if (patch.credentialLabels) out.credentialLabels = [...patch.credentialLabels];
	if (patch.attemptDetails) {
		out.attemptDetails = patch.attemptDetails.map((a) => ({ ...a }));
	}
	if (patch.error) out.error = { ...patch.error };
	return out;
}

export function createLogStore(capacity: number): LogStore {
	// Insertion-ordered map: iteration is oldest first because sequences only grow.
	const entries = new Map<number, LogEntry>();
	const subscribers = new Set<(e: LogEvent) => void>();
	let nextSequence = 1;

	function notify(e: LogEvent): void {
		for (const fn of [...subscribers]) {
			try {
				fn(e);
			} catch {
				// a throwing subscriber must not break the others or the caller
			}
		}
	}

	function evict(): void {
		while (entries.size > capacity) {
			const oldest = entries.keys().next().value;
			if (oldest === undefined) return;
			entries.delete(oldest);
		}
	}

	return {
		begin(e) {
			const sequence = nextSequence++;
			const entry: LogEntry = cloneEntry({ ...e, sequence });
			entries.set(sequence, entry);
			evict();
			notify({ type: "upsert", entry: cloneEntry(entry) });
			return sequence;
		},
		update(sequence, patch) {
			const cur = entries.get(sequence);
			if (!cur) return;
			const next: LogEntry = {
				...cur,
				...clonePatch(patch),
				sequence: cur.sequence,
				requestId: cur.requestId,
			};
			entries.set(sequence, next);
			notify({ type: "upsert", entry: cloneEntry(next) });
		},
		snapshot() {
			return [...entries.values()].map(cloneEntry);
		},
		subscribe(fn) {
			subscribers.add(fn);
			return () => {
				subscribers.delete(fn);
			};
		},
	};
}
