import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { get, patch, post } from "../api/http.ts";
import { Button, Skeleton, toast } from "../components.tsx";
import { Banner, Group, Row } from "./settings-rows.tsx";

const ENDPOINT = "/api/egress";

type NetworkView = {
	subscriptionHost: string | null;
	secondarySubscriptionHost: string | null;
	filter: string;
	excludeFilter: string;
	nvidia: boolean;
	state: { status: "off"; reason: string } | { status: "starting" | "running" } | { status: "failed"; error: string };
	current: string | null;
	nodes: { name: string; type: string; alive: boolean; delayMs: number | null }[];
	updatedAt: string | null;
	statusError: string | null;
};
type NetworkDraft = Partial<Pick<NetworkView, "filter" | "excludeFilter" | "nvidia"> & { subscriptionUrl: string | null; secondarySubscriptionUrl: string | null }>;

export function NetworkGroup(): JSX.Element {
	const [view, setView] = useState<NetworkView | null>(null);
	const [draft, setDraft] = useState<NetworkDraft>({});
	const [busy, setBusy] = useState<"save" | "test" | null>(null);
	const [loadError, setLoadError] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);

	useEffect(() => {
		if (busy !== null) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const refresh = async () => {
			try {
				const next = await get<NetworkView>(ENDPOINT, controller.signal);
				if (!controller.signal.aborted) {
					setView(next);
					setLoadError(false);
				}
			} catch {
				if (!controller.signal.aborted) setLoadError(true);
			} finally {
				if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 3_000);
			}
		};
		void refresh();
		return () => { controller.abort(); clearTimeout(timer); };
	}, [busy]);

	const submit = async (action: "save" | "test") => {
		setBusy(action);
		setActionError(null);
		try {
			const next = action === "save" ? await patch<NetworkView>(ENDPOINT, draft) : await post<NetworkView>(`${ENDPOINT}/test`);
			setView(next);
			setLoadError(false);
			if (action === "save") {
				setDraft({});
				toast("Network settings saved");
			} else if (next.statusError !== null) {
				setActionError(next.statusError);
			} else {
				toast(next.current === null ? "Node test finished: no healthy node" : "Node test finished");
			}
		} catch (error) {
			setActionError(error instanceof Error ? error.message : "Couldn't update Network.");
		} finally {
			setBusy(null);
		}
	};

	if (view === null) return <Group title="Network">{loadError ? <Banner message="Couldn't load Network settings. Retrying…" /> : <Row label="Loading network settings"><Skeleton width="100px" height={22} /></Row>}</Group>;
	const selected = view.nodes.find((node) => node.name === view.current);
	const state = view.state;
	const status = state.status === "off" ? `Off: ${state.reason}` : state.status === "failed" ? `Failed: ${state.error}`
		: state.status === "starting" ? "Starting mihomo…" : selected === undefined ? "Running, no healthy node" : `Running · ${selected.name} · ${selected.delayMs} ms`;
	const pending = Object.keys(draft).length !== 0;
	const clearing = draft.subscriptionUrl === null;
	const secondaryClearing = draft.secondarySubscriptionUrl === null;
	const retryCleanup = view.subscriptionHost === null && state.status === "failed";
	const retrySecondaryCleanup = view.secondarySubscriptionHost === null && state.status === "failed";
	return (
		<Group title="Network" foot="Subscription nodes can be assigned to any provider in Providers. NVIDIA can also be toggled here.">
			{loadError && <Banner message="Couldn't refresh node status. Retrying…" />}
			{actionError !== null && <Banner message={actionError} />}
			<form onSubmit={(event) => { event.preventDefault(); if (pending && busy === null) void submit("save"); }} autoComplete="off">
				<Row label="Clash subscription" htmlFor="network-subscription" help={clearing ? "This subscription will be removed on save." : view.subscriptionHost ?? "Use a trusted HTTPS subscription. Its URL is never shown after saving."}>
					<input class="input network-input" id="network-subscription" type="password" inputMode="url" autoComplete="new-password" spellcheck={false}
						aria-describedby="network-subscription-help" placeholder={view.subscriptionHost === null ? "https://…" : "Paste a new URL to replace"}
						value={draft.subscriptionUrl ?? ""} disabled={busy !== null} onInput={(event) => {
							const value = event.currentTarget.value.trim();
							setDraft(({ subscriptionUrl: _, ...rest }) => value === "" ? rest : { ...rest, subscriptionUrl: value });
						}} />
					{(view.subscriptionHost !== null || retryCleanup) && <Button size="sm" disabled={clearing || busy !== null} onClick={() => setDraft((previous) => ({ ...previous, subscriptionUrl: null }))}>{retryCleanup ? "Retry cleanup" : "Clear"}</Button>}
				</Row>
				<Row label="Second Clash subscription" htmlFor="network-secondary-subscription" help={secondaryClearing ? "This subscription will be removed on save." : view.secondarySubscriptionHost ?? "Use a trusted HTTPS subscription. Its URL is never shown after saving."}>
					<input class="input network-input" id="network-secondary-subscription" type="password" inputMode="url" autoComplete="new-password" spellcheck={false}
						aria-describedby="network-secondary-subscription-help" placeholder={view.secondarySubscriptionHost === null ? "https://…" : "Paste a new URL to replace"}
						value={draft.secondarySubscriptionUrl ?? ""} disabled={busy !== null} onInput={(event) => {
							const value = event.currentTarget.value.trim();
							setDraft(({ secondarySubscriptionUrl: _, ...rest }) => value === "" ? rest : { ...rest, secondarySubscriptionUrl: value });
						}} />
					{(view.secondarySubscriptionHost !== null || retrySecondaryCleanup) && <Button size="sm" disabled={secondaryClearing || busy !== null} onClick={() => setDraft((previous) => ({ ...previous, secondarySubscriptionUrl: null }))}>{retrySecondaryCleanup ? "Retry cleanup" : "Clear"}</Button>}
				</Row>
				<Row label="Include filter" htmlFor="network-include" help="Match node names with a regular expression. Leave blank to include all names.">
					<input class="input network-input" id="network-include" aria-describedby="network-include-help" spellcheck={false} maxLength={512} value={draft.filter ?? view.filter} disabled={busy !== null} onInput={(event) => {
						const value = event.currentTarget.value;
						setDraft(({ filter: _, ...rest }) => value === view.filter ? rest : { ...rest, filter: value });
					}} />
				</Row>
				<Row label="Exclude filter" htmlFor="network-exclude" help="Skip matching node names. Plain-HTTP nodes are always excluded.">
					<input class="input network-input" id="network-exclude" aria-describedby="network-exclude-help" spellcheck={false} maxLength={512} value={draft.excludeFilter ?? view.excludeFilter} disabled={busy !== null} onInput={(event) => {
						const value = event.currentTarget.value;
						setDraft(({ excludeFilter: _, ...rest }) => value === view.excludeFilter ? rest : { ...rest, excludeFilter: value });
					}} />
				</Row>
				<Row label="Route NVIDIA through nodes" htmlFor="network-nvidia" help="When enabled, NVIDIA never falls back to a direct connection.">
					<input id="network-nvidia" type="checkbox" role="switch" aria-describedby="network-nvidia-help" checked={draft.nvidia ?? view.nvidia} disabled={busy !== null} onChange={(event) => {
						const value = event.currentTarget.checked;
						setDraft(({ nvidia: _, ...rest }) => value === view.nvidia ? rest : { ...rest, nvidia: value });
					}} />
				</Row>
				<Row label={pending ? "Unsaved network changes" : "Network settings"}>
					{pending && <Button size="sm" disabled={busy !== null} onClick={() => { setDraft({}); setActionError(null); }}>Revert</Button>}
					<Button variant="primary" size="sm" type="submit" disabled={!pending || busy !== null}>{busy === "save" ? "Saving…" : "Save network"}</Button>
				</Row>
			</form>
			<Row label="Proxy engine" help={view.statusError ?? "Live node selection and probe status."}>
				<span class="srow-value network-status" aria-live="polite">{status}</span>
				<Button size="sm" disabled={state.status !== "running" || busy !== null} onClick={() => void submit("test")}>{busy === "test" ? "Testing…" : "Test nodes"}</Button>
			</Row>
			{view.nodes.length > 0 && (
				<details class="network-nodes">
					<summary>{view.nodes.length} subscription {view.nodes.length === 1 ? "node" : "nodes"}</summary>
					<ul>{view.nodes.map((node, i) => <li key={`${node.name}:${i}`}><span>{node.name}{node.name === view.current ? " (selected)" : ""}</span><span>{!node.alive ? "Unavailable" : node.delayMs === null ? "Not tested" : `${node.delayMs} ms`}</span></li>)}</ul>
				</details>
			)}
		</Group>
	);
}
