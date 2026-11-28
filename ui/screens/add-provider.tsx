import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { addCatalogKeys, addCustomProvider, getCatalog, oauthImport } from "../api/providers.ts";
import type { CatalogEntry } from "../api/types.ts";
import { Btn, Field, Icon, ProviderLogo } from "../components.tsx";
import { OAuthBox } from "./oauth-box.tsx";

const GROUPS: { key: CatalogEntry["group"]; title: string }[] = [
	{ key: "subscription", title: "Subscriptions" },
	{ key: "api-key", title: "API key" },
	{ key: "custom", title: "Custom" },
];

const METHOD_LABEL: Record<string, string> = {
	oauth: "Sign in",
	"device-code": "Device code",
	"token-import": "Import token",
	"api-key": "API key",
};

function message(e: unknown, fallback: string): string {
	return e instanceof Error ? e.message : fallback;
}

function splitKeys(text: string): string[] {
	return text.split(/\r?\n/).map((k) => k.trim()).filter((k) => k !== "");
}

export function KeysForm(props: { entry: CatalogEntry; onAdded: () => void }): JSX.Element {
	const [keys, setKeys] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [result, setResult] = useState<string | null>(null);
	const submit = async () => {
		const list = splitKeys(keys);
		if (list.length === 0) { setError("Paste at least one key"); return; }
		setBusy(true);
		setError(null);
		try {
			const res = await addCatalogKeys(props.entry.id, list);
			setResult(`Added ${res.added} account${res.added === 1 ? "" : "s"}${res.skipped > 0 ? `, ${res.skipped} already there` : ""}.`);
			setKeys("");
			props.onAdded();
		} catch (e) {
			setError(message(e, "failed to add keys"));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div class="picker-form">
			<Field label="API keys" hint="One key per line. Each key becomes its own account." error={error}>
				<textarea class="input mono" rows={5} value={keys} onInput={(e) => setKeys((e.target as HTMLTextAreaElement).value)} />
			</Field>
			<div class="picker-actions">
				{props.entry.keyUrl !== undefined && (
					<a class="dim" href={props.entry.keyUrl} target="_blank" rel="noopener noreferrer">Get a key <Icon name="link" size={12} /></a>
				)}
				<span class="spacer" />
				{result !== null && <span class="dim">{result}</span>}
				<Btn variant="primary" onClick={() => void submit()} disabled={busy}>{busy ? "Adding…" : "Add keys"}</Btn>
			</div>
		</div>
	);
}

export function ImportForm(props: { entry: CatalogEntry; onAdded: () => void }): JSX.Element {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<string | null>(null);
	const submit = async () => {
		if (text.trim() === "") { setError("Paste the auth file or token first"); return; }
		setBusy(true);
		setError(null);
		try {
			const res = await oauthImport(props.entry.id, text);
			setDone(`Imported ${res.email ?? res.label}.`);
			setText("");
			props.onAdded();
		} catch (e) {
			setError(message(e, "import failed"));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div class="picker-form">
			<Field label="Import from the CLI" hint="Paste the CLI's auth file contents or a token." error={error}>
				<textarea class="input mono" rows={4} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
			</Field>
			<div class="picker-actions">
				<span class="spacer" />
				{done !== null && <span class="dim">{done}</span>}
				<Btn onClick={() => void submit()} disabled={busy}>{busy ? "Importing…" : "Import"}</Btn>
			</div>
		</div>
	);
}

function CustomForm(props: { onAdded: () => void }): JSX.Element {
	const [id, setId] = useState("");
	const [name, setName] = useState("");
	const [baseUrl, setBaseUrl] = useState("");
	const [protocol, setProtocol] = useState("openai-chat");
	const [keys, setKeys] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const submit = async () => {
		setBusy(true);
		setError(null);
		try {
			await addCustomProvider({ id: id.trim(), name: name.trim() || id.trim(), baseUrl: baseUrl.trim(), protocol, keys: splitKeys(keys) });
			props.onAdded();
		} catch (e) {
			setError(message(e, "failed to add provider"));
		} finally {
			setBusy(false);
		}
	};
	const input = (value: string, set: (v: string) => void, placeholder: string) => (
		<input class="input" value={value} placeholder={placeholder} onInput={(e) => set((e.target as HTMLInputElement).value)} />
	);
	return (
		<div class="picker-form">
			<div class="picker-grid">
				<Field label="ID" hint="Used in model names: id/model">{input(id, setId, "my-provider")}</Field>
				<Field label="Name">{input(name, setName, "My provider")}</Field>
			</div>
			<Field label="Base URL">{input(baseUrl, setBaseUrl, "https://api.example.com/v1")}</Field>
			<Field label="Protocol">
				<select class="input" value={protocol} onChange={(e) => setProtocol((e.target as HTMLSelectElement).value)}>
					<option value="openai-chat">OpenAI chat completions</option>
					<option value="openai-responses">OpenAI responses</option>
					<option value="anthropic">Anthropic messages</option>
				</select>
			</Field>
			<Field label="API keys" hint="One per line" error={error}>
				<textarea class="input mono" rows={3} value={keys} onInput={(e) => setKeys((e.target as HTMLTextAreaElement).value)} />
			</Field>
			<div class="picker-actions">
				<span class="spacer" />
				<Btn variant="primary" onClick={() => void submit()} disabled={busy}>{busy ? "Adding…" : "Add provider"}</Btn>
			</div>
		</div>
	);
}

function Detail(props: { entry: CatalogEntry; onAdded: () => void }): JSX.Element {
	const { entry } = props;
	const signIn = entry.methods.includes("oauth") || entry.methods.includes("device-code");
	return (
		<div class="picker-detail">
			<div class="picker-detail-head">
				<ProviderLogo id={entry.id} logo={entry.logo} size={30} />
				<div>
					<div class="picker-name">{entry.name}</div>
					<div class="dim">{entry.description}</div>
				</div>
			</div>
			{entry.group === "custom" && <CustomForm onAdded={props.onAdded} />}
			{entry.methods.includes("api-key") && entry.group !== "custom" && <KeysForm entry={entry} onAdded={props.onAdded} />}
			{signIn && <OAuthBox providerId={entry.id} onDone={props.onAdded} />}
			{entry.methods.includes("token-import") && <ImportForm entry={entry} onAdded={props.onAdded} />}
		</div>
	);
}

// The "Add provider" window: every supported provider not yet connected,
// grouped by how it connects, with a search box and the connect form for the
// selected one.
export function AddProviderDialog(props: { onClose: () => void; onAdded: () => void }): JSX.Element {
	const [entries, setEntries] = useState<CatalogEntry[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState<CatalogEntry | null>(null);

	useEffect(() => {
		const ctrl = new AbortController();
		getCatalog(ctrl.signal)
			.then((res) => setEntries(res.entries))
			.catch((e) => { if (!ctrl.signal.aborted) setError(message(e, "failed to load providers")); });
		const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") props.onClose(); };
		window.addEventListener("keydown", onKey);
		return () => { ctrl.abort(); window.removeEventListener("keydown", onKey); };
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		return (entries ?? []).filter((e) => q === "" || e.name.toLowerCase().includes(q) || e.id.includes(q) || e.description.toLowerCase().includes(q));
	}, [entries, query]);

	return (
		<div class="picker-backdrop" onClick={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
			<div class="picker" role="dialog" aria-modal="true" aria-label="Add provider">
				<div class="picker-head">
					<strong>Add provider</strong>
					<input class="input picker-search" placeholder="Search providers" value={query} autoFocus onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
					<button type="button" class="btn btn-ghost btn-sm" onClick={props.onClose} aria-label="Close"><Icon name="x" size={14} /></button>
				</div>
				<div class="picker-body">
					<div class="picker-list">
						{error !== null && <div class="field-error">{error}</div>}
						{entries === null && error === null && <div class="dim">Loading…</div>}
						{GROUPS.map((g) => {
							const items = filtered.filter((e) => e.group === g.key);
							if (items.length === 0) return null;
							return (
								<div key={g.key}>
									<div class="picker-group">{g.title}</div>
									{items.map((e) => (
										<button type="button" key={e.id} class={`picker-row${selected?.id === e.id ? " on" : ""}`} onClick={() => setSelected(e)}>
											<ProviderLogo id={e.id} logo={e.logo} size={22} />
											<span class="picker-row-name">{e.name}</span>
											<span class="picker-methods">{e.methods.map((m) => METHOD_LABEL[m] ?? m).join(" · ")}</span>
										</button>
									))}
								</div>
							);
						})}
					</div>
					{selected === null
						? <div class="picker-detail dim picker-empty">Choose a provider to connect it.</div>
						: <Detail key={selected.id} entry={selected} onAdded={props.onAdded} />}
				</div>
			</div>
		</div>
	);
}
