import { useState } from "preact/hooks";
import type { JSX } from "preact";
import { addAccount, addCatalogKeys, addCustomProvider, oauthImport } from "../api/providers.ts";
import { Button, Field, Icon, PopUpButton } from "../components.tsx";
import { splitKeys } from "./providers-model.ts";
import type { ConnectTarget } from "./providers-model.ts";

// The credential forms of the add flow. Each validates inline, submits, and
// reports success through onDone(message); a failed request shows under the
// field it belongs to.

type FormProps = { target: ConnectTarget; onDone: (message: string) => void };

function message(e: unknown, fallback: string): string {
	return e instanceof Error ? e.message : fallback;
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// Shared submit plumbing: busy flag, one error slot.
function useSubmit(): {
	busy: boolean;
	error: string | null;
	setError: (e: string | null) => void;
	run: (fn: () => Promise<void>, fallback: string) => Promise<void>;
} {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = async (fn: () => Promise<void>, fallback: string) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
		} catch (e) {
			setError(message(e, fallback));
		} finally {
			setBusy(false);
		}
	};
	return { busy, error, setError, run };
}

function Actions(props: { children: JSX.Element | (JSX.Element | false | null)[] }): JSX.Element {
	return <div class="ap-actions">{props.children}</div>;
}

export function KeysForm(props: FormProps): JSX.Element {
	const [keys, setKeys] = useState("");
	const { busy, error, setError, run } = useSubmit();
	const count = splitKeys(keys).length;
	const submit = () => {
		const list = splitKeys(keys);
		if (list.length === 0) {
			setError("Paste at least one key");
			return;
		}
		void run(async () => {
			const res = await addCatalogKeys(props.target.id, list);
			props.onDone(`Added ${plural(res.added, "account")}${res.skipped > 0 ? `, ${res.skipped} already there` : ""}`);
		}, "Couldn't add the keys");
	};
	return (
		<form class="ap-form" onSubmit={(e) => (e.preventDefault(), submit())}>
			<Field label="API keys" hint="One key per line. Each key becomes its own account." error={error}>
				<textarea
					class="input mono"
					rows={6}
					autoFocus
					spellcheck={false}
					aria-invalid={error !== null}
					value={keys}
					placeholder="sk-…"
					onInput={(e) => setKeys((e.target as HTMLTextAreaElement).value)}
				/>
			</Field>
			<Actions>
				{props.target.keyUrl !== null && (
					<a class="ap-link" href={props.target.keyUrl} target="_blank" rel="noopener noreferrer">
						Get a key <Icon name="externalLink" size={11} />
					</a>
				)}
				<span class="spacer" />
				<Button variant="primary" type="submit" disabled={busy}>
					{busy ? "Adding…" : count > 1 ? `Add ${count} keys` : "Add key"}
				</Button>
			</Actions>
		</form>
	);
}

export function ImportForm(props: FormProps): JSX.Element {
	const [text, setText] = useState("");
	const { busy, error, setError, run } = useSubmit();
	const submit = () => {
		if (text.trim() === "") {
			setError("Paste the auth file or token first");
			return;
		}
		void run(async () => {
			const res = await oauthImport(props.target.id, text);
			props.onDone(`Imported ${res.email ?? res.label}`);
		}, "Import failed");
	};
	return (
		<form class="ap-form" onSubmit={(e) => (e.preventDefault(), submit())}>
			<Field label="Auth file or token" hint="Paste the CLI's auth file contents, or a bare token." error={error}>
				<textarea
					class="input mono"
					rows={6}
					autoFocus
					spellcheck={false}
					aria-invalid={error !== null}
					value={text}
					onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
				/>
			</Field>
			<Actions>
				<span class="spacer" />
				<Button variant="primary" type="submit" disabled={busy}>{busy ? "Importing…" : "Import"}</Button>
			</Actions>
		</form>
	);
}

// One key for a connected custom provider.
export function AccountKeyForm(props: FormProps): JSX.Element {
	const [label, setLabel] = useState("");
	const [key, setKey] = useState("");
	const { busy, error, setError, run } = useSubmit();
	const submit = () => {
		if (key.trim() === "") {
			setError("Enter the API key");
			return;
		}
		void run(async () => {
			const res = await addAccount({ provider: props.target.id, apiKey: key.trim(), ...(label.trim() === "" ? {} : { label: label.trim() }) });
			props.onDone(`Added ${res.account.label || "the key"}`);
		}, "Couldn't add the key");
	};
	return (
		<form class="ap-form" onSubmit={(e) => (e.preventDefault(), submit())}>
			<Field label="Label" hint="Optional. Shown instead of the account id.">
				<input class="input" value={label} placeholder="Work key" onInput={(e) => setLabel((e.target as HTMLInputElement).value)} />
			</Field>
			<Field label="API key" error={error}>
				<input
					class="input mono"
					type="password"
					autoFocus
					aria-invalid={error !== null}
					value={key}
					placeholder="sk-…"
					onInput={(e) => setKey((e.target as HTMLInputElement).value)}
				/>
			</Field>
			<Actions>
				<span class="spacer" />
				<Button variant="primary" type="submit" disabled={busy}>{busy ? "Adding…" : "Add key"}</Button>
			</Actions>
		</form>
	);
}

const PROTOCOLS = [
	{ value: "openai-chat", label: "OpenAI chat completions" },
	{ value: "openai-responses", label: "OpenAI responses" },
	{ value: "anthropic", label: "Anthropic messages" },
] as const;

type CustomErrors = { id?: string; baseUrl?: string };

function validateCustom(id: string, baseUrl: string): CustomErrors {
	const errors: CustomErrors = {};
	if (id === "") errors.id = "Pick an id";
	else if (/[\s/]/.test(id)) errors.id = "No spaces or slashes";
	if (baseUrl === "") errors.baseUrl = "Enter the API's base URL";
	else if (!/^https?:\/\/\S+$/.test(baseUrl)) errors.baseUrl = "Starts with http:// or https://";
	return errors;
}

export function CustomForm(props: { onDone: (message: string) => void }): JSX.Element {
	const [id, setId] = useState("");
	const [name, setName] = useState("");
	const [baseUrl, setBaseUrl] = useState("");
	const [protocol, setProtocol] = useState<string>("openai-chat");
	const [keys, setKeys] = useState("");
	const [fieldErrors, setFieldErrors] = useState<CustomErrors>({});
	const { busy, error, run } = useSubmit();
	const submit = () => {
		const errors = validateCustom(id.trim(), baseUrl.trim());
		setFieldErrors(errors);
		if (errors.id !== undefined || errors.baseUrl !== undefined) return;
		void run(async () => {
			const res = await addCustomProvider({ id: id.trim(), name: name.trim() || id.trim(), baseUrl: baseUrl.trim(), protocol, keys: splitKeys(keys) });
			props.onDone(`Added ${res.provider.name}${res.added > 0 ? ` with ${plural(res.added, "account")}` : ""}`);
		}, "Couldn't add the provider");
	};
	const text = (value: string, set: (v: string) => void, placeholder: string, extra: { mono?: boolean; autoFocus?: boolean; invalid?: boolean } = {}) => (
		<input
			class={extra.mono === true ? "input mono" : "input"}
			value={value}
			placeholder={placeholder}
			autoFocus={extra.autoFocus}
			aria-invalid={extra.invalid}
			spellcheck={false}
			onInput={(e) => set((e.target as HTMLInputElement).value)}
		/>
	);
	return (
		<form class="ap-form" onSubmit={(e) => (e.preventDefault(), submit())}>
			<div class="ap-grid">
				<Field label="ID" hint="Used in model names, as id/model." error={fieldErrors.id}>
					{text(id, setId, "my-provider", { mono: true, autoFocus: true, invalid: fieldErrors.id !== undefined })}
				</Field>
				<Field label="Name">{text(name, setName, "My provider")}</Field>
			</div>
			<Field label="Base URL" error={fieldErrors.baseUrl}>
				{text(baseUrl, setBaseUrl, "https://api.example.com/v1", { mono: true, invalid: fieldErrors.baseUrl !== undefined })}
			</Field>
			<div class="field">
				<span class="field-label">Protocol</span>
				<PopUpButton value={protocol} onChange={setProtocol} label="Protocol">
					{PROTOCOLS.map((p) => (
						<option key={p.value} value={p.value}>{p.label}</option>
					))}
				</PopUpButton>
			</div>
			<Field label="API keys" hint="Optional. One per line." error={error}>
				<textarea class="input mono" rows={3} spellcheck={false} value={keys} onInput={(e) => setKeys((e.target as HTMLTextAreaElement).value)} />
			</Field>
			<Actions>
				<span class="spacer" />
				<Button variant="primary" type="submit" disabled={busy}>{busy ? "Adding…" : "Add provider"}</Button>
			</Actions>
		</form>
	);
}
