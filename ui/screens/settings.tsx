import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import pkg from "../../package.json" with { type: "json" };
import { getProviders } from "../api/providers.ts";
import { getSettings, patchSettings } from "../api/settings.ts";
import type { ProviderView } from "../api/types.ts";
import { Page, PopUpButton, ProviderLogo, SegmentedControl, Skeleton, toast } from "../components.tsx";
import { onThemePref, readThemePref, setThemePref, type ThemePref } from "../theme.ts";
import {
	editDraft,
	pendingChanges,
	rawOf,
	RETENTION_FIELDS,
	ROUTING_FIELDS,
	strategyField,
	type Draft,
	type FieldSpec,
} from "./settings-model.ts";
import { PricingGroup } from "./settings-pricing.tsx";
import { Banner, Group, IntField, Row, SaveBar } from "./settings-rows.tsx";

// Server settings save together from one Save bar: a timeout or retention
// change takes effect on live traffic, so edits stay a reviewable draft
// until saved, and several of them go in one PATCH. Appearance is local to
// this browser and applies at once.

type Settings = Readonly<Record<string, unknown>>;

const THEME_OPTIONS = [
	{ value: "system", label: "System" },
	{ value: "light", label: "Light" },
	{ value: "dark", label: "Dark" },
] as const;

function errorText(e: unknown, fallback: string): string {
	return e instanceof Error && e.message !== "" ? e.message : fallback;
}

function AppearanceGroup(): JSX.Element {
	const [pref, setPref] = useState<ThemePref>(readThemePref);
	useEffect(() => onThemePref(setPref), []);
	return (
		<Group title="Appearance">
			<Row label="Theme" help="System follows your device's light or dark setting.">
				<SegmentedControl label="Theme" options={THEME_OPTIONS} value={pref} onChange={setThemePref} />
			</Row>
		</Group>
	);
}

function FieldRow(props: {
	spec: FieldSpec;
	label?: ComponentChildren;
	settings: Settings;
	draft: Draft;
	error?: string;
	onEdit: (key: string, raw: string) => void;
}): JSX.Element {
	const { spec } = props;
	const id = `set-${spec.key.replace(/\W+/g, "-")}`;
	const raw = props.draft[spec.key] ?? rawOf(props.settings[spec.key]);
	const changed = props.draft[spec.key] !== undefined;
	return (
		<Row label={props.label ?? spec.label} help={spec.help} error={props.error} htmlFor={id} changed={changed}>
			{spec.kind === "int" ? (
				<IntField id={id} spec={spec} raw={raw} invalid={props.error !== undefined} onInput={(v) => props.onEdit(spec.key, v)} />
			) : (
				<PopUpButton label={spec.label} value={raw} onChange={(v) => props.onEdit(spec.key, v)}>
					{spec.options.map((o) => (
						<option key={o.value} value={o.value}>
							{o.label}
						</option>
					))}
				</PopUpButton>
			)}
		</Row>
	);
}

function LoadingGroups(): JSX.Element {
	return (
		<>
			{["Routing", "Retention"].map((title) => (
				<Group key={title} title={title}>
					{Array.from({ length: 3 }, (_, r) => (
						<div class="srow" key={r}>
							<Skeleton width="40%" />
							<Skeleton width="120px" height={22} />
						</div>
					))}
				</Group>
			))}
		</>
	);
}

export function SettingsScreen(): JSX.Element {
	const [settings, setSettings] = useState<Settings | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [providers, setProviders] = useState<readonly ProviderView[]>([]);
	const [draft, setDraft] = useState<Draft>({});
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);

	const load = useCallback(() => {
		setLoadError(null);
		getSettings()
			.then(setSettings)
			.catch((e: unknown) => setLoadError(errorText(e, "Couldn't load settings.")));
		getProviders()
			.then((r) => setProviders(r.providers))
			.catch(() => setProviders([]));
	}, []);
	useEffect(load, [load]);

	const strategies = useMemo(() => providers.map((p) => ({ provider: p, spec: strategyField(p.id, p.label || p.id) })), [providers]);
	const fields = useMemo(() => [...ROUTING_FIELDS, ...strategies.map((s) => s.spec), ...RETENTION_FIELDS], [strategies]);
	// Provider defaults fill any strategy key the server did not return.
	const values = useMemo<Settings>(
		() => ({ ...Object.fromEntries(providers.map((p) => [`routing.strategy.${p.id}`, p.strategy])), ...settings }),
		[providers, settings],
	);
	const pending = useMemo(() => pendingChanges(fields, values, draft), [fields, values, draft]);

	const edit = (key: string, raw: string) => {
		setSaveError(null);
		setDraft((d) => editDraft(d, key, raw, values[key]));
	};

	const save = async () => {
		setSaving(true);
		setSaveError(null);
		try {
			setSettings(await patchSettings(pending.patch));
			setDraft({});
			toast(pending.count === 1 ? "Setting saved" : "Settings saved");
		} catch (e) {
			setSaveError(errorText(e, "the server refused the change"));
			// A rejected PATCH may have written the keys before the bad one.
			getSettings()
				.then(setSettings)
				.catch(() => {});
		} finally {
			setSaving(false);
		}
	};

	const row = (spec: FieldSpec) => (
		<FieldRow key={spec.key} spec={spec} settings={values} draft={draft} error={pending.errors[spec.key]} onEdit={edit} />
	);

	return (
		<Page title="Settings">
			<div class="settings">
				{loadError !== null && <Banner message={`Couldn't load settings: ${loadError}`} onRetry={load} />}
				<AppearanceGroup />
				{settings === null && loadError === null && <LoadingGroups />}

				{settings !== null && (
					<>
						<Group title="Routing">{ROUTING_FIELDS.map(row)}</Group>
						{strategies.length > 0 && (
							<Group title="Account strategy" foot="How each provider picks among its own accounts.">
								{strategies.map(({ provider, spec }) => (
									<FieldRow
										key={provider.id}
										spec={spec}
										label={
											<span class="srow-provider">
												<ProviderLogo id={provider.id} size={20} />
												{spec.label}
											</span>
										}
										settings={values}
										draft={draft}
										error={pending.errors[spec.key]}
										onEdit={edit}
									/>
								))}
							</Group>
						)}
						<Group title="Retention">
							{RETENTION_FIELDS.map(row)}
							<Row label="Upstream proxy" help="Set with SWITCHYARD_UPSTREAM_PROXY in the environment; restart to change.">
								<span class="srow-value">Environment</span>
							</Row>
						</Group>
					</>
				)}

				<PricingGroup />

				<Group title="About">
					<Row label="Version">
						<span class="srow-value mono">{pkg.version}</span>
					</Row>
					<Row label="Data directory" help="Where the database and call artifacts live.">
						<span class="srow-value">Not exposed by the API</span>
					</Row>
				</Group>

				<SaveBar
					count={pending.count}
					invalid={Object.keys(pending.errors).length}
					saving={saving}
					error={saveError}
					onSave={() => void save()}
					onRevert={() => {
						setDraft({});
						setSaveError(null);
					}}
				/>
			</div>
		</Page>
	);
}
