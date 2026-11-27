// Ported from cliproxy/internal/util/translator.go @ 47f18e4 (FixJSON) and ojson.Valid/IsObject usage.

/** Convert single-quoted pseudo-JSON into RFC 8259 JSON (best effort). */
export function fixJSON(input: string): string {
	let out = "";
	let inDouble = false;
	let inSingle = false;
	let escaped = false;

	const writeConverted = (r: string): void => {
		if (r === '"') {
			out += '\\"';
			return;
		}
		out += r;
	};

	const runes = [...input];
	for (let i = 0; i < runes.length; i++) {
		const r = runes[i]!;

		if (inDouble) {
			out += r;
			if (escaped) {
				escaped = false;
				continue;
			}
			if (r === "\\") {
				escaped = true;
				continue;
			}
			if (r === '"') inDouble = false;
			continue;
		}

		if (inSingle) {
			if (escaped) {
				escaped = false;
				switch (r) {
					case "n":
					case "r":
					case "t":
					case "b":
					case "f":
					case "/":
					case '"':
						out += "\\" + r;
						break;
					case "\\":
						out += "\\\\";
						break;
					case "'":
						out += "'";
						break;
					case "u": {
						out += "\\u";
						for (let k = 0; k < 4 && i + 1 < runes.length; k++) {
							const peek = runes[i + 1]!;
							if ((peek >= "0" && peek <= "9") || (peek >= "a" && peek <= "f") || (peek >= "A" && peek <= "F")) {
								out += peek;
								i++;
							} else {
								break;
							}
						}
						break;
					}
					default:
						out += "\\" + r;
				}
				continue;
			}
			if (r === "\\") {
				escaped = true;
				continue;
			}
			if (r === "'") {
				out += '"';
				inSingle = false;
				continue;
			}
			writeConverted(r);
			continue;
		}

		if (r === '"') {
			inDouble = true;
			out += r;
			continue;
		}
		if (r === "'") {
			inSingle = true;
			out += '"';
			continue;
		}
		out += r;
	}

	if (inSingle) out += '"';
	return out;
}

function tryParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** ojson.Valid && parsed.IsObject() */
export function isJSONObjectText(text: string): boolean {
	const v = tryParse(text);
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function parseJSONLenient(text: string): unknown {
	return tryParse(text);
}
