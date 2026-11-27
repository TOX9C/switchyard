// Port of cliproxy internal/translator/common/vertex_partial_args.go:
// incrementally reconstructs a JSON value from Gemini streaming
// functionCall.partialArgs fragments and emits concatenable JSON deltas.

const MAX_ARRAY_INDEX = 1024;
const MAX_DEPTH = 64;
const MAX_OUTPUT_SIZE = 4 * 1024 * 1024;

// pathSegment
type Seg = { kind: "key"; key: string } | { kind: "index"; index: number };

// node kinds
const N_UNSET = 0;
const N_OBJECT = 1;
const N_ARRAY = 2;
const N_STRING = 3;
const N_SCALAR = 4;

type Node = {
	kind: number;
	keys: string[];
	children: Map<string, Node>;
	elements: Map<number, Node>;
	maxIdx: number;
	arrNextIdx: number;
	objNextIdx: number;
	strBuf: string;
	strEmitted: number;
	strOpened: boolean;
	strClosed: boolean;
	stringOpen: boolean;
	scalarRaw: string;
	scalarEmitted: boolean;
	holdUntilFinish: boolean;
	containerOpened: boolean;
	containerClosed: boolean;
	commaEmitted: Set<number>;
};

function newNode(kind: number): Node {
	return {
		kind,
		keys: [],
		children: new Map(),
		elements: new Map(),
		maxIdx: -1,
		arrNextIdx: 0,
		objNextIdx: 0,
		strBuf: "",
		strEmitted: 0,
		strOpened: false,
		strClosed: false,
		stringOpen: false,
		scalarRaw: "",
		scalarEmitted: false,
		holdUntilFinish: false,
		containerOpened: false,
		containerClosed: false,
		commaEmitted: new Set(),
	};
}

function isObj(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function getField(obj: Record<string, unknown>, snake: string, camel: string): unknown {
	const v = obj[camel];
	return v !== undefined ? v : obj[snake];
}

// isVertexStreamingFunctionCall mirrors common.IsVertexStreamingFunctionCall.
export function isVertexStreamingFunctionCall(fc: unknown): boolean {
	if (!isObj(fc)) return false;
	let partialArgs = getField(fc, "partial_args", "partialArgs");
	const argsExists = fc["args"] !== undefined;
	const willContinue = vertexFunctionCallWillContinue(fc);
	if (partialArgs !== undefined) {
		if (Array.isArray(partialArgs) && partialArgs.length === 0 && argsExists && !willContinue) return false;
		return true;
	}
	if (fc["willContinue"] !== undefined || fc["will_continue"] !== undefined) {
		if (argsExists && !willContinue) return false;
		return true;
	}
	return false;
}

export function vertexFunctionCallWillContinue(fc: unknown): boolean {
	if (!isObj(fc)) return false;
	return fc["willContinue"] === true || fc["will_continue"] === true;
}

// ---------- path parsing ----------

function parseHex4(s: string, i: number): [number, number] {
	if (i + 4 > s.length) return [0, -1];
	let val = 0;
	for (let k = 0; k < 4; k++) {
		const c = s.charCodeAt(i + k);
		val <<= 4;
		if (c >= 48 && c <= 57) val |= c - 48;
		else if (c >= 97 && c <= 102) val |= c - 97 + 10;
		else if (c >= 65 && c <= 70) val |= c - 65 + 10;
		else return [0, -1];
	}
	return [val, i + 4];
}

// parseVertexJSONPath mirrors common.parseVertexJSONPath.
export function parseVertexJSONPath(rawPath: string): Seg[] | null {
	const s = rawPath.trim();
	if (s === "" || s === "$") return [];
	if (!s.startsWith("$")) return null;
	const body = s.slice(1);
	const segments: Seg[] = [];
	let i = 0;
	while (i < body.length) {
		if (segments.length >= MAX_DEPTH) return null;
		const ch = body[i];
		if (ch === ".") {
			i++;
			if (i >= body.length) return null;
			const start = i;
			while (i < body.length && body[i] !== "." && body[i] !== "[") {
				if (body.charCodeAt(i) < 0x20) return null;
				i++;
			}
			if (i === start) return null;
			segments.push({ kind: "key", key: body.slice(start, i) });
		} else if (ch === "[") {
			i++;
			if (i >= body.length) return null;
			const qc = body[i];
			if (qc === "'" || qc === '"') {
				const quote = qc;
				i++;
				let keyBuf = "";
				let closed = false;
				while (i < body.length) {
					const c = body[i];
					i++;
					if (c === "\\") {
						if (i >= body.length) return null;
						const esc = body[i];
						i++;
						switch (esc) {
							case '"': case "'": case "\\": case "/":
								keyBuf += esc;
								break;
							case "n": keyBuf += "\n"; break;
							case "r": keyBuf += "\r"; break;
							case "t": keyBuf += "\t"; break;
							case "b": keyBuf += "\b"; break;
							case "f": keyBuf += "\f"; break;
							case "u": {
								const [r1, ni] = parseHex4(body, i);
								if (ni < 0) return null;
								i = ni;
								if (r1 >= 0xd800 && r1 <= 0xdbff) {
									if (!(i + 6 <= body.length && body[i] === "\\" && body[i + 1] === "u")) return null;
									const [r2, ni2] = parseHex4(body, i + 2);
									if (ni2 < 0 || r2 < 0xdc00 || r2 > 0xdfff) return null;
									i = ni2;
									keyBuf += String.fromCodePoint(0x10000 + ((r1 - 0xd800) << 10) + (r2 - 0xdc00));
								} else if (r1 >= 0xdc00 && r1 <= 0xdfff) {
									return null;
								} else {
									keyBuf += String.fromCodePoint(r1);
								}
								break;
							}
							default:
								return null;
						}
						continue;
					}
					if (c.charCodeAt(0) < 0x20) return null;
					if (c === quote) {
						closed = true;
						break;
					}
					keyBuf += c;
				}
				if (!closed || i >= body.length || body[i] !== "]") return null;
				i++;
				segments.push({ kind: "key", key: keyBuf });
			} else {
				const start = i;
				let idxVal = 0;
				while (i < body.length && body[i] >= "0" && body[i] <= "9") {
					const digit = body.charCodeAt(i) - 48;
					if (idxVal > Math.floor((MAX_ARRAY_INDEX - digit) / 10)) return null;
					idxVal = idxVal * 10 + digit;
					i++;
				}
				if (i === start || i >= body.length || body[i] !== "]") return null;
				i++;
				segments.push({ kind: "index", index: idxVal });
			}
		} else {
			return null;
		}
	}
	return segments;
}

// ---------- escaping / number formatting ----------

function escapeJSONStringContent(s: string): string {
	let out = "";
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		switch (c) {
			case '"': out += '\\"'; break;
			case "\\": out += "\\\\"; break;
			case "\b": out += "\\b"; break;
			case "\f": out += "\\f"; break;
			case "\n": out += "\\n"; break;
			case "\r": out += "\\r"; break;
			case "\t": out += "\\t"; break;
			default:
				if (c < " ") {
					out += "\\u00" + (c.charCodeAt(0) >> 4).toString(16) + (c.charCodeAt(0) & 0xf).toString(16);
				} else {
					out += c;
				}
		}
	}
	return out;
}

// formatVertexJSONNumber: prefer raw literal; JS numbers lose raw form, so use
// the shortest round-trip representation (JSON.stringify on a number).
function formatVertexJSONNumber(v: unknown): string {
	if (typeof v === "number") {
		if (Number.isFinite(v)) return JSON.stringify(v);
		return "null";
	}
	if (typeof v === "string") {
		const s = v.trim();
		if (s !== "" && !Number.isNaN(Number(s)) && JSON.stringify(Number(s)) !== undefined) {
			try {
				const parsed = JSON.parse(s);
				if (typeof parsed === "number") return s;
			} catch {
				// fall through
			}
		}
	}
	const n = typeof v === "number" ? v : Number(v);
	return Number.isFinite(n) ? String(n) : "null";
}

// ---------- assembler ----------

type Cleaner = (json: string) => string;

export class VertexPartialArgsAssembler {
	private root: Node | null = null;
	private lastStringNode: Node | null = null;
	private cleaner: Cleaner | null = null;
	private closedEmptyCache = new Map<string, boolean>();
	private fullBuf = "";
	private bufferedBytes = 0;
	private err: string | null = null;

	setArgumentCleaner(cleaner: Cleaner | null): void {
		this.cleaner = cleaner;
	}

	err_(): string | null {
		return this.err;
	}

	private setError(e: string): void {
		if (this.err === null) this.err = e;
	}

	private reserveBuffered(n: number): boolean {
		if (n < 0 || this.bufferedBytes + n > MAX_OUTPUT_SIZE) {
			this.setError("vertex partialArgs output size limit exceeded");
			return false;
		}
		this.bufferedBytes += n;
		return true;
	}

	private writeString(s: string): boolean {
		if (this.fullBuf.length + s.length > MAX_OUTPUT_SIZE) {
			this.setError("vertex partialArgs output size limit exceeded");
			return false;
		}
		this.fullBuf += s;
		return true;
	}

	private writeEscapedString(s: string): boolean {
		return this.writeString(escapeJSONStringContent(s));
	}

	private findNode(segments: Seg[]): Node | null {
		let curr = this.root;
		for (const seg of segments) {
			if (curr === null) return null;
			if (seg.kind === "key") {
				if (curr.kind !== N_OBJECT) return null;
				curr = curr.children.get(seg.key) ?? null;
			} else {
				if (curr.kind !== N_ARRAY) return null;
				curr = curr.elements.get(seg.index) ?? null;
			}
		}
		return curr;
	}

	// pushFunctionCall processes one functionCall chunk; returns [delta, done].
	pushFunctionCall(fc: unknown): [string, boolean] {
		if (this.err !== null) return ["", false];
		const startLen = this.fullBuf.length;
		const outerWillContinue = vertexFunctionCallWillContinue(fc);
		const fco = isObj(fc) ? fc : {};

		const partialArgs = getField(fco, "partial_args", "partialArgs");
		if (partialArgs !== undefined) {
			if (!Array.isArray(partialArgs)) {
				this.setError("vertex partialArgs must be an array");
				return ["", false];
			}
			for (const item of partialArgs) {
				this.pushPartialArg(item);
				if (this.err !== null) return ["", false];
			}
		}
		if (!outerWillContinue && this.root === null && this.fullBuf.length === 0) {
			const args = fco["args"];
			if (isObj(args)) {
				let raw = JSON.stringify(args).trim();
				if (raw !== "") {
					if (this.cleaner !== null) raw = this.cleaner(raw);
					if (!this.writeString(raw)) return ["", false];
					return [this.fullBuf.slice(startLen), true];
				}
			}
		}

		if (this.root !== null) {
			if (!outerWillContinue && this.cleaner !== null && this.hasHeldNodes(this.root)) {
				const rawBuf: string[] = [];
				this.serializeNode(this.root, rawBuf);
				const cleaned = this.cleaner(rawBuf.join(""));
				try {
					const parsed = JSON.parse(cleaned);
					this.pruneHeldNodes(this.root, parsed);
				} catch {
					this.clearHeldFlags(this.root);
				}
			}
			this.emitNode(this.root, !outerWillContinue);
			if (this.err !== null) return ["", false];
		} else if (!outerWillContinue && this.fullBuf.length === 0) {
			if (!this.writeString("{}")) return ["", false];
		}

		return [this.fullBuf.slice(startLen), !outerWillContinue];
	}

	fullArguments(): string {
		return this.fullBuf === "" ? "{}" : this.fullBuf;
	}

	// canAcceptContinuation mirrors assembler.CanAcceptContinuation.
	canAcceptContinuation(fc: unknown): boolean {
		if (this.err !== null) return false;
		if (!isObj(fc)) return true;
		const partialArgs = getField(fc, "partial_args", "partialArgs");
		if (partialArgs === undefined) return true;
		if (!Array.isArray(partialArgs)) return false;
		for (const item of partialArgs) {
			if (!isObj(item)) return false;
			const hasPathField = item["jsonPath"] !== undefined || item["json_path"] !== undefined;
			if (!hasPathField) continue;
			const rawPath = String(item["jsonPath"] ?? item["json_path"] ?? "");
			const segments = parseVertexJSONPath(rawPath);
			if (segments === null || segments.length === 0) continue;
			const node = this.findNode(segments);
			if (node === null || node.kind === N_UNSET) continue;
			const innerWillContinue = item["willContinue"] === true || item["will_continue"] === true;
			const strRes = getField(item, "string_value", "stringValue");
			const numRes = getField(item, "number_value", "numberValue");
			const boolRes = getField(item, "bool_value", "boolValue");
			const nullRes = getField(item, "null_value", "nullValue");
			const hasString = strRes !== undefined && strRes !== null;
			const hasNumber = numRes !== undefined && numRes !== null;
			const hasBool = boolRes !== undefined && boolRes !== null;
			const hasNull = nullRes !== undefined && !hasString && !hasNumber && !hasBool;
			const hasAnyValue = hasString || hasNumber || hasBool || hasNull;
			if (!hasAnyValue && !innerWillContinue) continue;
			if (hasString || innerWillContinue) {
				if (node.kind !== N_STRING || node.strClosed || !node.stringOpen) return false;
				continue;
			}
			return false;
		}
		return true;
	}

	private pushPartialArg(item: unknown): void {
		if (!isObj(item)) {
			this.setError("vertex partialArgs element must be an object");
			return;
		}
		const hasPathField = item["jsonPath"] !== undefined || item["json_path"] !== undefined;
		const rawPath = String(item["jsonPath"] ?? item["json_path"] ?? "");

		let segments: Seg[] = [];
		if (hasPathField) {
			const parsed = parseVertexJSONPath(rawPath);
			if (parsed === null) {
				this.setError(`invalid vertex partialArgs jsonPath: ${JSON.stringify(rawPath)}`);
				return;
			}
			segments = parsed;
		}

		const innerWillContinue = item["willContinue"] === true || item["will_continue"] === true;
		const strRes = getField(item, "string_value", "stringValue");
		const numRes = getField(item, "number_value", "numberValue");
		const boolRes = getField(item, "bool_value", "boolValue");
		const nullRes = getField(item, "null_value", "nullValue");
		const hasString = strRes !== undefined && strRes !== null;
		const hasNumber = numRes !== undefined && numRes !== null;
		const hasBool = boolRes !== undefined && boolRes !== null;
		const hasNull = nullRes !== undefined && !hasString && !hasNumber && !hasBool;
		const hasAnyValue = hasString || hasNumber || hasBool || hasNull;

		// Valueless end marker.
		if (!hasAnyValue && !innerWillContinue) {
			if (segments.length === 0) {
				if (this.lastStringNode !== null && this.lastStringNode.stringOpen) {
					this.lastStringNode.stringOpen = false;
				}
				return;
			}
			const node = this.findNode(segments);
			if (node !== null && node.kind === N_STRING && node.stringOpen) {
				node.stringOpen = false;
			}
			return;
		}

		if (segments.length === 0) {
			this.setError("vertex partialArgs value requires non-empty jsonPath");
			return;
		}

		const rootKind = segments[0].kind === "index" ? N_ARRAY : N_OBJECT;
		if (this.root === null) {
			this.root = newNode(rootKind);
		} else if (this.root.kind !== rootKind) {
			this.setError("conflicting root container type in vertex partialArgs");
			return;
		}

		let curr = this.root;
		for (let k = 0; k < segments.length - 1; k++) {
			if (curr.containerClosed) {
				this.setError(`cannot modify closed container in vertex partialArgs: ${JSON.stringify(rawPath)}`);
				return;
			}
			const seg = segments[k];
			const wantChildKind = segments[k + 1].kind === "index" ? N_ARRAY : N_OBJECT;
			let child: Node | undefined;
			if (seg.kind === "key") {
				if (curr.kind !== N_OBJECT) {
					this.setError(`expected object container in vertex partialArgs: ${JSON.stringify(rawPath)}`);
					return;
				}
				child = curr.children.get(seg.key);
				if (child === undefined) {
					if (!this.reserveBuffered(seg.key.length + 4)) return;
					child = newNode(wantChildKind);
					child.holdUntilFinish = this.shouldHoldObjectKey(segments.slice(0, k), seg.key);
					this.insertObjectChild(curr, seg.key, child);
				}
			} else {
				if (curr.kind !== N_ARRAY) {
					this.setError(`expected array container in vertex partialArgs: ${JSON.stringify(rawPath)}`);
					return;
				}
				if (seg.index < curr.arrNextIdx && !curr.elements.has(seg.index)) {
					this.setError(`array index ${seg.index} already emitted in vertex partialArgs: ${JSON.stringify(rawPath)}`);
					return;
				}
				child = curr.elements.get(seg.index);
				if (child === undefined) {
					if (!this.reserveBuffered(4)) return;
					child = newNode(wantChildKind);
					curr.elements.set(seg.index, child);
					if (seg.index > curr.maxIdx) curr.maxIdx = seg.index;
				}
			}
			if (child.kind !== wantChildKind) {
				this.setError(`conflicting node type in vertex partialArgs: ${JSON.stringify(rawPath)}`);
				return;
			}
			curr = child;
		}

		if (curr.containerClosed) {
			this.setError(`cannot modify closed container in vertex partialArgs: ${JSON.stringify(rawPath)}`);
			return;
		}

		const leafSeg = segments[segments.length - 1];
		let leaf: Node;
		if (leafSeg.kind === "key") {
			if (curr.kind !== N_OBJECT) {
				this.setError(`expected object container at leaf in vertex partialArgs: ${JSON.stringify(rawPath)}`);
				return;
			}
			const existing = curr.children.get(leafSeg.key);
			if (existing === undefined) {
				if (!this.reserveBuffered(leafSeg.key.length + 4)) return;
				leaf = newNode(N_UNSET);
				leaf.holdUntilFinish = this.shouldHoldObjectKey(segments.slice(0, segments.length - 1), leafSeg.key);
				this.insertObjectChild(curr, leafSeg.key, leaf);
			} else {
				leaf = existing;
			}
		} else {
			if (curr.kind !== N_ARRAY) {
				this.setError(`expected array container at leaf in vertex partialArgs: ${JSON.stringify(rawPath)}`);
				return;
			}
			if (leafSeg.index < curr.arrNextIdx && !curr.elements.has(leafSeg.index)) {
				this.setError(`array index ${leafSeg.index} already emitted in vertex partialArgs: ${JSON.stringify(rawPath)}`);
				return;
			}
			const existing = curr.elements.get(leafSeg.index);
			if (existing === undefined) {
				if (!this.reserveBuffered(4)) return;
				leaf = newNode(N_UNSET);
				curr.elements.set(leafSeg.index, leaf);
				if (leafSeg.index > curr.maxIdx) curr.maxIdx = leafSeg.index;
			} else {
				leaf = existing;
			}
		}

		if (hasString || innerWillContinue) {
			if (leaf.kind === N_UNSET) {
				leaf.kind = N_STRING;
				leaf.stringOpen = true;
			} else if (leaf.kind !== N_STRING || leaf.strClosed || !leaf.stringOpen) {
				this.setError(`cannot append to completed value at ${JSON.stringify(rawPath)}`);
				return;
			}
			const strVal = typeof strRes === "string" ? strRes : String(strRes ?? "");
			if (!this.reserveBuffered(strVal.length)) return;
			leaf.strBuf += escapeJSONStringContent(strVal);
			leaf.stringOpen = innerWillContinue;
			this.lastStringNode = leaf;
		} else if (hasNumber) {
			if (leaf.kind !== N_UNSET) {
				this.setError(`cannot overwrite existing value at ${JSON.stringify(rawPath)}`);
				return;
			}
			const numRaw = formatVertexJSONNumber(numRes);
			if (!this.reserveBuffered(numRaw.length)) return;
			leaf.kind = N_SCALAR;
			leaf.scalarRaw = numRaw;
		} else if (hasBool) {
			if (leaf.kind !== N_UNSET) {
				this.setError(`cannot overwrite existing value at ${JSON.stringify(rawPath)}`);
				return;
			}
			leaf.kind = N_SCALAR;
			leaf.scalarRaw = boolRes === true ? "true" : "false";
		} else if (hasNull) {
			if (leaf.kind !== N_UNSET) {
				this.setError(`cannot overwrite existing value at ${JSON.stringify(rawPath)}`);
				return;
			}
			leaf.kind = N_SCALAR;
			leaf.scalarRaw = "null";
		}
	}

	private insertObjectChild(curr: Node, key: string, child: Node): void {
		curr.children.set(key, child);
		if (!child.holdUntilFinish) {
			let insertAt = curr.keys.length;
			for (let i = curr.objNextIdx; i < curr.keys.length; i++) {
				const existing = curr.children.get(curr.keys[i]);
				if (existing !== undefined && existing.holdUntilFinish) {
					insertAt = i;
					break;
				}
			}
			if (insertAt < curr.keys.length) {
				curr.keys.splice(insertAt, 0, key);
				return;
			}
		}
		curr.keys.push(key);
	}

	private shouldHoldObjectKey(parentPath: Seg[], key: string): boolean {
		if (this.cleaner === null) return false;
		const probeKey = key === "reason" || key === "_" ? key : "__cpa_probe__";
		return this.isKeyRemovedByCleaner(parentPath, probeKey);
	}

	private isKeyRemovedByCleaner(path: Seg[], probeKey: string): boolean {
		if (this.cleaner === null) return false;
		let cacheKey = "$";
		for (const seg of path) {
			if (seg.kind === "index") {
				cacheKey += "[]";
			} else {
				cacheKey += `{${seg.key.length}:${seg.key}}`;
			}
		}
		cacheKey += `/${probeKey.length}:${probeKey}`;
		const cached = this.closedEmptyCache.get(cacheKey);
		if (cached !== undefined) return cached;
		const probeJSON = buildSegmentProbeJSON(path, probeKey);
		const cleaned = this.cleaner(probeJSON);
		let removed = false;
		try {
			const parsed = JSON.parse(cleaned);
			removed = !segmentProbeKeyExists(parsed, path, probeKey);
		} catch {
			removed = false;
		}
		this.closedEmptyCache.set(cacheKey, removed);
		return removed;
	}

	private hasHeldNodes(n: Node | null): boolean {
		if (n === null) return false;
		if (n.holdUntilFinish) return true;
		if (n.kind === N_OBJECT) {
			for (const k of n.keys) {
				if (this.hasHeldNodes(n.children.get(k) ?? null)) return true;
			}
		} else if (n.kind === N_ARRAY) {
			for (let i = 0; i <= n.maxIdx; i++) {
				if (this.hasHeldNodes(n.elements.get(i) ?? null)) return true;
			}
		}
		return false;
	}

	private clearHeldFlags(n: Node | null): void {
		if (n === null) return;
		n.holdUntilFinish = false;
		for (const k of n.keys) this.clearHeldFlags(n.children.get(k) ?? null);
		for (let i = 0; i <= n.maxIdx; i++) this.clearHeldFlags(n.elements.get(i) ?? null);
	}

	private serializeNode(n: Node | null, out: string[]): void {
		if (n === null) {
			out.push("null");
			return;
		}
		switch (n.kind) {
			case N_OBJECT:
				out.push("{");
				for (let i = 0; i < n.keys.length; i++) {
					if (i > 0) out.push(",");
					out.push('"', escapeJSONStringContent(n.keys[i]), '":');
					this.serializeNode(n.children.get(n.keys[i]) ?? null, out);
				}
				out.push("}");
				break;
			case N_ARRAY:
				out.push("[");
				for (let i = 0; i <= n.maxIdx; i++) {
					if (i > 0) out.push(",");
					this.serializeNode(n.elements.get(i) ?? null, out);
				}
				out.push("]");
				break;
			case N_STRING:
				out.push('"', n.strBuf, '"');
				break;
			case N_SCALAR:
				out.push(n.scalarRaw === "" ? "null" : n.scalarRaw);
				break;
			default:
				out.push("null");
		}
	}

	private pruneHeldNodes(n: Node | null, cleaned: unknown): void {
		if (n === null) return;
		if (n.kind === N_OBJECT) {
			const cleanedMap = isObj(cleaned) ? cleaned : {};
			const kept: string[] = n.keys.slice(0, n.objNextIdx);
			for (let i = n.objNextIdx; i < n.keys.length; i++) {
				const k = n.keys[i];
				const child = n.children.get(k);
				if (child === undefined) continue;
				const exists = cleanedMap[k] !== undefined;
				if (child.holdUntilFinish && !exists) {
					n.children.delete(k);
					continue;
				}
				child.holdUntilFinish = false;
				this.pruneHeldNodes(child, cleanedMap[k]);
				kept.push(k);
			}
			n.keys = kept;
		} else if (n.kind === N_ARRAY) {
			const cleanedArr = Array.isArray(cleaned) ? cleaned : [];
			for (let i = 0; i <= n.maxIdx; i++) {
				const elem = n.elements.get(i);
				if (elem === undefined) continue;
				elem.holdUntilFinish = false;
				this.pruneHeldNodes(elem, i < cleanedArr.length ? cleanedArr[i] : undefined);
			}
		}
	}

	private emitNode(node: Node | null, final: boolean): boolean {
		if (this.err !== null || node === null || node.holdUntilFinish) return false;
		switch (node.kind) {
			case N_STRING: {
				if (!node.strOpened) {
					if (!this.writeString("\"")) return false;
					node.strOpened = true;
				}
				if (node.strEmitted < node.strBuf.length) {
					if (!this.writeString(node.strBuf.slice(node.strEmitted))) return false;
					node.strEmitted = node.strBuf.length;
				}
				if (node.stringOpen && !final) return false;
				if (!node.strClosed) {
					if (!this.writeString("\"")) return false;
					node.strClosed = true;
					node.stringOpen = false;
				}
				return true;
			}
			case N_SCALAR:
				if (!node.scalarEmitted) {
					if (!this.writeString(node.scalarRaw)) return false;
					node.scalarEmitted = true;
				}
				return true;
			case N_OBJECT: {
				if (node.containerClosed) return true;
				if (!node.containerOpened) {
					const first = node.keys.length > 0 ? node.children.get(node.keys[0]) : undefined;
					if (!final && first !== undefined && first.holdUntilFinish) return false;
					if (!this.writeString("{")) return false;
					node.containerOpened = true;
				}
				while (node.objNextIdx < node.keys.length) {
					const idx = node.objNextIdx;
					const key = node.keys[idx];
					const child = node.children.get(key);
					if (child !== undefined && child.holdUntilFinish) return false;
					if (!node.commaEmitted.has(idx)) {
						if (idx > 0 && !this.writeString(",")) return false;
						if (!this.writeString('"') || !this.writeEscapedString(key) || !this.writeString('":')) return false;
						node.commaEmitted.add(idx);
					}
					if (!this.emitNode(child ?? null, final)) return false;
					node.objNextIdx++;
				}
				if (!final) return false;
				if (!this.writeString("}")) return false;
				node.containerClosed = true;
				return true;
			}
			case N_ARRAY: {
				if (node.containerClosed) return true;
				if (!node.containerOpened) {
					if (!this.writeString("[")) return false;
					node.containerOpened = true;
				}
				while (node.arrNextIdx <= node.maxIdx) {
					const idx = node.arrNextIdx;
					const elem = node.elements.get(idx);
					if (elem === undefined) {
						if (!final) return false;
						if (!node.commaEmitted.has(idx)) {
							if (idx > 0 && !this.writeString(",")) return false;
							if (!this.writeString("null")) return false;
							node.commaEmitted.add(idx);
						}
						node.arrNextIdx++;
						continue;
					}
					if (!node.commaEmitted.has(idx)) {
						if (idx > 0 && !this.writeString(",")) return false;
						node.commaEmitted.add(idx);
					}
					if (!this.emitNode(elem, final)) return false;
					node.arrNextIdx++;
				}
				if (!final) return false;
				if (!this.writeString("]")) return false;
				node.containerClosed = true;
				return true;
			}
		}
		return false;
	}
}

// VertexStreamingToolCall mirrors common.VertexStreamingToolCall.
export class VertexStreamingToolCall {
	readonly rawName: string;
	readonly name: string;
	readonly upstreamID: string;
	readonly id: string;
	readonly index: number;
	readonly assembler = new VertexPartialArgsAssembler();

	constructor(rawName: string, name: string, upstreamID: string, id: string, index: number) {
		this.rawName = rawName;
		this.name = name;
		this.upstreamID = upstreamID;
		this.id = id;
		this.index = index;
	}

	canContinueWith(fc: unknown): boolean {
		if (!isObj(fc)) return false;
		const args = fc["args"];
		if (args !== undefined && !isVertexStreamingFunctionCall(fc)) return false;
		const fcID = typeof fc["id"] === "string" ? fc["id"].trim() : "";
		if (fcID !== "" && this.upstreamID !== "" && fcID !== this.upstreamID) return false;
		const rawName = typeof fc["name"] === "string" ? fc["name"].trim() : "";
		if (rawName === "") return true;
		if (rawName !== this.rawName) return false;
		if (fcID !== "" && this.upstreamID !== "" && fcID === this.upstreamID) return true;
		return this.assembler.canAcceptContinuation(fc);
	}
}

function buildSegmentProbeJSON(path: Seg[], probeKey: string): string {
	let inner = `{"${escapeJSONStringContent(probeKey)}":1}`;
	for (let i = path.length - 1; i >= 0; i--) {
		const seg = path[i];
		if (seg.kind === "index") {
			inner = "[" + inner + "]";
		} else {
			inner = `{"${escapeJSONStringContent(seg.key)}":${inner}}`;
		}
	}
	return inner;
}

function segmentProbeKeyExists(cur: unknown, path: Seg[], probeKey: string): boolean {
	for (const seg of path) {
		if (seg.kind === "index") {
			if (!Array.isArray(cur) || cur.length === 0) return false;
			cur = cur[0];
		} else {
			if (!isObj(cur)) return false;
			const next = cur[seg.key];
			if (next === undefined) return false;
			cur = next;
		}
	}
	if (!isObj(cur)) return false;
	return cur[probeKey] !== undefined;
}
