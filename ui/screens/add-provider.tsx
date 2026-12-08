import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getCatalog } from "../api/providers.ts";
import type { CatalogEntry } from "../api/types.ts";
import { Button, EmptyState, Icon, IconButton, ProviderLogo, SearchField, Sheet, Skeleton, toast } from "../components.tsx";
import { OAuthBox } from "./oauth-box.tsx";
import { AccountKeyForm, CustomForm, ImportForm, KeysForm } from "./providers-forms.tsx";
import {
	canGoBack,
	filterCatalog,
	flowAgain,
	flowBack,
	flowChoose,
	flowDone,
	flowPick,
	flowStart,
	flowSteps,
	METHOD_INFO,
	STEP_LABEL,
	targetFromCatalog,
} from "./providers-model.ts";
import type { AuthMethod, ConnectTarget, FlowState } from "./providers-model.ts";

// Add provider (or add an account to a connected one) as a step flow in the
// kit Sheet: pick provider → auth method → connect → done. Steps slide
// forward and back along one axis; Back walks the same path in reverse.

const GROUPS: readonly { key: CatalogEntry["group"]; title: string }[] = [
	{ key: "subscription", title: "Subscriptions" },
	{ key: "api-key", title: "API key" },
	{ key: "custom", title: "Custom" },
];

const METHOD_SHORT: Readonly<Record<AuthMethod, string>> = {
	browser: "Sign in",
	device: "Device code",
	"token-import": "Import",
	"api-keys": "API key",
	"account-key": "API key",
	custom: "Any endpoint",
};

function title(s: FlowState): string {
	if (s.step === "pick") return "Add provider";
	if (s.step === "done") return "All set";
	const name = s.target?.name ?? "";
	if (s.step === "method") return `Connect ${name}`;
	return s.method === null ? name : METHOD_INFO[s.method].title;
}

export function AddProviderSheet(props: {
	open: boolean;
	target: ConnectTarget | null; // a connected provider: skip the picker
	onClose: () => void;
	onAdded: () => void;
}): JSX.Element | null {
	const [flow, setFlow] = useState<FlowState>(() => flowStart(props.target));
	const open = useRef(props.open);
	open.current = props.open;
	useEffect(() => {
		if (props.open) setFlow(flowStart(props.target));
	}, [props.open, props.target]);

	const done = (result: string) => {
		if (!open.current) return;
		toast(result);
		props.onAdded();
		setFlow((s) => flowDone(s, result));
	};

	const steps = flowSteps(flow);
	const at = steps.indexOf(flow.step);
	const back = canGoBack(flow);

	return (
		<Sheet open={props.open} onClose={props.onClose} label={props.target === null ? "Add provider" : `Add account to ${props.target.name}`}>
			<header class="ap-head" data-sheet-drag>
				<span class="ap-head-side">
					{back && <IconButton icon="chevronLeft" title="Back" onClick={() => setFlow(flowBack)} />}
				</span>
				<div class="ap-head-mid">
					<h2 class="ap-title">{title(flow)}</h2>
					<ol class="ap-steps" aria-label={`Step ${at + 1} of ${steps.length}`}>
						{steps.map((s, i) => (
							<li key={s} class={i < at ? "past" : i === at ? "now" : ""} aria-current={i === at ? "step" : undefined}>
								<span class="ap-step-dot" aria-hidden="true" />
								<span class="ap-step-label">{STEP_LABEL[s]}</span>
							</li>
						))}
					</ol>
				</div>
				<span class="ap-head-side end">
					<IconButton icon="x" title="Close" onClick={props.onClose} />
				</span>
			</header>
			<div class="ap-body">
				<div key={`${flow.step}:${flow.target?.id ?? ""}:${flow.method ?? ""}`} class={flow.dir > 0 ? "ap-pane fwd" : "ap-pane back"}>
					{flow.step === "pick" && <PickStep open={props.open} onPick={(t) => setFlow((s) => flowPick(s, t))} />}
					{flow.step === "method" && flow.target !== null && <MethodStep target={flow.target} onChoose={(m) => setFlow((s) => flowChoose(s, m))} />}
					{flow.step === "connect" && flow.target !== null && flow.method !== null && (
						<ConnectStep target={flow.target} method={flow.method} onDone={done} />
					)}
					{flow.step === "done" && (
						<DoneStep
							result={flow.result ?? ""}
							again={flow.fixed ? `Add another ${flow.target?.name ?? ""} account` : "Add another provider"}
							onAgain={() => setFlow(flowAgain)}
							onClose={props.onClose}
						/>
					)}
				</div>
			</div>
		</Sheet>
	);
}

function PickStep(props: { open: boolean; onPick: (t: ConnectTarget) => void }): JSX.Element {
	const [entries, setEntries] = useState<CatalogEntry[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [attempt, setAttempt] = useState(0);
	const root = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!props.open) return;
		const ctrl = new AbortController();
		setError(null);
		getCatalog(ctrl.signal)
			.then((res) => setEntries(res.entries))
			.catch((e) => {
				if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : "Couldn't load providers");
			});
		return () => ctrl.abort();
	}, [props.open, attempt]);

	// After the sheet's focus trap has placed focus on open.
	useEffect(() => {
		const t = setTimeout(() => root.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true }), 0);
		return () => clearTimeout(t);
	}, []);

	const filtered = useMemo(() => filterCatalog(entries ?? [], query), [entries, query]);

	return (
		<div class="ap-pick" ref={root}>
			<SearchField value={query} onInput={setQuery} placeholder="Search providers" label="Search providers" />
			{error !== null && (
				<div class="pv-banner" role="alert">
					<Icon name="alert" size={14} />
					<span>{error}</span>
					<span class="spacer" />
					<Button size="sm" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
				</div>
			)}
			{entries === null && error === null && (
				<div class="ap-tiles">
					{Array.from({ length: 9 }, (_, i) => (
						<div key={i} class="ap-tile ap-tile-skel">
							<Skeleton height={32} width="32px" />
							<Skeleton rows={2} height={10} />
						</div>
					))}
				</div>
			)}
			{entries !== null && filtered.length === 0 && (
				<EmptyState
					icon="search"
					title={entries.length === 0 ? "Every provider is connected" : `Nothing matches “${query.trim()}”`}
					action={entries.length === 0 ? undefined : <Button size="sm" onClick={() => setQuery("")}>Clear search</Button>}
				/>
			)}
			{GROUPS.map((g) => {
				const items = filtered.filter((e) => e.group === g.key);
				if (items.length === 0) return null;
				return (
					<section key={g.key} class="ap-group" aria-label={g.title}>
						<h3 class="ap-group-title">{g.title}</h3>
						<div class="ap-tiles">
							{items.map((e) => {
								const t = targetFromCatalog(e);
								return (
									<button type="button" key={e.id} class="ap-tile" title={e.description} onClick={() => props.onPick(t)}>
										<ProviderLogo id={e.id} logo={e.logo} size={32} />
										<span class="ap-tile-text">
											<span class="ap-tile-name">{e.name}</span>
											<span class="ap-tile-sub">{t.methods.map((m) => METHOD_SHORT[m]).join(" · ")}</span>
										</span>
									</button>
								);
							})}
						</div>
					</section>
				);
			})}
		</div>
	);
}

function TargetHead(props: { target: ConnectTarget }): JSX.Element {
	return (
		<div class="ap-target">
			<ProviderLogo id={props.target.id} logo={props.target.logo || undefined} size={40} />
			<div>
				<div class="ap-target-name">{props.target.name}</div>
				{props.target.description !== "" && <p class="ap-target-sub">{props.target.description}</p>}
			</div>
		</div>
	);
}

function MethodStep(props: { target: ConnectTarget; onChoose: (m: AuthMethod) => void }): JSX.Element {
	const list = useRef<HTMLDivElement>(null);
	useEffect(() => {
		list.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
	}, []);
	return (
		<div class="ap-method">
			<TargetHead target={props.target} />
			<div class="ap-choices" role="list" ref={list}>
				{props.target.methods.map((m) => (
					<button type="button" role="listitem" key={m} class="ap-choice" onClick={() => props.onChoose(m)}>
						<span class="ap-choice-icon">
							<Icon name={METHOD_INFO[m].icon} size={16} />
						</span>
						<span class="ap-choice-text">
							<span class="ap-choice-title">{METHOD_INFO[m].title}</span>
							<span class="ap-choice-sub">{METHOD_INFO[m].sub}</span>
						</span>
						<Icon name="chevronRight" size={13} class="ap-choice-chev" />
					</button>
				))}
			</div>
		</div>
	);
}

function ConnectStep(props: { target: ConnectTarget; method: AuthMethod; onDone: (result: string) => void }): JSX.Element {
	const { target, method, onDone } = props;
	return (
		<div class="ap-connect">
			<TargetHead target={target} />
			{method === "browser" && <OAuthBox providerId={target.id} device={false} onDone={onDone} />}
			{method === "device" && <OAuthBox providerId={target.id} device onDone={onDone} />}
			{method === "token-import" && <ImportForm target={target} onDone={onDone} />}
			{method === "api-keys" && <KeysForm target={target} onDone={onDone} />}
			{method === "account-key" && <AccountKeyForm target={target} onDone={onDone} />}
			{method === "custom" && <CustomForm onDone={onDone} />}
		</div>
	);
}

function DoneStep(props: { result: string; again: string; onAgain: () => void; onClose: () => void }): JSX.Element {
	return (
		<div class="ap-done">
			<span class="ap-done-badge" aria-hidden="true">
				<Icon name="check" size={28} weight={2.4} />
			</span>
			<p class="ap-done-title">{props.result}</p>
			<p class="ap-done-sub">Its accounts show on the Providers screen.</p>
			<div class="ap-done-actions">
				<Button onClick={props.onAgain}>{props.again}</Button>
				<Button variant="primary" onClick={props.onClose}>Done</Button>
			</div>
		</div>
	);
}
