import { useEffect, useState } from "preact/hooks";
import { apiSend } from "../api.ts";
import { ErrorNote, Toggle } from "../components.tsx";
import { formatDuration, formatTime } from "../format.ts";
import type { ProviderModel } from "../types.ts";
import type { RunFn } from "./CredentialsTable.tsx";

type TestResult = {
	ok: boolean;
	httpStatus: number | null;
	attempts: {
		credentialLabel: string;
		outcome: string;
		httpStatus: number | null;
		cooldownUntil: number | null;
		waitedMs: number;
	}[];
	error: { code: string; message: string } | null;
};

type Filter = "all" | "shown" | "hidden";

// Which models this connection exposes on /v1. Hidden models are not
// listed and requests for them are rejected.
export function ModelsSection(props: {
	providerId: string;
	connectionId: string;
	models: ProviderModel[];
	run: RunFn;
}) {
	const { providerId, connectionId, models, run } = props;
	const [model, setModel] = useState("");
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<Filter>("all");
	const [refreshMsg, setRefreshMsg] = useState<string | null>(null);
	const [pending, setPending] = useState<Map<string, boolean>>(new Map());

	useEffect(() => setPending(new Map()), [models]);

	const rowKey = (m: ProviderModel) => `${m.connectionId ?? ""}|${m.model}`;
	const isOn = (m: ProviderModel) => pending.get(rowKey(m)) ?? m.enabled;
	const shownCount = models.filter(isOn).length;
	const q = query.trim().toLowerCase();
	const visible = models.filter(
		(m) =>
			(q === "" || m.model.toLowerCase().includes(q)) &&
			(filter === "all" || (filter === "shown") === isOn(m)),
	);

	const setMany = (rows: ProviderModel[], enabled: boolean) => {
		const changed = rows.filter((m) => isOn(m) !== enabled);
		if (changed.length === 0) return;
		setPending((prev) => {
			const next = new Map(prev);
			for (const m of changed) next.set(rowKey(m), enabled);
			return next;
		});
		const own = changed.filter((m) => m.connectionId !== null);
		const shared = changed.filter((m) => m.connectionId === null);
		return run(async () => {
			if (own.length > 0) {
				await apiSend("PUT", `/api/providers/${providerId}/models/enabled`, {
					models: own.map((m) => m.model),
					connectionId,
					enabled,
				});
			}
			for (const m of shared) {
				await apiSend("PUT", `/api/providers/${providerId}/models/enabled`, {
					model: m.model,
					connectionId: null,
					enabled,
				});
			}
		});
	};

	const addModel = () =>
		run(async () => {
			await apiSend("POST", `/api/providers/${providerId}/models`, {
				model,
				connectionId,
			});
			setModel("");
		});

	const refresh = () =>
		run(async () => {
			const curated = models.some((m) => !m.enabled);
			const r = await apiSend<{ added: number; total: number }>(
				"POST",
				`/api/providers/${providerId}/connections/${connectionId}/models/refresh`,
			);
			setRefreshMsg(
				r.added === 0
					? `No new models. ${r.total} upstream.`
					: `${r.added} new ${r.added === 1 ? "model" : "models"}${curated ? ", hidden until you turn them on" : ""}.`,
			);
		});

	const scope = q === "" && filter === "all" ? "all" : `${visible.length}`;

	return (
		<div class="mp">
			<div class="section-head">
				<div>
					<h2 class="mt-0 mb-0">Models</h2>
					<div class="mp-count">
						<span class="num">{shownCount}</span> of <span class="num">{models.length}</span> exposed on the API
					</div>
				</div>
				<button onClick={refresh}>Refresh models</button>
			</div>
			{refreshMsg !== null && <div class="note">{refreshMsg}</div>}
			{models.length === 0 ? (
				<div class="empty">No models. Refresh, or add one by id below.</div>
			) : (
				<>
					<div class="mp-tools">
						<input
							class="grow"
							type="search"
							placeholder={`Search ${models.length} models`}
							value={query}
							onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
						/>
						<div class="seg">
							{(["all", "shown", "hidden"] as Filter[]).map((f) => (
								<button key={f} class={filter === f ? "on" : ""} onClick={() => setFilter(f)}>
									{f === "all" ? "All" : f === "shown" ? "Exposed" : "Hidden"}
								</button>
							))}
						</div>
					</div>
					<div class="mp-bulk">
						<button class="text-btn" disabled={visible.every(isOn)} onClick={() => setMany(visible, true)}>
							Expose {scope}
						</button>
						<button class="text-btn" disabled={!visible.some(isOn)} onClick={() => setMany(visible, false)}>
							Hide {scope}
						</button>
					</div>
					<div class="mp-list">
						{visible.length === 0 ? (
							<div class="mp-none muted">No models match.</div>
						) : (
							visible.map((m) => {
								const on = isOn(m);
								const slash = m.model.lastIndexOf("/");
								return (
									<div key={rowKey(m)} class={`mp-row${on ? "" : " off"}`} onClick={() => setMany([m], !on)}>
										<span class="mp-id mono-inline" title={m.model}>
											{slash > 0 && <span class="mp-vendor">{m.model.slice(0, slash + 1)}</span>}
											{m.model.slice(slash + 1)}
										</span>
										{m.source === "manual" && <span class="badge">manual</span>}
										{m.upstreamProtocol !== null && <span class="muted fs-12">→ {m.upstreamProtocol}</span>}
										<span onClick={(e) => e.stopPropagation()}>
											<Toggle small on={on} label={`Expose ${m.model}`} onChange={(v) => setMany([m], v)} />
										</span>
									</div>
								);
							})
						)}
					</div>
				</>
			)}
			<div class="row mt-8">
				<input
					class="grow mono-inline"
					placeholder="Add model id"
					value={model}
					onInput={(e) => setModel((e.target as HTMLInputElement).value)}
				/>
				<button disabled={model === ""} onClick={addModel}>
					Add model
				</button>
			</div>
		</div>
	);
}

export function TestConnection(props: {
	base: string;
	run: RunFn;
}) {
	const { base, run } = props;
	const [model, setModel] = useState("");
	const [result, setResult] = useState<TestResult | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [busy, setBusy] = useState(false);

	const test = async () => {
		setBusy(true);
		setError(null);
		setResult(null);
		try {
			const r = await apiSend<TestResult>("POST", `${base}/test`, { model });
			setResult(r);
		} catch (e) {
			setError(e);
		} finally {
			setBusy(false);
		}
		await run(async () => {});
	};

	return (
		<div>
			<h2>Test connection</h2>
			<div class="row w-560">
				<input
					class="grow mono-inline"
					placeholder="Model id to test"
					value={model}
					onInput={(e) => setModel((e.target as HTMLInputElement).value)}
				/>
				<button class="primary" disabled={busy || model === ""} onClick={test}>
					{busy ? "Testing…" : "Test"}
				</button>
			</div>
			<ErrorNote error={error} />
			{result !== null && (
				<div class="mt-8">
					<div class={result.ok ? "status-ok" : "status-err"}>
						{result.ok
							? `ok${result.httpStatus !== null ? ` (${result.httpStatus})` : ""}`
							: `failed${result.httpStatus !== null ? ` (${result.httpStatus})` : ""}`}
						{result.error !== null && (
							<span class="muted">
								{" "}
								— {result.error.code}: {result.error.message}
							</span>
						)}
					</div>
					{result.attempts.length > 0 && (
						<table class="tbl mt-8">
							<tbody>
								{result.attempts.map((a, i) => (
									<tr key={i}>
										<td data-label="Key">{a.credentialLabel}</td>
										<td data-label="Outcome" class="mono-inline">{a.outcome}</td>
										<td data-label="HTTP" class="num">{a.httpStatus ?? "—"}</td>
										<td data-label="Cooldown until" class="num">
											{a.cooldownUntil === null
												? "—"
												: formatTime(new Date(a.cooldownUntil).toISOString())}
										</td>
										<td data-label="Waited" class="num">{formatDuration(a.waitedMs)}</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
				</div>
			)}
		</div>
	);
}
