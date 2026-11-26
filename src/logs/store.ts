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

// The conversation behind a request, kept until the request finishes and is
// handed to the archive.
export type LogBodyPart = { request?: unknown; response?: unknown };

export interface LogStore {
	begin(e: Omit<LogEntry, "sequence">): number;
	attach(sequence: number, part: LogBodyPart): void;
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

const TERMINAL = new Set(["success", "error", "cancelled"]);

export function createLogStore(
	capacity: number,
	persist?: (entry: LogEntry, body: { request: unknown; response: unknown } | null) => void,
): LogStore {
	const bodies = new Map<number, { request: unknown; response: unknown }>();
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
			bodies.delete(oldest);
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
			if (TERMINAL.has(next.status) && !TERMINAL.has(cur.status)) {
				const body = bodies.get(sequence) ?? null;
				bodies.delete(sequence);
				try {
					persist?.(cloneEntry(next), body);
				} catch {
					// Archiving must never break the request that produced it.
				}
			}
			notify({ type: "upsert", entry: cloneEntry(next) });
		},
		attach(sequence, part) {
			if (persist === undefined || !entries.has(sequence)) return;
			const cur = bodies.get(sequence) ?? { request: null, response: null };
			bodies.set(sequence, {
				request: part.request !== undefined ? part.request : cur.request,
				response: part.response !== undefined ? part.response : cur.response,
			});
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
