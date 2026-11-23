const REDACTIONS: [RegExp, string][] = [
	[/Bearer\s+\S+/g, "[redacted]"],
	[/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
	[/nvapi-[A-Za-z0-9_-]+/g, "[redacted]"],
	[/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]"],
	[/ya29\.[0-9A-Za-z._-]+/g, "[redacted]"],
	[/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted]"],
];

const MAX_LEN = 300;

function stripControls(s: string): string {
	let out = "";
	for (const ch of s) {
		const c = ch.codePointAt(0) ?? 0;
		if (c < 32 || c === 127) continue;
		out += ch;
	}
	return out;
}

// Every upstream-derived string that can reach the client, a stream error
// event, or the log goes through here: secrets become "[redacted]", control
// characters are stripped, and the result is capped at 300 chars.
export function sanitizeMessage(s: string): string {
	let out = s;
	for (const [pattern, replacement] of REDACTIONS) {
		out = out.replace(pattern, replacement);
	}
	return stripControls(out).slice(0, MAX_LEN);
}
