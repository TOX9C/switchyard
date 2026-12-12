import type { Credential } from "../providers/types.ts";

// Provider errors can echo headers or credentials inside ordinary sentences.
// Clean them before any client, logging, cooldown or retry-notice fan-out.
export function redactDiagnostic(text: string, credential?: Credential): string {
	const secrets = credential === undefined ? [] : credential.kind === "api-key"
		? [credential.key] : [credential.accessToken, credential.refreshToken];
	for (const secret of secrets) {
		if (secret) text = text.replaceAll(secret, "[REDACTED]");
	}
	return text
		.replace(/\b(Bearer|Authorization["']?\s*[:=]\s*["']?Basic)\s+[^\s"',;]+/gi, "$1 [REDACTED]")
		.replace(/\b((?:x[-_])?(?:goog[-_])?api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|authorization)(["']?\s*[:=]\s*["']?)(?!Bearer\s|Basic\s)[^\s"',;]+/gi, "$1$2[REDACTED]");
}
