import type { Call, CallRecorderEvent } from "./types.ts";

// One /api/logs/stream per tab, shared by every screen that wants live
// updates, and closed while the tab is hidden. Browsers allow six HTTP/1.1
// connections per host across all tabs, and an open SSE stream holds one for
// good; one stream per subscriber let a few background tabs stall every
// request on the dashboard.

export type LogsStreamHandlers = {
	onUpsert: (call: Call, revision: string) => void;
	onDelete?: (ids: string[], revision: string) => void;
	onError?: () => void;
	// The stream reopened after a gap (hidden tab, dropped connection) and
	// events may have been missed: refetch.
	onResync?: () => void;
};

export type StreamSource = {
	addEventListener(type: string, fn: (event: Event) => void): void;
	close(): void;
};

export type LogsHubDeps = {
	open: () => StreamSource;
	isHidden: () => boolean;
	onVisibilityChange: (fn: () => void) => () => void;
};

export type LogsHub = { subscribe: (handlers: LogsStreamHandlers) => () => void };

export function createLogsHub(deps: LogsHubDeps): LogsHub {
	const subs = new Set<LogsStreamHandlers>();
	let source: StreamSource | null = null;
	let stopWatching: (() => void) | null = null;
	let missedEvents = false;

	const each = (fn: (h: LogsStreamHandlers) => void) => {
		for (const h of [...subs]) fn(h);
	};

	const dispatch = (event: Event) => {
		let data: CallRecorderEvent;
		try {
			data = JSON.parse((event as MessageEvent).data) as CallRecorderEvent;
		} catch {
			return; // Malformed event; ignore.
		}
		if (data.type === "upsert") each((h) => h.onUpsert(data.call, data.revision));
		if (data.type === "delete") each((h) => h.onDelete?.(data.ids, data.revision));
	};

	const connect = () => {
		if (source !== null || deps.isHidden()) return;
		const s = deps.open();
		s.addEventListener("upsert", dispatch);
		s.addEventListener("delete", dispatch);
		s.addEventListener("open", () => {
			if (!missedEvents) return;
			missedEvents = false;
			each((h) => h.onResync?.());
		});
		s.addEventListener("error", () => {
			missedEvents = true;
			each((h) => h.onError?.());
		});
		source = s;
	};

	const disconnect = () => {
		source?.close();
		source = null;
	};

	const onVisibility = () => {
		if (!deps.isHidden()) return connect();
		if (source !== null) missedEvents = true;
		disconnect();
	};

	return {
		subscribe(handlers) {
			subs.add(handlers);
			stopWatching ??= deps.onVisibilityChange(onVisibility);
			connect();
			return () => {
				subs.delete(handlers);
				if (subs.size > 0) return;
				disconnect();
				stopWatching?.();
				stopWatching = null;
				missedEvents = false;
			};
		},
	};
}
