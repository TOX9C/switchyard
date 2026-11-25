import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import { apiGet, apiSend } from "../api.ts";
import { ErrorNote } from "../components.tsx";
import type { ProxyConnection, ProxyTestResult, ProxyView } from "../types.ts";

type TestState = { key: string; result: ProxyTestResult | null; error: unknown };

export function Proxy() {
	const [data, setData] = useState<ProxyView | null>(null);
	const [globalUrl, setGlobalUrl] = useState("");
	const [error, setError] = useState<unknown>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [connDrafts, setConnDrafts] = useState<Record<string, string>>({});
	const [bulkDrafts, setBulkDrafts] = useState<Record<string, string>>({});
	const [tests, setTests] = useState<Record<string, TestState>>({});

	const load = () => {
		apiGet<ProxyView>("/api/proxy")
			.then((d) => {
				setData(d);
				setGlobalUrl(d.global?.url ?? "");
				setConnDrafts(
					Object.fromEntries(
						d.connections.map((c) => [
							c.providerId + "/" + c.connectionId,
							c.proxy,
						]),
					),
				);
			})
			.catch(setError);
	};

	useEffect(load, []);

	const saveGlobal = async () => {
		setError(null);
		setNotice(null);
		try {
			const url = globalUrl.trim();
			await apiSend("PUT", "/api/proxy", {
				global: url === "" ? null : { url },
			});
			setNotice(url === "" ? "Global proxy cleared." : "Global proxy saved.");
			load();
		} catch (e) {
			setError(e);
		}
	};

	const setConn = async (providerId: string, connectionId: string, proxy: string) => {
		setError(null);
		try {
			await apiSend(
				"PUT",
				`/api/proxy/connections/${providerId}/${connectionId}`,
				{ proxy },
			);
			load();
		} catch (e) {
			setError(e);
		}
	};

	const applyBulk = async (providerId: string) => {
		const proxy = (bulkDrafts[providerId] ?? "").trim();
		if (proxy === "") return;
		setError(null);
		try {
			await apiSend("POST", "/api/proxy/bulk", { providerId, proxy });
			setNotice(`Applied to all connections of ${providerId}.`);
			load();
		} catch (e) {
			setError(e);
		}
	};

	const runTest = async (providerId: string, connectionId: string) => {
		const key = `${providerId}/${connectionId}`;
		setTests((t) => ({ ...t, [key]: { key, result: null, error: null } }));
		try {
			const result = await apiSend<ProxyTestResult>("POST", "/api/proxy/test", {
				providerId,
				connectionId,
			});
			setTests((t) => ({ ...t, [key]: { key, result, error: null } }));
		} catch (e) {
			setTests((t) => ({ ...t, [key]: { key, result: null, error: e } }));
		}
	};

	const providers = data?.connections ?? [];
	const byProvider = new Map<string, typeof providers>();
	for (const c of providers) {
		const list = byProvider.get(c.providerId) ?? [];
		list.push(c);
		byProvider.set(c.providerId, list);
	}

	return (
		<div>
			<h2 class="set-title">Proxy</h2>
			<ErrorNote error={error} />
			{notice !== null && <div class="muted py-6">{notice}</div>}

			<h2>Global proxy</h2>
			<div class="row w-640">
				<input
					class="grow mono-inline"
					placeholder="http://host:port or http://user:pass@host:port"
					value={globalUrl}
					onInput={(e) => setGlobalUrl((e.target as HTMLInputElement).value)}
				/>
				<button class="primary" onClick={saveGlobal}>
					Save
				</button>
				{data?.global?.hasCredentials && <span class="badge">credentials saved</span>}
			</div>
			<div class="muted fs-12 pt-4">
				Leave empty and save to clear. Credentials typed inline are stored sealed and never shown again.
			</div>

			<h2>Connection overrides</h2>
			{providers.length === 0 ? (
				<div class="empty">No connections configured.</div>
			) : (
				[...byProvider.entries()].map(([pid, conns]) => (
					<div key={pid} class="mb-20">
						<div class="row py-6">
							<span class="mono-inline strong">{pid}</span>
							<span class="muted fs-12">
								apply to all:
							</span>
							<input
								class="mono-inline iw-220"
								placeholder="inherit | direct | http://…"
								value={bulkDrafts[pid] ?? ""}
								onInput={(e) =>
									setBulkDrafts((d) => ({
										...d,
										[pid]: (e.target as HTMLInputElement).value,
									}))
								}
							/>
							<button onClick={() => applyBulk(pid)}>Apply</button>
						</div>
						<table class="tbl">
							<thead>
								<tr>
									<th>Connection</th>
									<th>Proxy</th>
									<th />
								</tr>
							</thead>
							<tbody>
								{conns.map((c) => {
									const key = `${c.providerId}/${c.connectionId}`;
									const t = tests[key];
									return (
										<FragmentRow
											key={key}
											c={c}
											draft={connDrafts[key] ?? c.proxy}
											onDraft={(v) =>
												setConnDrafts((d) => ({ ...d, [key]: v }))
											}
											onSave={() => setConn(c.providerId, c.connectionId, connDrafts[key] ?? c.proxy)}
											onTest={() => runTest(c.providerId, c.connectionId)}
											test={t}
										/>
									);
								})}
							</tbody>
						</table>
					</div>
				))
			)}
		</div>
	);
}

function FragmentRow(props: {
	c: ProxyConnection;
	draft: string;
	onDraft: (v: string) => void;
	onSave: () => void;
	onTest: () => void;
	test: TestState | undefined;
}) {
	const { c, test } = props;
	return (
		<Fragment>
			<tr>
				<td data-label="Connection" class="mono-inline">
					{c.providerId}@{c.connectionId}
					<span class="muted"> {c.label}</span>
					{c.hasCredentials && <span class="badge"> credentials</span>}
				</td>
				<td data-label="Proxy">
					<input
						class="mono-inline iw-full"
						value={props.draft}
						placeholder="inherit"
						onInput={(e) => props.onDraft((e.target as HTMLInputElement).value)}
					/>
				</td>
				<td data-label="" class="num">
					<button onClick={props.onSave}>Set</button>{" "}
					<button onClick={props.onTest}>Test</button>
				</td>
			</tr>
			{test !== undefined && (test.result !== null || test.error !== null) && (
				<tr>
					<td colSpan={3} class="b-b">
						{test.error !== null ? (
							<ErrorNote error={test.error} />
						) : test.result !== null ? (
							<div class="mono-inline fs-12 py-4">
								route: {test.result.route} —{" "}
								{test.result.ok
									? `ok (${test.result.status ?? "?"})`
									: `failed${test.result.status !== null ? ` (${test.result.status})` : ""}${test.result.error !== null ? `: ${test.result.error}` : ""}`}
							</div>
						) : null}
					</td>
				</tr>
			)}
		</Fragment>
	);
}
