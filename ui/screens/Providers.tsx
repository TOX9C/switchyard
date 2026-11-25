import { useEffect, useState } from "preact/hooks";
import { apiGet, apiSend } from "../api.ts";
import { Chevron, ErrorNote, ExternalIcon, WarnIcon } from "../components.tsx";
import { ProviderTile } from "../icons.tsx";
import type {
	CredentialView,
	OAuthBegin,
	ProviderModel,
	ProviderView,
	QuotaAccount,
} from "../types.ts";
import { ConnectionDetail } from "./ConnectionDetail.tsx";

export const COMPAT_KINDS = [
	["openai-compatible", "OpenAI Chat Completions"],
	["openai-responses-compatible", "OpenAI Responses"],
	["anthropic-compatible", "Anthropic"],
] as const;

const OAUTH_PROVIDERS = new Set(["claude-code", "antigravity"]);

export function connKey(pid: string, cid: string): string {
	return `${pid}/${cid}`;
}

export function Providers() {
	const [providers, setProviders] = useState<ProviderView[] | null>(null);
	const [creds, setCreds] = useState<Record<string, CredentialView[]>>({});
	const [models, setModels] = useState<Record<string, ProviderModel[]>>({});
	const [error, setError] = useState<unknown>(null);
	const [quota, setQuota] = useState<QuotaAccount[] | null>(null);
	const [quotaError, setQuotaError] = useState<unknown>(null);
	const [open, setOpen] = useState<Set<string>>(new Set());
	const [showAdd, setShowAdd] = useState(false);

	const load = async () => {
		setError(null);
		try {
			const ps = await apiGet<ProviderView[]>("/api/providers");
			setProviders(ps);
			const credMap: Record<string, CredentialView[]> = {};
			const modelMap: Record<string, ProviderModel[]> = {};
			await Promise.all(
				ps.flatMap((p) => [
					apiGet<ProviderModel[]>(`/api/providers/${p.id}/models`).then(
						(m) => (modelMap[p.id] = m),
					),
					...p.connections.map((c) =>
						apiGet<CredentialView[]>(
							`/api/providers/${p.id}/connections/${c.id}/credentials`,
						).then((k) => (credMap[connKey(p.id, c.id)] = k)),
					),
				]),
			);
			setCreds(credMap);
			setModels(modelMap);
		} catch (e) {
			setError(e);
		}
	};

	const fetchQuota = () => {
		setQuotaError(null);
		apiGet<{ accounts: QuotaAccount[] }>("/api/quota")
			.then((r) => setQuota(r.accounts))
			.catch((e) => {
				setQuota([]);
				setQuotaError(e);
			});
	};

	useEffect(() => {
		void load();
		fetchQuota();
	}, []);

	const toggle = (pid: string) => {
		setOpen((prev) => {
			const next = new Set(prev);
			if (next.has(pid)) next.delete(pid);
			else next.add(pid);
			return next;
		});
	};

	const attentionCount = (p: ProviderView): number =>
		p.connections.filter(
			(c) => c.enabledCredentialCount === 0 || c.disabled !== null,
		).length;

	return (
		<div>
			<div class="page-head">
				<div>
					<h1>Providers</h1>
					{providers !== null && (
						<div class="page-sub">
							{providers.length} providers · {providers.reduce((n, p) => n + p.connections.length, 0)} accounts
							{(() => {
								const need = providers.reduce((n, p) => n + attentionCount(p), 0);
								return need > 0 ? <span class="tone-bad"> · {need} need attention</span> : null;
							})()}
						</div>
					)}
				</div>
				<button class="ghost" onClick={() => setShowAdd((v) => !v)}>
					{showAdd ? "Close" : "Add compatible provider"}
				</button>
			</div>
			<ErrorNote error={error} />
			<ErrorNote error={quotaError} />
			{showAdd && <AddProviderForm onDone={() => { setShowAdd(false); void load(); }} />}
			{providers === null ? (
				<div class="empty">Loading…</div>
			) : providers.length === 0 ? (
				<div class="empty">No providers configured.</div>
			) : (
				providers.map((p) => {
					const isOpen = open.has(p.id);
					const att = attentionCount(p);
					return (
						<div key={p.id} class={`prov${isOpen ? " prov-open" : ""}`}>
							<button class="prov-row" onClick={() => toggle(p.id)} aria-expanded={isOpen}>
									<ProviderTile id={p.id} size={38} />
									<span class="prov-id">
										<span class="prov-name">{p.name}</span>
										<span class="prov-kind">
											{OAUTH_PROVIDERS.has(p.id) ? "Sign-in accounts" : p.builtin === false ? "Compatible endpoint" : "API keys"}
											{att > 0 && <span class="tone-bad"> · {att} {att === 1 ? "needs" : "need"} attention</span>}
										</span>
									</span>
									<span class="prov-stats">
										<span class="prov-stat">
											<span class="prov-stat-label">Accounts</span>
											{p.connections.length === 0 ? (
												<span class="prov-stat-value muted">Not set up</span>
											) : (
												<span class="prov-stat-value">
													<span class="health" aria-hidden="true">
														{p.connections.map((c) => (
															<i key={c.id} class={c.enabledCredentialCount === 0 || c.disabled !== null ? "bad" : "ok"} />
														))}
													</span>
													<span class="num">
														{p.connections.length - att}/{p.connections.length}
													</span>
												</span>
											)}
										</span>
										<span class="prov-stat">
											<span class="prov-stat-label">Credentials</span>
											<span class="prov-stat-value num">
												{p.connections.reduce((n, c) => n + c.enabledCredentialCount, 0)}
											</span>
										</span>
										<span class="prov-stat">
											<span class="prov-stat-label">Models</span>
											<span class="prov-stat-value num">{models[p.id]?.length ?? "–"}</span>
										</span>
									</span>
									<Chevron open={isOpen} />
								</button>
							{isOpen && (
								<div class="prov-body">
									{OAUTH_PROVIDERS.has(p.id) && (
										<OAuthPanel provider={p} onDone={() => void load()} />
									)}
									{p.connections.length === 0 && (
										<div class="empty">No connections.</div>
									)}
									{p.connections.map((c) => (
										<ConnectionDetail
											key={c.id}
											provider={p}
											connection={c}
											credentials={creds[connKey(p.id, c.id)] ?? []}
											models={models[p.id] ?? []}
											quotaAccount={
												quota?.find(
													(a) =>
														a.providerId === p.id &&
														a.connectionId === c.id,
												) ?? null
											}
											quotaPending={quota === null}
											onRefreshQuota={fetchQuota}
											onChanged={() => void load()}
										/>
									))}
								</div>
							)}
						</div>
					);
				})
			)}
		</div>
	);
}

function AddProviderForm(props: { onDone: () => void }) {
	const [name, setName] = useState("");
	const [id, setId] = useState("");
	const [kind, setKind] = useState<string>(COMPAT_KINDS[0][0]);
	const [baseUrl, setBaseUrl] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<unknown>(null);

	const submit = async () => {
		setBusy(true);
		setError(null);
		try {
			await apiSend("POST", "/api/providers", { id, name, kind, baseUrl });
			await apiSend("POST", `/api/providers/${id}/connections`, { id: "default" });
			props.onDone();
		} catch (e) {
			setError(e);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div class="box w-560">
			<h2 class="mt-0">Add compatible provider</h2>
			<ErrorNote error={error} />
			<div class="policy-grid">
				<label class="field">
					<span>Name</span>
					<input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
				</label>
				<label class="field">
					<span>ID</span>
					<input
						class="mono-inline"
						placeholder="my-provider"
						value={id}
						onInput={(e) => setId((e.target as HTMLInputElement).value)}
					/>
				</label>
				<label class="field">
					<span>Protocol</span>
					<select value={kind} onChange={(e) => setKind((e.target as HTMLSelectElement).value)}>
						{COMPAT_KINDS.map(([k, label]) => (
							<option key={k} value={k}>
								{label}
							</option>
						))}
					</select>
				</label>
				<label class="field">
					<span>Base URL</span>
					<input
						class="mono-inline"
						placeholder="https://api.example.com/v1"
						value={baseUrl}
						onInput={(e) => setBaseUrl((e.target as HTMLInputElement).value)}
					/>
				</label>
			</div>
			<button class="primary" disabled={busy || !id || !name || !baseUrl} onClick={submit}>
				{busy ? "Adding…" : "Add provider"}
			</button>
			<div class="muted fs-12">
				Creates the provider and a "default" connection. Add keys and models inside it.
			</div>
		</div>
	);
}

function OAuthPanel(props: { provider: ProviderView; onDone: () => void }) {
	const conns = props.provider.connections;
	const [cid, setCid] = useState(conns[0]?.id ?? "");
	const [customCid, setCustomCid] = useState("");
	const [pending, setPending] = useState<OAuthBegin | null>(null);
	const [callback, setCallback] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<unknown>(null);
	const [done, setDone] = useState<string | null>(null);

	const connectionId = customCid !== "" ? customCid : cid;

	const begin = async () => {
		setBusy(true);
		setError(null);
		try {
			const r = await apiSend<OAuthBegin>(
				"POST",
				`/api/oauth/${props.provider.id}/begin`,
				{ connectionId },
			);
			setPending(r);
			window.open(r.authorizeUrl, "_blank", "noopener");
		} catch (e) {
			setError(e);
		} finally {
			setBusy(false);
		}
	};

	const complete = async () => {
		if (pending === null) return;
		setBusy(true);
		setError(null);
		try {
			await apiSend("POST", "/api/oauth/complete", {
				state: pending.state,
				callback,
			});
			setDone("Signed in. Credential stored for " + connectionId + ".");
			setPending(null);
			setCallback("");
			props.onDone();
		} catch (e) {
			setError(e);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div class="box box-sm w-640">
			<div class="row">
				<span class="strong">Sign in — {props.provider.name}</span>
				{conns.length > 0 && (
					<select value={cid} onChange={(e) => { setCid((e.target as HTMLSelectElement).value); setCustomCid(""); }}>
						{conns.map((c) => (
							<option key={c.id} value={c.id}>
								{c.id}
							</option>
						))}
					</select>
				)}
				<input
					class="mono-inline iw-140"
					placeholder="connection id"
					value={customCid}
					onInput={(e) => setCustomCid((e.target as HTMLInputElement).value)}
				/>
				<button disabled={busy || connectionId === ""} onClick={begin}>
					Open sign-in <ExternalIcon />
				</button>
			</div>
			{pending !== null && (
				<div class="row mt-12">
					<input
						class="grow mono-inline"
						placeholder="Paste the callback URL here"
						value={callback}
						onInput={(e) => setCallback((e.target as HTMLInputElement).value)}
					/>
					<button class="primary" disabled={busy || callback === ""} onClick={complete}>
						Complete sign-in
					</button>
				</div>
			)}
			{done !== null && (
				<div class="notice">
					<WarnIcon />
					<span>{done}</span>
				</div>
			)}
			<ErrorNote error={error} />
		</div>
	);
}
