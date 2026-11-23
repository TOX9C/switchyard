import { readFileSync } from "node:fs";
import { parseSse, type SseEvent } from "../../src/protocols/sse.ts";
import { codecs, type ChatChunk } from "../../src/protocols/index.ts";

export function fixture(name: string): string {
	return readFileSync(new URL(`../fixtures/protocols/${name}`, import.meta.url), "utf8");
}

export function fixtureJson(name: string): unknown {
	return JSON.parse(fixture(name));
}

export function streamFrom(text: string, slice = Number.POSITIVE_INFINITY): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (let i = 0; i < bytes.length; i += slice) {
				controller.enqueue(bytes.slice(i, i + slice));
			}
			controller.close();
		},
	});
}

export const neverAbort = new AbortController().signal;

export async function collectSse(
	text: string,
	slice = Number.POSITIVE_INFINITY,
): Promise<SseEvent[]> {
	const events: SseEvent[] = [];
	for await (const event of parseSse(streamFrom(text, slice), neverAbort)) {
		events.push(event);
	}
	return events;
}

export async function chatChunksFrom(
	text: string,
	slice = Number.POSITIVE_INFINITY,
): Promise<ChatChunk[]> {
	const transform = codecs["openai-chat"].streamToChat();
	const chunks: ChatChunk[] = [];
	for await (const event of parseSse(streamFrom(text, slice), neverAbort)) {
		chunks.push(...transform.push(event));
	}
	chunks.push(...transform.end());
	return chunks;
}

export async function sseEventsFromChunks(
	chunks: ChatChunk[],
	protocol: "openai-chat" | "anthropic" | "openai-responses",
): Promise<SseEvent[]> {
	const transform = codecs[protocol].streamFromChat("test-model");
	const events: SseEvent[] = [];
	for (const chunk of chunks) {
		events.push(...transform.push(chunk));
	}
	events.push(...transform.end());
	return events;
}

export function chunkData(event: SseEvent): Record<string, unknown> {
	return JSON.parse(event.data) as Record<string, unknown>;
}
