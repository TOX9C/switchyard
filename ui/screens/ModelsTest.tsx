import { useState } from "preact/hooks";
import { apiSend } from "../api.ts";
import { ErrorNote } from "../components.tsx";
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

export function ModelsSection(props: {
	providerId: string;
	connectionId: string;
	models: ProviderModel[];
	run: RunFn;
}) {
	const { providerId, connectionId, models, run } = props;
	const [model, setModel] = useState("");
	const [refreshMsg, setRefreshMsg] = useState<string | null>(null);

	const addModel = () =>
		run(async () => {
			await apiSend("POST", `/api/providers/${providerId}/models`, {
				model,
				connectionId,
			});
			setModel("");
		});

	const toggleModel = (m: ProviderModel) =>
		run(() =>
			apiSend("PUT", `/api/providers/${providerId}/models/enabled`, {
				model: m.model,
				connectionId: m.connectionId,
				enabled: !m.enabled,
			}),
		);

	const refresh = () =>
		run(async () => {
			const r = await apiSend<{ added: number; total: number }>(
				"POST",
				`/api/providers/${providerId}/connections/${connectionId}/models/refresh`,
			);
			setRefreshMsg(`Added ${r.added}, ${r.total} total.`);
		});

	return (
		<div>
			<div class="section-head">
				<h2>Models</h2>
				<button onClick={refresh}>Refresh models</button>
			</div>
			{refreshMsg !== null && <div class="note">{refreshMsg}</div>}
			{models.length === 0 ? (
				<div class="empty">No models.</div>
			) : (
				<table class="tbl">
					<tbody>
						{models.map((m) => (
							<tr key={m.model + (m.connectionId ?? "")}>
								<td data-label="Model" class="mono-inline">
									{m.model}
									{m.source === "manual" && <span class="badge"> manual</span>}
									{m.upstreamProtocol !== null && (
										<span class="muted"> → {m.upstreamProtocol}</span>
									)}
								</td>
								<td data-label="Enabled">
									<input
										type="checkbox"
										checked={m.enabled}
										onChange={() => toggleModel(m)}
									/>
								</td>
							</tr>
						))}
					</tbody>
				</table>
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
