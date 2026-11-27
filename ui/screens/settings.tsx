import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getSettings, patchSettings } from "../api/settings.ts";
import { getProviders } from "../api/providers.ts";
import type { ProviderView } from "../api/types.ts";
import { Btn, Card, CardHeader, Empty, Icon } from "../components.tsx";
import { isRecord } from "../api/http.ts";

type Kind = "number" | "select" | "text" | "bool" | "json";

type Spec = {
	key: string;
	label: string;
	desc: string;
	kind: Kind;
	options?: readonly string[];
	validate?: (value: unknown) => string | null;
};

// Client-side mirrors of the ranges enforced by src/http/api-settings.ts.
const intIn = (min: number, max: number) => (v: unknown) =>
	typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
		? null
		: `must be an integer between ${min} and ${max}`;

const KNOWN: Spec[] = [
	{
		key: "routing.sessionTtlMs",
		label: "Session TTL",
		desc: "How long a client session stays bound to one account, in milliseconds.",
		kind: "number",
		validate: intIn(1_000, 86_400_000),
	},
	{
		key: "routing.rebindOn",
		label: "Rebind on",
		desc: "When a session may move to a different account.",
		kind: "select",
		options: ["any", "quota", "never"],
		validate: (v) => (typeof v === "string" && ["any", "quota", "never"].includes(v) ? null : "must be any, quota or never"),
	},
	{
		key: "routing.firstByteTimeoutMs",
		label: "First-byte timeout",
		desc: "How long a request waits for the first upstream byte before failing over, in milliseconds.",
		kind: "number",
		validate: intIn(1_000, 600_000),
	},
	{
		key: "logs.retentionDays",
		label: "Log retention (days)",
		desc: "Completed calls older than this are pruned.",
		kind: "number",
		validate: intIn(1, 3_650),
	},
	{
		key: "logs.retentionBytes",
		label: "Log retention (bytes)",
		desc: "Total call-log storage cap; oldest rows prune first.",
		kind: "number",
		validate: intIn(0, 1_099_511_627_776),
	},
	{
		key: "logs.retentionFailedDays",
		label: "Failed log retention (days)",
		desc: "Failed and cancelled calls are kept longer for debugging.",
		kind: "number",
		validate: intIn(1, 3_650),
	},
];

const STRATEGY_OPTIONS = ["round-robin", "fill-first", "soonest-reset"] as const;

function inferKind(value: unknown): Kind {
	if (typeof value === "number") return "number";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "string") return "text";
	return "json";
}

function parseInput(spec: Spec, raw: string): { value?: unknown; error?: string } {
	switch (spec.kind) {
		case "number": {
			const n = Number(raw);
			if (raw.trim() === "" || !Number.isFinite(n)) return { error: "must be a number" };
			return { value: n };
		}
		case "bool":
			return { value: raw === "true" };
		case "json": {
			try {
				return { value: JSON.parse(raw) };
			} catch {
				return { error: "must be valid JSON" };
			}
		}
		default:
			return { value: raw };
	}
}

function toRaw(value: unknown, kind: Kind): string {
	if (kind === "json") return JSON.stringify(value, null, 2);
	if (value === null || value === undefined) return "";
	return String(value);
}

function SettingRow(props: { spec: Spec; value: unknown; onSave: (key: string, value: unknown) => Promise<string | null> }): JSX.Element {
	const { spec } = props;
	const [raw, setRaw] = useState(() => toRaw(props.value, spec.kind));
	const [dirty, setDirty] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);

	useEffect(() => {
		if (!dirty) setRaw(toRaw(props.value, spec.kind));
	}, [props.value, spec.kind, dirty]);

	const parsed = useMemo(() => parseInput(spec, raw), [spec, raw]);
	const clientError =
		parsed.error ??
		(parsed.value !== undefined && spec.validate !== undefined ? spec.validate(parsed.value) : null);

	const save = async () => {
		if (clientError !== null || parsed.value === undefined) { setError(clientError); return; }
		setSaving(true);
		setError(null);
		const err = await props.onSave(spec.key, parsed.value);
		setSaving(false);
		if (err !== null) {
			setError(err);
		} else {
			setDirty(false);
			setSaved(true);
			setTimeout(() => setSaved(false), 1400);
		}
	};

	const control =
		spec.kind === "select" ? (
			<select
				class="select"
				value={raw}
				onChange={(e) => { setRaw((e.target as HTMLSelectElement).value); setDirty(true); }}
			>
				{(spec.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
			</select>
		) : spec.kind === "bool" ? (
			<select
				class="select"
				value={raw === "" ? "false" : raw}
				onChange={(e) => { setRaw((e.target as HTMLSelectElement).value); setDirty(true); }}
			>
				<option value="true">true</option>
				<option value="false">false</option>
			</select>
		) : spec.kind === "json" ? (
			<textarea
				class="input mono"
				rows={3}
				value={raw}
				onInput={(e) => { setRaw((e.target as HTMLTextAreaElement).value); setDirty(true); }}
			/>
		) : (
			<input
				class="input"
				type={spec.kind === "number" ? "number" : "text"}
				value={raw}
				onInput={(e) => { setRaw((e.target as HTMLInputElement).value); setDirty(true); }}
				onKeyDown={(e) => { if (e.key === "Enter") void save(); }}
			/>
		);

	return (
		<div class="setting-row">
			<div>
				<div class="setting-key">{spec.key}</div>
				<div class="setting-desc">{spec.label} — {spec.desc}</div>
			</div>
			<div class="setting-control">
				{control}
				{error !== null ? (
					<span class="field-error">{error}</span>
				) : dirty && clientError !== null ? (
					<span class="field-error">{clientError}</span>
				) : null}
			</div>
			<Btn size="sm" variant={dirty ? "primary" : "ghost"} disabled={!dirty || saving || clientError !== null} onClick={() => void save()}>
				{saving ? "…" : saved ? "Saved" : "Save"}
			</Btn>
		</div>
	);
}

export function SettingsScreen(): JSX.Element {
	const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
	const [providers, setProviders] = useState<ProviderView[]>([]);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		getSettings()
			.then(setSettings)
			.catch((e) => setError(e instanceof Error ? e.message : "failed to load settings"));
		getProviders()
			.then((r) => setProviders(r.providers))
			.catch(() => {});
	}, []);

	const save = async (key: string, value: unknown): Promise<string | null> => {
		try {
			const res = await patchSettings({ [key]: value });
			if (isRecord(res)) setSettings((prev) => ({ ...(prev ?? {}), ...res }));
			return null;
		} catch (e) {
			return e instanceof Error ? e.message : "save failed";
		}
	};

	const specs = useMemo(() => {
		const list = [...KNOWN];
		// Per-provider routing strategy rows.
		for (const p of providers) {
			const key = `routing.strategy.${p.id}`;
			if (!list.some((s) => s.key === key)) {
				list.push({
					key,
					label: `Strategy · ${p.label || p.id}`,
					desc: "Account selection strategy for this provider.",
					kind: "select",
					options: STRATEGY_OPTIONS,
					validate: (v) => (typeof v === "string" ? null : "must be a string"),
				});
			}
		}
		// Any remaining keys render generically.
		if (settings !== null) {
			for (const key of Object.keys(settings)) {
				if (!list.some((s) => s.key === key) && !key.startsWith("provider_config.") && !key.startsWith("provider_alias.")) {
					list.push({
						key,
						label: key,
						desc: "Custom setting.",
						kind: inferKind(settings[key]),
					});
				}
			}
		}
		return list;
	}, [providers, settings]);

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Settings</h1>
					<p class="page-sub">Router behaviour, stored in the local database</p>
				</div>
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{settings === null && error === null && <Empty title="Loading…" />}

			{settings !== null && (
				<>
					<Card>
						<CardHeader title="Routing & logs" />
						<div class="settings-list">
							{specs.map((spec) => (
								<SettingRow key={spec.key} spec={spec} value={settings[spec.key]} onSave={save} />
							))}
							<div class="setting-row">
								<div>
									<div class="setting-key">SWITCHYARD_UPSTREAM_PROXY</div>
									<div class="setting-desc">Upstream proxy — environment variable, not a stored setting. Restart to change.</div>
								</div>
								<div class="setting-control"><span class="dim" style={{ fontSize: "12.5px" }}>Set in the process environment</span></div>
								<span />
							</div>
						</div>
					</Card>
					<p class="dim" style={{ fontSize: "12px", margin: 0 }}>
						Provider endpoints and aliases are managed per provider on the Providers screen.
					</p>
				</>
			)}
		</div>
	);
}
