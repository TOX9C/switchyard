import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretBox } from "./repo.ts";

const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;

function sealWith(key: Buffer, plain: string): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return [VERSION, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
}

function openWith(key: Buffer, sealed: string): string {
	const parts = sealed.split(":");
	if (parts.length !== 4 || parts[0] !== VERSION) {
		throw new Error("Unrecognized sealed secret format");
	}
	const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parts[1] as string, "base64"));
	decipher.setAuthTag(Buffer.from(parts[2] as string, "base64"));
	const plain = Buffer.concat([decipher.update(Buffer.from(parts[3] as string, "base64")), decipher.final()]);
	return plain.toString("utf8");
}

export function loadSecretBox(dataDir: string): SecretBox {
	mkdirSync(dataDir, { recursive: true });
	const keyPath = join(dataDir, "secret.key");
	let key: Buffer;
	if (existsSync(keyPath)) {
		key = readFileSync(keyPath);
		if (key.length !== KEY_BYTES) {
			throw new Error(`${keyPath} must hold exactly ${KEY_BYTES} bytes`);
		}
	} else {
		key = randomBytes(KEY_BYTES);
		writeFileSync(keyPath, key, { mode: 0o600 });
	}
	return {
		seal: (plain) => sealWith(key, plain),
		open: (sealed) => openWith(key, sealed),
	};
}
