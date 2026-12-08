export type SseEvent = { event: string | null; data: string };

const encoder = new TextEncoder();

export function formatSse(event: SseEvent): string {
	let out = "";
	if (event.event !== null) out += `event: ${event.event}\n`;
	for (const line of event.data.split("\n")) out += `data: ${line}\n`;
	return `${out}\n`;
}

export function encodeSse(event: SseEvent): Uint8Array {
	return encoder.encode(formatSse(event));
}

export async function* parseSse(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	onProgress?: () => void,
): AsyncIterable<SseEvent> {
	const reader = stream.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	let buffer = "";
	let eventName: string | null = null;
	let dataLines: string[] = [];
	let pending: SseEvent | null = null;

	const feedLine = (line: string): void => {
		if (line === "") {
			if (dataLines.length > 0) {
				pending = { event: eventName, data: dataLines.join("\n") };
			}
			eventName = null;
			dataLines = [];
			return;
		}
		if (line.startsWith(":")) return;
		const colon = line.indexOf(":");
		const field = colon === -1 ? line : line.slice(0, colon);
		let value = colon === -1 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "data") dataLines.push(value);
		else if (field === "event") eventName = value;
	};

	const drainLine = function* (): Generator<SseEvent> {
		let newline = buffer.indexOf("\n");
		while (newline !== -1) {
			let line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			feedLine(line);
			if (pending !== null) {
				const event = pending;
				pending = null;
				yield event;
			}
			newline = buffer.indexOf("\n");
		}
	};

	try {
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		const decoder = new TextDecoder();
		for (;;) {
			const { done, value } = await reader.read();
			if (signal.aborted) return;
			if (done) break;
			if (value.byteLength > 0) onProgress?.();
			buffer += decoder.decode(value, { stream: true });
			yield* drainLine();
		}
		buffer += decoder.decode();
		yield* drainLine();
		if (buffer.length > 0) {
			let line = buffer;
			if (line.endsWith("\r")) line = line.slice(0, -1);
			feedLine(line);
		}
		if (pending !== null) yield pending;
		else if (dataLines.length > 0) {
			yield { event: eventName, data: dataLines.join("\n") };
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
}
