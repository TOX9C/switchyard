const AUDIO_BATCH_SECONDS = 900;
const WAV_HEADER_BYTES = 64 * 1024;

type RecordValue = Record<string, unknown>;

type AudioClip = {
	outputIndex: number;
	clipIndex: number;
	durationSeconds: number | null;
	recoverable: boolean;
};

type ToolAudio = {
	itemIndex: number;
	callId: string;
	output: unknown[];
	clips: AudioClip[];
	group: number;
	batch: number;
	processed: boolean;
};

type History = {
	items: unknown[];
	set(items: unknown[]): unknown;
};

function record(value: unknown): RecordValue | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : null;
}

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function historyOf(body: unknown): History | null {
	if (Array.isArray(body)) return { items: body, set: (items) => items };
	const root = record(body);
	if (root === null || !Array.isArray(root.input)) return null;
	return { items: root.input, set: (items) => ({ ...root, input: items }) };
}

function isModelAction(item: unknown): boolean {
	const value = record(item);
	if (value === null) return false;
	const type = stringValue(value.type);
	if (type === "function_call" || type === "custom_tool_call") return true;
	return (type === "message" || type === "") && stringValue(value.role) === "assistant";
}

function callId(item: RecordValue): string {
	return stringValue(item.call_id).trim();
}

type DecodedBase64 = { bytes: Uint8Array; totalBytes: number };

function base64Value(value: string, maxBytes: number): DecodedBase64 | null {
	const bytes = new Uint8Array(maxBytes);
	let byteCount = 0;
	let accumulator = 0;
	let bitCount = 0;
	let sawPadding = false;
	let nonWhitespace = 0;
	const maxInspectedCharacters = maxBytes * 2 + 16;
	const decode = (char: string): number => {
		if (char >= "A" && char <= "Z") return char.charCodeAt(0) - 65;
		if (char >= "a" && char <= "z") return char.charCodeAt(0) - 71;
		if (char >= "0" && char <= "9") return char.charCodeAt(0) + 4;
		if (char === "+" || char === "-") return 62;
		if (char === "/" || char === "_") return 63;
		return -1;
	};
	for (let index = 0; index < value.length && index < maxInspectedCharacters && byteCount < maxBytes; index++) {
		const char = value[index]!;
		if (/\s/.test(char)) continue;
		nonWhitespace++;
		if (char === "=") {
			sawPadding = true;
			continue;
		}
		if (sawPadding) return null;
		const digit = decode(char);
		if (digit < 0) return null;
		accumulator = (accumulator << 6) | digit;
		bitCount += 6;
		if (bitCount < 8) continue;
		bitCount -= 8;
		bytes[byteCount++] = (accumulator >> bitCount) & 0xff;
		accumulator &= (1 << bitCount) - 1;
	}
	if (nonWhitespace === 0 || byteCount === 0) return null;
	let totalChars = 0;
	let totalPadding = 0;
	let totalSawPadding = false;
	for (const char of value) {
		if (/\s/.test(char)) continue;
		totalChars++;
		if (char === "=") {
			totalSawPadding = true;
			totalPadding++;
			continue;
		}
		if (totalSawPadding || decode(char) < 0) return null;
	}
	if (totalChars % 4 === 1) return null;
	const totalBytes = totalPadding > 0
		? Math.floor(totalChars / 4) * 3 - totalPadding
		: Math.floor(totalChars * 6 / 8);
	if (totalBytes <= 0 || totalBytes < byteCount) return null;
	return { bytes: bytes.subarray(0, byteCount), totalBytes };
}

function dataUrl(value: string): { mime: string; base64: string } | null {
	if (!value.startsWith("data:")) return null;
	const comma = value.indexOf(",");
	if (comma < 0) return null;
	const metadata = value.slice(5, comma);
	const parts = metadata.split(";");
	if (parts.at(-1)?.toLowerCase() !== "base64") return null;
	return { mime: (parts[0] ?? "").toLowerCase(), base64: value.slice(comma + 1) };
}

function wavBytes(part: RecordValue): DecodedBase64 | null {
	const nested = record(part.input_audio);
	const format = (stringValue(nested?.format) || stringValue(part.format)).trim().toLowerCase();
	const audioUrl = stringValue(part.audio_url) || stringValue(nested?.audio_url);
	const data = stringValue(nested?.data) || stringValue(part.data);
	const source = audioUrl || data;
	if (source === "") return null;
	const url = dataUrl(source);
	if (url !== null) {
		if (format !== "" && format !== "wav" && format !== "wave" && format !== "audio/wav" && format !== "audio/x-wav" && format !== "audio/wave") return null;
		if (format === "" && url.mime !== "audio/wav" && url.mime !== "audio/x-wav" && url.mime !== "audio/wave") return null;
		return base64Value(url.base64, WAV_HEADER_BYTES);
	}
	if (audioUrl !== "" || !["wav", "wave", "audio/wav", "audio/x-wav", "audio/wave"].includes(format)) return null;
	return base64Value(source, WAV_HEADER_BYTES);
}

function littleEndian16(bytes: Uint8Array, offset: number): number {
	return bytes[offset]! + bytes[offset + 1]! * 0x100;
}

function littleEndian32(bytes: Uint8Array, offset: number): number {
	return bytes[offset]! + bytes[offset + 1]! * 0x100 + bytes[offset + 2]! * 0x10000 + bytes[offset + 3]! * 0x1000000;
}

function wavDuration(part: RecordValue): number | null {
	const decoded = wavBytes(part);
	if (decoded === null || decoded.bytes.length < 12) return null;
	const { bytes, totalBytes } = decoded;
	const text = (offset: number, length: number): string => String.fromCharCode(...bytes.subarray(offset, offset + length));
	if (text(0, 4) !== "RIFF" || text(8, 4) !== "WAVE") return null;
	let sampleRate = 0;
	let byteRate = 0;
	let channels = 0;
	let blockAlign = 0;
	let bitsPerSample = 0;
	let dataSize = 0;
	let haveData = false;
	for (let offset = 12; offset + 8 <= bytes.length;) {
		const chunk = text(offset, 4);
		const size = littleEndian32(bytes, offset + 4);
		const dataOffset = offset + 8;
		if (dataOffset > bytes.length) return null;
		if (chunk === "fmt ") {
			if (size < 16 || dataOffset + 16 > bytes.length) return null;
			const format = littleEndian16(bytes, dataOffset);
			channels = littleEndian16(bytes, dataOffset + 2);
			sampleRate = littleEndian32(bytes, dataOffset + 4);
			byteRate = littleEndian32(bytes, dataOffset + 8);
			blockAlign = littleEndian16(bytes, dataOffset + 12);
			bitsPerSample = littleEndian16(bytes, dataOffset + 14);
			if (format !== 1) return null;
		} else if (chunk === "data") {
			dataSize = size;
			haveData = true;
		}
		const next = dataOffset + size + (size % 2);
		if (next <= offset || next > totalBytes) return null;
		if (next > bytes.length) break;
		offset = next;
	}
	if (!haveData || channels < 1 || channels > 64 || sampleRate < 1 || sampleRate > 384000 || bitsPerSample < 8 || bitsPerSample > 32 || bitsPerSample % 8 !== 0) return null;
	const expectedBlockAlign = channels * (bitsPerSample / 8);
	if (blockAlign !== expectedBlockAlign || byteRate !== sampleRate * blockAlign || byteRate <= 0 || dataSize % blockAlign !== 0) return null;
	return dataSize / byteRate;
}
function compressedAudioValid(part: RecordValue): boolean {
	const nested = record(part.input_audio);
	const format = (stringValue(nested?.format) || stringValue(part.format)).trim().toLowerCase();
	const audioUrl = stringValue(part.audio_url) || stringValue(nested?.audio_url);
	const data = stringValue(nested?.data) || stringValue(part.data);
	const source = audioUrl || data;
	if (source === "") return false;
	const url = dataUrl(source);
	const kind = url !== null ? (url.mime || format) : (audioUrl !== "" ? "" : format);
	const payload = url !== null ? url.base64 : source;
	const decoded = base64Value(payload, 32);
	if (decoded === null) return false;
	const { bytes } = decoded;
	switch (kind) {
		case "mp3":
		case "mpeg":
		case "audio/mpeg":
		case "audio/mp3":
			return bytes.length >= 4 && (
				(bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
				(bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0 && (bytes[1]! & 0x06) !== 0)
			);
		case "ogg":
		case "audio/ogg":
			return bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53;
		case "m4a":
		case "mp4":
		case "audio/mp4":
		case "audio/m4a":
		case "audio/x-m4a":
			return bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
		case "webm":
		case "audio/webm":
			return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
		default:
			return false;
	}
}

function toolAudio(item: unknown, itemIndex: number, group: number): Omit<ToolAudio, "batch" | "processed"> | null {
	const value = record(item);
	if (value === null || (value.type !== "function_call_output" && value.type !== "custom_tool_call_output")) return null;
	const id = callId(value);
	if (id === "" || !Array.isArray(value.output)) return null;
	const clips: AudioClip[] = [];
	let clipIndex = 0;
	for (const [outputIndex, rawPart] of value.output.entries()) {
		const part = record(rawPart);
		if (part?.type !== "input_audio") continue;
		const durationSeconds = wavDuration(part);
		clips.push({ outputIndex, clipIndex, durationSeconds, recoverable: durationSeconds !== null || compressedAudioValid(part) });
		clipIndex++;
	}
	if (clips.length === 0) return null;
	return { itemIndex, callId: id, output: value.output, clips, group };
}

function collectAudio(items: unknown[]): ToolAudio[] {
	const actionsAfter = new Array<boolean>(items.length).fill(false);
	let hasAction = false;
	for (let index = items.length - 1; index >= 0; index--) {
		actionsAfter[index] = hasAction;
		if (isModelAction(items[index])) hasAction = true;
	}
	const audio: ToolAudio[] = [];
	let group = 0;
	let batch = 0;
	let batchSeconds = 0;
	for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
		if (isModelAction(items[itemIndex])) group++;
		const found = toolAudio(items[itemIndex], itemIndex, group);
		if (found === null) continue;
		const seconds = found.clips.reduce((sum, clip) => sum + (clip.durationSeconds ?? 0), 0);
		if (seconds > 0 && batchSeconds > 0 && batchSeconds + seconds > AUDIO_BATCH_SECONDS) {
			batch++;
			batchSeconds = 0;
		}
		batchSeconds += seconds;
		audio.push({ ...found, batch, processed: actionsAfter[itemIndex]! });
	}
	return audio;
}
function checkpointMarker(callIdValue: string, clipIndex: number): RecordValue {
	return { type: "input_text", text: `[audio checkpoint: call_id=${callIdValue}, clip_index=${clipIndex}]` };
}

function copyWithOutputChanges(history: History, changes: Map<number, unknown[]>): unknown {
	const items = history.items.slice();
	for (const [itemIndex, output] of changes) {
		const item = record(items[itemIndex]);
		if (item === null) continue;
		items[itemIndex] = { ...item, output };
	}
	return history.set(items);
}

export function wavSeconds(base64: string): number | null {
	return wavDuration({ type: "input_audio", data: base64, format: "wav" });
}

export function checkpointAudio(body: unknown): unknown {
	const history = historyOf(body);
	if (history === null) return body;
	const audio = collectAudio(history.items);
	if (audio.length === 0) return body;
	const newestBatch = audio.at(-1)!.batch;
	const changes = new Map<number, unknown[]>();
	for (const result of audio) {
		if (!result.processed || result.batch >= newestBatch) continue;
		const output = result.output.slice();
		let changed = false;
		for (const clip of result.clips) {
			if (clip.durationSeconds === null) continue;
			output[clip.outputIndex] = checkpointMarker(result.callId, clip.clipIndex);
			changed = true;
		}
		if (changed) changes.set(result.itemIndex, output);
	}
	if (changes.size === 0) return body;
	return copyWithOutputChanges(history, changes);
}

export function recoverAudio(body: unknown): unknown | null {
	const history = historyOf(body);
	if (history === null) return null;
	const audio = collectAudio(history.items);
	if (audio.length === 0) return null;
	const newestGroup = audio.at(-1)!.group;
	const changes = new Map<number, unknown[]>();
	for (const result of audio) {
		if (!result.processed || result.group >= newestGroup) continue;
		const removable = result.clips.filter((clip) => clip.recoverable);
		if (removable.length === 0) continue;
		const removableIndexes = new Set(removable.map((clip) => clip.outputIndex));
		const output = result.output.filter((_, index) => !removableIndexes.has(index));
		if (output.length === 0) output.push(...removable.map((clip) => checkpointMarker(result.callId, clip.clipIndex)));
		changes.set(result.itemIndex, output);
	}
	return changes.size === 0 ? null : copyWithOutputChanges(history, changes);
}
