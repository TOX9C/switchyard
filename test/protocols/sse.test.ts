import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeSse, parseSse, type SseEvent } from "../../src/protocols/sse.ts";
import { collectSse, streamFrom, neverAbort, fixture } from "./helpers.ts";

test("parseSse handles split chunks and CRLF", async () => {
	const whole = await collectSse(fixture("anthropic-tool-stream.sse"));
	assert.ok(whole.length >= 7);
	assert.equal(whole[0].event, "message_start");
	assert.equal(whole[0].data.includes("\"type\":\"message_start\""), true);

	const sliced = await collectSse(fixture("anthropic-tool-stream.sse"), 7);
	assert.deepEqual(sliced, whole);

	const crlf = fixture("anthropic-tool-stream.sse").replaceAll("\n", "\r\n");
	assert.deepEqual(await collectSse(crlf), whole);

	const tricky = [
		": keep-alive comment",
		"event: note",
		"data: line one",
		"data: line two",
		"data:",
		"",
		"data: {\"a\":1}",
		"",
	].join("\n");
	const events = await collectSse(tricky);
	assert.deepEqual(events, [
		{ event: "note", data: "line one\nline two\n" },
		{ event: null, data: "{\"a\":1}" },
	]);

	const multibyte = "data: {\"text\":\"héllo → 世界\"}\n\n";
	const events2: SseEvent[] = [];
	for await (const event of parseSse(streamFrom(multibyte, 3), neverAbort)) {
		events2.push(event);
	}
	assert.equal(events2.length, 1);
	assert.equal(events2[0].data, "{\"text\":\"héllo → 世界\"}");

	const encoded = encodeSse({ event: "message", data: "a\nb" });
	assert.equal(new TextDecoder().decode(encoded), "event: message\ndata: a\ndata: b\n\n");
});
