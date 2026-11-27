// Ported from cliproxy/internal/translator/common/{claude_messages,claude_system,parts,openai_tools,bytes}.go
// and cliproxy/internal/util/{claude_attribution,claude_schema,claude_tool_id,claude_tool_result,translator}.go @ 47f18e4
// Shared helpers for Anthropic-client request translation.

import { isRecord } from "./json.ts";

// ---------- attribution ----------

const CLAUDE_CODE_ATTRIBUTION_PREFIX = "x-anthropic-billing-header:";

export function isClaudeCodeAttributionSystemText(text: string): boolean {
	return text.trimStart().startsWith(CLAUDE_CODE_ATTRIBUTION_PREFIX);
}

// ---------- system reminders ----------

const REMINDER_START = "<system-reminder>";
const REMINDER_END = "</system-reminder>";

export function systemReminderText(text: string): string {
	return `${REMINDER_START}\n${text}\n${REMINDER_END}`;
}

function claudeSystemTextParts(content: unknown): string[] {
	if (content === undefined || content === null) return [];
	if (typeof content === "string") {
		if (content === "" || isClaudeCodeAttributionSystemText(content)) return [];
		return [content];
	}
	if (!Array.isArray(content)) return [];
	const parts: string[] = [];
	for (const item of content) {
		if (!isRecord(item) || item.type !== "text") continue;
		const text = typeof item.text === "string" ? item.text : "";
		if (text === "" || isClaudeCodeAttributionSystemText(text)) continue;
		parts.push(text);
	}
	return parts;
}

export function claudeMessageSystemReminderText(content: unknown): { text: string; ok: boolean } {
	const parts = claudeSystemTextParts(content);
	if (parts.length === 0) return { text: "", ok: false };
	const text = parts.join("\n");
	if (text.trim() === "") return { text: "", ok: false };
	return { text: systemReminderText(text), ok: true };
}

// ---------- tool result alignment ----------

export function alignClaudeToolResults(content: unknown, toolUseIDs: string[]): unknown {
	if (!Array.isArray(content) || toolUseIDs.length === 0) return content;
	const parts = content as unknown[];
	const toolResults: { part: unknown; index: number }[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (isRecord(part) && part.type === "tool_result") toolResults.push({ part, index: i });
	}
	if (toolResults.length !== toolUseIDs.length) return content;

	const reordered: unknown[] = [];
	const used = new Array<boolean>(toolResults.length).fill(false);
	for (const toolUseID of toolUseIDs) {
		let matched = -1;
		for (let r = 0; r < toolResults.length; r++) {
			if (used[r]) continue;
			const tr = toolResults[r]!.part;
			if (isRecord(tr) && toolUseID !== "" && tr.tool_use_id === toolUseID) {
				matched = r;
				break;
			}
		}
		if (matched < 0) return content;
		used[matched] = true;
		reordered.push(toolResults[matched]!.part);
	}

	const ordered = parts.slice();
	for (let i = 0; i < toolResults.length; i++) {
		ordered[toolResults[i]!.index] = reordered[i];
	}
	return ordered;
}

// ---------- OpenAI tool-call message alignment ----------

export function alignOpenAIToolCallMessages(messages: unknown[]): unknown[] {
	if (messages.length <= 1) return messages;

	interface AssistantRecord {
		msgIndex: number;
		callIDs: string[];
		hasInvalidOrEmptyID: boolean;
	}

	const assistants: AssistantRecord[] = [];
	const assistantByCallID = new Map<string, number>();
	const ambiguousCallIDs = new Set<string>();
	const toolMsgIndicesByCallID = new Map<string, number[]>();
	const roleOf = (m: unknown): string => (isRecord(m) && typeof m.role === "string" ? m.role : "");

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		switch (roleOf(msg)) {
			case "assistant": {
				if (!isRecord(msg) || !Array.isArray(msg.tool_calls)) break;
				const rawCalls = msg.tool_calls;
				if (rawCalls.length === 0) break;
				const callIDs: string[] = [];
				let hasEmptyCallID = false;
				for (const tc of rawCalls) {
					const callID = isRecord(tc) && typeof tc.id === "string" ? tc.id : "";
					if (callID === "") {
						ambiguousCallIDs.add("");
						hasEmptyCallID = true;
						continue;
					}
					if (assistantByCallID.has(callID)) ambiguousCallIDs.add(callID);
					assistantByCallID.set(callID, i);
					callIDs.push(callID);
				}
				if (callIDs.length > 0 || hasEmptyCallID) {
					assistants.push({ msgIndex: i, callIDs, hasInvalidOrEmptyID: hasEmptyCallID });
				}
				break;
			}
			case "tool": {
				const callID = isRecord(msg) && typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
				if (callID === "") {
					ambiguousCallIDs.add("");
				} else {
					const list = toolMsgIndicesByCallID.get(callID) ?? [];
					list.push(i);
					toolMsgIndicesByCallID.set(callID, list);
					if (list.length > 1) ambiguousCallIDs.add(callID);
				}
				break;
			}
		}
	}

	if (assistants.length === 0) return messages;

	interface ReorderGroup {
		assistantIndex: number;
		toolIndices: number[];
	}
	const groups: ReorderGroup[] = [];
	let needsReorder = false;

	for (const ast of assistants) {
		if (ast.hasInvalidOrEmptyID) continue;
		let isEligible = true;
		const matchedToolIndices: number[] = [];
		for (const callID of ast.callIDs) {
			if (ambiguousCallIDs.has(callID)) {
				isEligible = false;
				break;
			}
			const indices = toolMsgIndicesByCallID.get(callID);
			if (indices === undefined || indices.length !== 1) {
				isEligible = false;
				break;
			}
			const toolIdx = indices[0]!;
			if (toolIdx <= ast.msgIndex) {
				isEligible = false;
				break;
			}
			matchedToolIndices.push(toolIdx);
		}
		if (!isEligible) continue;
		matchedToolIndices.sort((a, b) => a - b);
		let alreadyAdjacent = true;
		for (let offset = 0; offset < matchedToolIndices.length; offset++) {
			if (matchedToolIndices[offset] !== ast.msgIndex + offset + 1) {
				alreadyAdjacent = false;
				break;
			}
		}
		if (!alreadyAdjacent) {
			needsReorder = true;
			groups.push({ assistantIndex: ast.msgIndex, toolIndices: matchedToolIndices });
		}
	}

	if (!needsReorder) return messages;

	const movedToolIndices = new Set<number>();
	const toolsToInsert = new Map<number, unknown[]>();
	for (const g of groups) {
		const toolList: unknown[] = [];
		for (const idx of g.toolIndices) {
			movedToolIndices.add(idx);
			toolList.push(messages[idx]);
		}
		toolsToInsert.set(g.assistantIndex, toolList);
	}

	const reordered: unknown[] = [];
	for (let i = 0; i < messages.length; i++) {
		if (movedToolIndices.has(i)) continue;
		reordered.push(messages[i]);
		const tools = toolsToInsert.get(i);
		if (tools !== undefined) reordered.push(...tools);
	}
	return reordered;
}

// ---------- user turn drop policy ----------

export class UnsupportedPartError extends Error {
	readonly partType: string;
	constructor(partType: string) {
		super(`unsupported content part: ${partType || "unknown"}`);
		this.partType = partType;
	}
}

export class UserTurnDrops {
	private turn = "";
	private first = "";
	drop(partType: string): void {
		if (this.turn === "") this.turn = partType;
	}
	endTurn(sendable: number): void {
		if (this.turn !== "" && sendable <= 0 && this.first === "") this.first = this.turn;
		this.turn = "";
	}
	err(): UnsupportedPartError | null {
		return this.first === "" ? null : new UnsupportedPartError(this.first);
	}
}

// ---------- Gemini part sendability ----------

export function geminiPartIsSendable(part: unknown): boolean {
	if (!isRecord(part)) return true;
	const hasText = "text" in part;
	const text = typeof part.text === "string" ? part.text : "";
	if (!hasText || text.trim() !== "") return true;
	for (const key of ["functionCall", "functionResponse", "inlineData", "inline_data", "fileData", "file_data"]) {
		if (key in part) return true;
	}
	return false;
}

export function countSendableGeminiParts(parts: unknown[]): number {
	let count = 0;
	for (const part of parts) if (geminiPartIsSendable(part)) count++;
	return count;
}

// ---------- documents ----------

export function claudeDocumentHeader(part: Record<string, unknown>): string {
	const title = typeof part.title === "string" ? part.title.trim() : "";
	const contextText = typeof part.context === "string" ? part.context.trim() : "";
	if (title === "" && contextText === "") return "";
	let out = "";
	if (title !== "") out += `Document: ${title}`;
	if (contextText !== "") out += `${out !== "" ? "\n" : ""}Context: ${contextText}`;
	return out;
}

export function claudeDocumentTextBlock(part: unknown): { text: string; ok: boolean } {
	if (!isRecord(part)) return { text: "", ok: false };
	const source = part.source;
	if (!isRecord(source) || source.type !== "text") return { text: "", ok: false };
	const data = typeof source.data === "string" ? source.data : "";
	if (data.trim() === "") return { text: "", ok: false };
	const header = claudeDocumentHeader(part);
	return { text: header === "" ? data : `${header}\n${data}`, ok: true };
}

// Expand a document block with source.type === "content" into text/image items.
export function expandClaudeContentDocument(
	part: unknown,
	emitText: (text: string) => void,
	convertImage: ((img: unknown) => { data: unknown; ok: boolean }) | null,
	emitImage: ((img: unknown) => void) | null,
	onImageDrop: (() => void) | null,
): boolean {
	if (!isRecord(part)) return false;
	const source = part.source;
	if (!isRecord(source) || source.type !== "content") return false;
	const content = source.content;
	if (content === undefined || content === null) return false;
	const header = claudeDocumentHeader(part);
	let headerEmitted = false;
	const emitHeader = () => {
		if (header !== "" && !headerEmitted) {
			emitText(header);
			headerEmitted = true;
		}
	};
	let emitted = false;
	const emitStr = (text: string) => {
		if (text.trim() === "") return;
		emitHeader();
		emitText(text);
		emitted = true;
	};
	if (typeof content === "string") {
		emitStr(content);
		return emitted;
	}
	if (!Array.isArray(content)) return false;
	for (const item of content) {
		if (typeof item === "string") {
			emitStr(item);
			continue;
		}
		if (!isRecord(item)) continue;
		switch (item.type) {
			case "text":
				emitStr(typeof item.text === "string" ? item.text : "");
				break;
			case "image":
				if (convertImage !== null && emitImage !== null) {
					const converted = convertImage(item);
					if (converted.ok) {
						emitHeader();
						emitImage(converted.data);
						emitted = true;
					} else {
						onImageDrop?.();
					}
				} else {
					onImageDrop?.();
				}
				break;
		}
	}
	return emitted;
}


export * from "./claude-tools.ts";
export type { Json } from "./json.ts";
