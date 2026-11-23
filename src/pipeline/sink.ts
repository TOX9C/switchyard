import type { ServerResponse } from "node:http";

export interface ClientSink {
	readonly committed: boolean;
	start(status: number, headers: Record<string, string>): void;
	write(chunk: Uint8Array): void;
	end(): void;
}

// committed flips on the first write(), never on start(): headers alone do not
// commit the response to the client.
export function createNodeSink(res: ServerResponse): ClientSink {
	let status = 200;
	let headers: Record<string, string> = {};
	let started = false;
	let headSent = false;
	let committed = false;
	let ended = false;

	const sendHead = () => {
		if (headSent) return;
		headSent = true;
		res.writeHead(status, headers);
	};

	return {
		get committed() {
			return committed;
		},
		start(s, h) {
			if (started || ended) return;
			started = true;
			status = s;
			headers = { ...h };
		},
		write(chunk) {
			if (ended) return;
			committed = true;
			sendHead();
			res.write(chunk);
		},
		end() {
			if (ended) return;
			ended = true;
			sendHead();
			res.end();
		},
	};
}

export type MemorySink = ClientSink & {
	readonly status: number | null;
	readonly headers: Record<string, string>;
	readonly bodyText: string;
	readonly ended: boolean;
};

const textDecoder = new TextDecoder();

export function createMemorySink(): MemorySink {
	let status: number | null = null;
	let headers: Record<string, string> = {};
	let committed = false;
	let ended = false;
	const parts: string[] = [];

	return {
		get committed() {
			return committed;
		},
		get status() {
			return status;
		},
		get headers() {
			return { ...headers };
		},
		get bodyText() {
			return parts.join("");
		},
		get ended() {
			return ended;
		},
		start(s, h) {
			if (status !== null || ended) return;
			status = s;
			headers = { ...h };
		},
		write(chunk) {
			if (ended) return;
			committed = true;
			if (status === null) {
				status = 200;
				headers = {};
			}
			parts.push(textDecoder.decode(chunk, { stream: true }));
		},
		end() {
			if (ended) return;
			ended = true;
			parts.push(textDecoder.decode());
		},
	};
}
