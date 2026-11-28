import type { JSX } from "preact";
import { logoSvg } from "../logos/index.ts";

const PROVIDER_COLORS: Record<string, string> = {
	antigravity: "#5b9cff",
	"claude-code": "#e07b53",
	nvidia: "#76b900",
	opencode: "#d4d4d8",
	"opencode-go": "#d4d4d8",
	"opencode-zen": "#d4d4d8",
};

export function providerColor(id: string): string {
	return PROVIDER_COLORS[id] ?? "#8a8a85";
}

// The Switchyard mark: a blue app-icon tile with the switch-track glyph.
export function Brand(props: { size?: number }): JSX.Element {
	const s = props.size ?? 26;
	return (
		<span class="brand-mark" style={{ width: s, height: s }} aria-hidden="true">
			<svg width={Math.round(s * 0.6)} height={Math.round(s * 0.6)} viewBox="0 0 24 24">
				<path d="M5 7h8l5 5-5 5H5" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
			</svg>
		</span>
	);
}

// Provider logo on a dark rounded tile; falls back to a monogram tile for
// unknown ids. `logo` accepts a catalog logo slug; otherwise `id` is tried.
// At size <= 14 the tile is dropped and the bare glyph is drawn instead.
export function ProviderLogo(props: { id: string; logo?: string; size?: number; class?: string }): JSX.Element {
	const size = props.size ?? 26;
	const svg = logoSvg(props.logo) ?? logoSvg(props.id);
	const cls = `plogo${props.class ? ` ${props.class}` : ""}`;
	if (size <= 14) {
		if (svg !== null) {
			return (
				<span
					class={`${cls} bare`}
					style={{ width: size, height: size }}
					aria-hidden="true"
					dangerouslySetInnerHTML={{ __html: svg }}
				/>
			);
		}
		return (
			<span class={`${cls} bare monogram`} style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.55)) }}>
				{props.id.charAt(0).toUpperCase()}
			</span>
		);
	}
	const inner = Math.round(size * 0.56);
	return (
		<span class={cls} style={{ width: size, height: size }} title={props.id}>
			<span class="plogo-in" style={{ width: inner, height: inner }}>
				{svg !== null ? (
					<span class="plogo-svg" dangerouslySetInnerHTML={{ __html: svg }} />
				) : (
					<span class="plogo-mono" style={{ fontSize: Math.round(inner * 0.52) }}>{props.id.charAt(0).toUpperCase()}</span>
				)}
			</span>
		</span>
	);
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
	antigravity: "Antigravity",
	"claude-code": "Claude Code",
	codex: "Codex",
	copilot: "GitHub Copilot",
	devin: "Devin",
	kimi: "Kimi",
	nvidia: "NVIDIA",
	"opencode-go": "OpenCode Go",
	"opencode-zen": "OpenCode Zen",
	xai: "xAI",
};

// Display name for a provider id; unknown ids show as-is.
export function providerLabel(id: string): string {
	return PROVIDER_LABELS[id] ?? id;
}
