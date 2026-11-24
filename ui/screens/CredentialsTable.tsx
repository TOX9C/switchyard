import { useState } from "preact/hooks";
import { apiSend } from "../api.ts";
import { ErrorNote } from "../components.tsx";
import { formatTokens } from "../format.ts";
import type { CredentialView } from "../types.ts";

export type RunFn = (fn: () => Promise<unknown>) => Promise<void>;

function slugify(s: string): string {
	const base = s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return base === "" ? "key" : base;
}

export function CredentialsTable(props: {
	base: string;
	credentials: CredentialView[];
	statusText: (k: CredentialView) => string;
	run: RunFn;
}) {
	const { base, credentials, statusText, run } = props;
	const [newLabel, setNewLabel] = useState("");
	const [newSecret, setNewSecret] = useState("");
	const [addError, setAddError] = useState<unknown>(null);

	const addKey = async () => {
		setAddError(null);
		try {
			await apiSend("POST", `${base}/credentials`, {
				id: slugify(newLabel),
				label: newLabel,
				secret: newSecret,
			});
			setNewLabel("");
			setNewSecret("");
			await run(async () => {});
		} catch (e) {
			setAddError(e);
		}
	};

	return (
		<div>
			<h2>Credentials</h2>
			{credentials.length === 0 ? (
				<div class="empty">No keys. Add one below.</div>
			) : (
				<table class="tbl">
					<thead>
						<tr>
							<th>Label</th>
							<th class="num">Priority</th>
							<th>Enabled</th>
							<th>Status</th>
							<th class="num">Requests</th>
							<th class="num">Tokens</th>
							<th />
						</tr>
					</thead>
					<tbody>
						{credentials.map((k) => {
							const st = statusText(k);
							return (
								<tr key={k.id}>
									<td data-label="Label">{k.label}</td>
									<td data-label="Priority" class="num">
										<input
											class="num-input iw-64"
											type="number"
											min={0}
											value={k.priority}
											onChange={(e) => {
												const v = (e.target as HTMLInputElement).value;
												const n = Number(v);
												if (v === "" || !Number.isInteger(n) || n < 0) return;
												run(() =>
													apiSend("PUT", `${base}/credentials/${k.id}`, {
														priority: n,
													}),
												);
											}}
										/>
									</td>
									<td data-label="Enabled">
										<input
											type="checkbox"
											checked={k.enabled}
											onChange={(e) =>
												run(() =>
													apiSend("PUT", `${base}/credentials/${k.id}`, {
														enabled: (e.target as HTMLInputElement).checked,
													}),
												)
											}
										/>
									</td>
									<td data-label="Status">
										{k.state.status === "invalid" || st.startsWith("cooling") ? (
											<span class="status-err">{st}</span>
										) : (
											st
										)}
									</td>
									<td data-label="Requests" class="num">
										{k.state.requests}
									</td>
									<td data-label="Tokens" class="num">
										{formatTokens(k.state.inputTokens + k.state.outputTokens)}
									</td>
									<td data-label="">
										<button
											onClick={() =>
												run(() =>
													apiSend(
														"POST",
														`${base}/credentials/${k.id}/reset`,
													),
												)
											}
										>
											Reset key
										</button>
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
			<div class="row mt-12 w-560">
				<input
					placeholder="Key label"
					value={newLabel}
					onInput={(e) => setNewLabel((e.target as HTMLInputElement).value)}
				/>
				<input
					type="password"
					class="grow mono-inline"
					placeholder="Secret (never shown again)"
					value={newSecret}
					onInput={(e) => setNewSecret((e.target as HTMLInputElement).value)}
				/>
				<button
					class="primary"
					disabled={newLabel === "" || newSecret === ""}
					onClick={addKey}
				>
					Add key
				</button>
			</div>
			<ErrorNote error={addError} />
		</div>
	);
}
