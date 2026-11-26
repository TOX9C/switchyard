import { useEffect, useState } from "preact/hooks";
import { apiSend } from "../api.ts";
import { ErrorNote, Toggle } from "../components.tsx";
import { formatDuration } from "../format.ts";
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

type TestRow = { state: "idle" | "running" | "done"; result: TestResult | null; error: string | null; ms: number | null };

// One click tests every exposed model with a tiny prompt; each test is a
// real request, so it also shows up in Logs under the connection-test client.
export function TestConnection(props: { base: string; run: RunFn; models: string[] }) {
	const { base, run, models } = props;
	const [rows, setRows] = useState<Map<string, TestRow>>(new Map());
	const [busy, setBusy] = useState(false);
	const [custom, setCustom] = useState("");

	const testOne = async (model: string) => {
		setRows((m) => new Map(m).set(model, { state: "running", result: null, error: null, ms: null }));
		const t0 = performance.now();
		try {
			const r = await apiSend<TestResult>("POST", `${base}/test`, { model });
			setRows((m) => new Map(m).set(model, { state: "done", result: r, error: null, ms: performance.now() - t0 }));
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			setRows((m) => new Map(m).set(model, { state: "done", result: null, error: msg, ms: performance.now() - t0 }));
		}
	};

	const testAll = async () => {
		setBusy(true);
		try {
			for (const m of models) await testOne(m);
		} finally {
			setBusy(false);
		}
		await run(async () => {});
	};

	const list = [...models, ...[...rows.keys()].filter((m) => !models.includes(m))];
	const done = [...rows.values()].filter((r) => r.state === "done");
	const passed = done.filter((r) => r.result?.ok).length;

	return (
		<div>
			<div class="section-head">
				<h2>Test connection</h2>
				<button class="primary" disabled={busy || models.length === 0} onClick={testAll}>
					{busy ? "Testing…" : `Test ${models.length === 1 ? "the exposed model" : `all ${models.length} exposed models`}`}
				</button>
			</div>
			{done.length > 0 && (
				<div class={`mb-8 ${passed === done.length ? "status-ok" : "status-err"}`}>
					{passed} of {done.length} passed
				</div>
			)}
			{list.length === 0 ? (
				<div class="empty">No exposed models to test. Turn some on in Models above.</div>
			) : (
				<table class="tbl">
					<thead>
						<tr>
							<th>Model</th>
							<th>Result</th>
							<th>Key</th>
							<th class="num">Time</th>
							<th />
						</tr>
					</thead>
					<tbody>
						{list.map((m) => {
							const r = rows.get(m);
							const res = r?.result ?? null;
							const last = res?.attempts[res.attempts.length - 1];
							return (
								<tr key={m}>
									<td data-label="Model" class="mono-inline">{m}</td>
									<td data-label="Result">
										{r === undefined ? (
											<span class="muted">not tested</span>
										) : r.state === "running" ? (
											<span class="run-badge"><span class="run-dot" />testing</span>
										) : res?.ok ? (
											<span class="status-ok">ok{res.httpStatus !== null ? ` ${res.httpStatus}` : ""}</span>
										) : (
											<span class="status-err" title={res?.error?.message ?? r.error ?? ""}>
												failed{res?.httpStatus != null ? ` ${res.httpStatus}` : ""}
												<span class="muted"> {res?.error?.code ?? r.error ?? ""}</span>
											</span>
										)}
									</td>
									<td data-label="Key" class="mono-inline">
										{last === undefined ? "—" : last.credentialLabel}
										{res !== null && res.attempts.length > 1 && <span class="muted"> +{res.attempts.length - 1}</span>}
									</td>
									<td data-label="Time" class="num">{r?.ms == null ? "—" : formatDuration(r.ms)}</td>
									<td class="num">
										<button class="ghost" disabled={busy || r?.state === "running"} onClick={() => testOne(m)}>
											Test
										</button>
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
			<div class="row w-560 mt-12">
				<input
					class="grow mono-inline"
					placeholder="Test another model id"
					value={custom}
					onInput={(e) => setCustom((e.target as HTMLInputElement).value)}
				/>
				<button disabled={busy || custom.trim() === ""} onClick={() => testOne(custom.trim())}>
					Test
				</button>
			</div>
		</div>
	);
}
