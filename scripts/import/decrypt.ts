import { createDecipheriv, createHash, scryptSync } from "node:crypto";

// Ported narrowly from upstream OmniRoute src/lib/db/encryption.ts and
// providers/providerSpecificDataSecrets.ts. Only the decrypt routine and the
// declared secret-field list; no env or database side effects.

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 16;
const KEY_LENGTH = 32;
const AUTH_TAG_LENGTH = 16;
const PREFIX = "enc:v1:";
const STATIC_SALT = "omniroute-field-encryption-v1";

// Declared providerSpecificData fields that hold credentials at rest
// (upstream PROVIDER_SPECIFIC_SECRET_FIELDS). Only these nested keys are
// decrypted; identity/workspace fields stay untouched.
export const PROVIDER_SPECIFIC_SECRET_FIELDS = [
	"consoleApiKey",
	"alibabaConsoleCookie",
	"alibabaConsoleSecToken",
	"xiaomiMimoConsoleCookie",
	"qwenCloudCookie",
	"qwenCloudSecToken",
	"volcConsoleCookie",
	"volcCsrfToken",
	"ollamaUsageCookie",
	"ollamaCloudUsageCookie",
	"ollamaCloudCookie",
	"usageCookie",
	"accessToken",
	"refreshToken",
	"idToken",
	"apiKey",
	"secretAccessKey",
	"awsSecretAccessKey",
	"sessionToken",
	"awsSessionToken",
	"openCodeGoAuthCookie",
	"opencodeGoAuthCookie",
	"authCookie",
	"extraApiKeys",
	"billingPortalUrl",
	"copilotToken",
	"dcaToken",
	"clientSecret",
	"recaptchaV3Token",
	"cookie",
	"cookies",
	"storageState",
	"origins",
	"token",
	"token_v2",
	"userToken",
	"access_token",
	"refresh_token",
	"jwt",
	"sso",
	"sso-rw",
	"session",
	"session-token",
	"sessionCookie",
	"sessionKey",
	"sessionid",
	"__Secure-next-auth.session-token",
	"__Secure-authjs.session-token",
	"__Secure-better-auth.session_token",
	"__Secure-1PSID",
	"__Secure-1PSIDTS",
	"__client",
	"__session",
	"__vercel_session",
	"app-config-uuid",
	"hy_token",
	"hf-chat",
	"p-b",
	"kimi-auth",
	"duckai",
	"chatglm_session",
	"manus_session",
	"ecto_1_sess",
	"abra_sess",
	"convex-session-id",
	"convexSessionId",
	"nt_session",
	"si_ses_id",
	"ttwid",
	"arena-auth-prod-v1",
	"arena-auth-prod-v1.0",
	"arena-auth-prod-v1.1",
	"maxaiAccessToken",
	"ucCookies",
	"ucClientCookie",
	"clientCookie",
	"wordpress_logged_in",
] as const;

export type SourceDecrypt = (
	value: string | null | undefined,
	where: string,
) => string | null | undefined;

function tryKey(key: Buffer, ivHex: string, ctHex: string, tagHex: string): string | null {
	try {
		const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, "hex"), {
			authTagLength: AUTH_TAG_LENGTH,
		});
		decipher.setAuthTag(Buffer.from(tagHex, "hex"));
		return (
			decipher.update(ctHex, "hex", "utf8") + decipher.final("utf8")
		);
	} catch {
		return null;
	}
}

// `where` identifies the field (e.g. "connection c1 api_key") for error
// messages. It must never contain the value itself.
export function createSourceDecrypt(secret: string | undefined): SourceDecrypt {
	const keys: Buffer[] = [];
	if (secret !== undefined && secret.trim() !== "") {
		keys.push(scryptSync(secret, STATIC_SALT, KEY_LENGTH));
		const dynamicSalt = createHash("sha256").update(secret).digest().subarray(0, 16);
		keys.push(scryptSync(secret, dynamicSalt, KEY_LENGTH));
	}
	return (value, where) => {
		if (value === null || value === undefined || value === "") return value;
		if (!value.startsWith(PREFIX)) return value;
		if (keys.length === 0) {
			throw new Error(`cannot decrypt ${where}: no source encryption key provided`);
		}
		const parts = value.slice(PREFIX.length).split(":");
		if (parts.length !== 3) {
			throw new Error(`cannot decrypt ${where}: malformed enc:v1 value`);
		}
		const [ivHex, ctHex, tagHex] = parts as [string, string, string];
		for (const key of keys) {
			const plain = tryKey(key, ivHex, ctHex, tagHex);
			if (plain !== null) return plain;
		}
		throw new Error(`cannot decrypt ${where}: authentication failed`);
	};
}

// Decrypt the declared secret fields inside a provider_specific_data JSON
// object. The column itself is normally plaintext JSON; if the whole value is
// an enc:v1 envelope it is decrypted first. Returns a fresh object.
export function decryptProviderSpecificData(
	raw: string | null | undefined,
	dec: SourceDecrypt,
	where: string,
): Record<string, unknown> {
	if (raw === null || raw === undefined || raw.trim() === "") return {};
	let text = raw;
	if (text.startsWith(PREFIX)) {
		text = String(dec(text, `${where} provider_specific_data`) ?? "");
	}
	let obj: unknown;
	try {
		obj = JSON.parse(text);
	} catch {
		throw new Error(`cannot parse provider_specific_data for ${where}`);
	}
	if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return {};
	const out = { ...(obj as Record<string, unknown>) };
	for (const field of PROVIDER_SPECIFIC_SECRET_FIELDS) {
		const v = out[field];
		if (typeof v === "string" && v !== "") {
			out[field] = dec(v, `${where} providerSpecificData.${field}`);
		} else if (Array.isArray(v)) {
			out[field] = v.map((entry) =>
				typeof entry === "string" && entry !== ""
					? dec(entry, `${where} providerSpecificData.${field}[]`)
					: entry,
			);
		}
	}
	return out;
}
