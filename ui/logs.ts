import type { LogEntry } from "./types.ts";

const CAP = 200;
const TERMINAL = new Set(["success", "error", "cancelled"]);

const entries = new Map<number, LogEntry>();
const listeners = new Set<(entries: LogEntry[]) => void>();
const terminalListeners = new Set<() => void>();
let started = false;

function newestFirst(): LogEntry[] {
	return [...entries.values()].sort((a, b) => b.sequence - a.sequence).slice(0, CAP);
}

function emit(): void {
	const list = newestFirst();
	for (const fn of listeners) fn(list);
}

function apply(entry: LogEntry): void {
	entries.set(entry.sequence, entry);
	if (entries.size > CAP) {
		const oldest = entries.keys().next().value;
		if (oldest !== undefined) entries.delete(oldest);
	}
	if (TERMINAL.has(entry.status)) {
		for (const fn of terminalListeners) fn();
	}
	emit();
}

function ensure(): void {
	if (started || typeof EventSource === "undefined") return;
	started = true;
	const es = new EventSource("/api/logs/stream");
	es.addEventListener("snapshot", (ev) => {
		entries.clear();
		try {
			const list = JSON.parse((ev as MessageEvent).data) as LogEntry[];
			for (const e of list) entries.set(e.sequence, e);
		} catch {
			// malformed snapshot; keep prior state
		}
		emit();
	});
	es.addEventListener("upsert", (ev) => {
		try {
			const data = JSON.parse((ev as MessageEvent).data) as {
				type: string;
				entry: LogEntry;
			};
			if (data?.entry) apply(data.entry);
		} catch {
			// ignore malformed events
		}
	});
}

export function getLogEntries(): LogEntry[] {
	ensure();
	return newestFirst();
}

export function subscribeLogs(fn: (entries: LogEntry[]) => void): () => void {
	ensure();
	listeners.add(fn);
	fn(newestFirst());
	return () => listeners.delete(fn);
}

export function onTerminalLog(fn: () => void): () => void {
	ensure();
	terminalListeners.add(fn);
	return () => terminalListeners.delete(fn);
}
