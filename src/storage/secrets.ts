import type { DatabaseSync } from "node:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { sealedSecret, type SealedSecret } from "../domain/account.ts";

export type SecretBox = {
	seal(value: string): SealedSecret;
	open(value: SealedSecret | string): string;
};

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function decodeKey(raw: string | undefined): Buffer {
	if (raw === undefined || raw.trim() === "") {
		throw new Error("SWITCHYARD_SECRET_KEY is required");
	}
	const value = raw.trim();
	if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
	const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
		throw new Error("SWITCHYARD_SECRET_KEY must be 32 bytes encoded as base64 or hex");
	}
	const key = Buffer.from(normalized, "base64");
	if (key.length !== 32) {
		throw new Error("SWITCHYARD_SECRET_KEY must be 32 bytes encoded as base64 or hex");
	}
	return key;
}

function decodePart(value: string, name: string, length?: number): Buffer {
	if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error(`invalid sealed secret ${name}`);
	const decoded = Buffer.from(value, "base64url");
	if (decoded.length === 0 || (length !== undefined && decoded.length !== length)) {
		throw new Error(`invalid sealed secret ${name}`);
	}
	return decoded;
}

export function loadSecretBox(env: NodeJS.ProcessEnv = process.env): SecretBox {
	const key = decodeKey(env.SWITCHYARD_SECRET_KEY);
	return {
		seal(value: string): SealedSecret {
			const iv = randomBytes(IV_BYTES);
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
			const tag = cipher.getAuthTag();
			return sealedSecret([
				VERSION,
				iv.toString("base64url"),
				tag.toString("base64url"),
				ciphertext.toString("base64url"),
			].join("."));
		},
		open(value: SealedSecret | string): string {
			const parts = value.split(".");
			if (parts.length !== 4 || parts[0] !== VERSION) throw new Error("invalid sealed secret");
			const iv = decodePart(parts[1] ?? "", "iv", IV_BYTES);
			const tag = decodePart(parts[2] ?? "", "tag", TAG_BYTES);
			const ciphertext = Buffer.from(parts[3] ?? "", "base64url");
			const decipher = createDecipheriv("aes-256-gcm", key, iv);
			decipher.setAuthTag(tag);
			return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
		},
	};
}

// A correctly sized key may belong to an entirely different backup. Verify
// before serving traffic or starting the background credential refreshers.
export function verifyStoredKey(db: DatabaseSync, secrets: SecretBox): void {
	let hasAccounts = false;
	for (const row of db.prepare("SELECT secret_sealed FROM accounts").iterate()) {
		hasAccounts = true;
		try {
			secrets.open(String(row.secret_sealed));
			return;
		} catch {
			// A single damaged credential should not prevent healthy accounts from starting.
		}
	}
	if (hasAccounts) throw new Error("Could not decrypt any stored account. Check the database and its matching SWITCHYARD_SECRET_KEY.");
}
