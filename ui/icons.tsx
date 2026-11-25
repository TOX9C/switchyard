import type { ComponentChildren } from "preact";

// One stroke icon set (24 grid, 1.75 stroke, round caps), drawn after the
// Lucide shapes (ISC licence).
function Svg(props: { size?: number; children: ComponentChildren; class?: string }) {
	const s = props.size ?? 16;
	return (
		<svg
			class={props.class ?? "icon"}
			width={s}
			height={s}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="1.75"
			stroke-linecap="round"
			stroke-linejoin="round"
			aria-hidden="true"
		>
			{props.children}
		</svg>
	);
}

type P = { size?: number };

export const IconDashboard = (p: P) => (
	<Svg size={p.size}>
		<rect x="3" y="3" width="7" height="9" rx="1.5" />
		<rect x="14" y="3" width="7" height="5" rx="1.5" />
		<rect x="14" y="12" width="7" height="9" rx="1.5" />
		<rect x="3" y="16" width="7" height="5" rx="1.5" />
	</Svg>
);

export const IconProviders = (p: P) => (
	<Svg size={p.size}>
		<rect x="16" y="16" width="6" height="6" rx="1.5" />
		<rect x="2" y="16" width="6" height="6" rx="1.5" />
		<rect x="9" y="2" width="6" height="6" rx="1.5" />
		<path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3" />
		<path d="M12 12V8" />
	</Svg>
);

export const IconGauge = (p: P) => (
	<Svg size={p.size}>
		<path d="m12 14 4-4" />
		<path d="M3.34 19a10 10 0 1 1 17.32 0" />
	</Svg>
);

export const IconChart = (p: P) => (
	<Svg size={p.size}>
		<path d="M3 3v16a2 2 0 0 0 2 2h16" />
		<path d="M18 17V9" />
		<path d="M13 17V5" />
		<path d="M8 17v-3" />
	</Svg>
);

export const IconLogs = (p: P) => (
	<Svg size={p.size}>
		<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
		<path d="M14 2v4a2 2 0 0 0 2 2h4" />
		<path d="M16 13H8" />
		<path d="M16 17H8" />
		<path d="M10 9H8" />
	</Svg>
);

export const IconSettings = (p: P) => (
	<Svg size={p.size}>
		<path d="M21 4h-7" />
		<path d="M10 4H3" />
		<path d="M21 12h-9" />
		<path d="M8 12H3" />
		<path d="M21 20h-5" />
		<path d="M12 20H3" />
		<path d="M14 2v4" />
		<path d="M8 10v4" />
		<path d="M16 18v4" />
	</Svg>
);

export const IconRefresh = (p: P) => (
	<Svg size={p.size}>
		<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
		<path d="M21 3v5h-5" />
		<path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
		<path d="M8 16H3v5" />
	</Svg>
);

export const IconEye = (p: P) => (
	<Svg size={p.size}>
		<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0" />
		<circle cx="12" cy="12" r="3" />
	</Svg>
);

export const IconEyeOff = (p: P) => (
	<Svg size={p.size}>
		<path d="M10.73 5.08a10.74 10.74 0 0 1 11.2 6.57 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-1.44 2.49" />
		<path d="M14.08 14.16a3 3 0 0 1-4.24-4.24" />
		<path d="M17.48 17.5a10.75 10.75 0 0 1-15.42-5.15 1 1 0 0 1 0-.7 10.75 10.75 0 0 1 4.45-5.14" />
		<path d="m2 2 20 20" />
	</Svg>
);

export const IconChevronLeft = (p: P) => (
	<Svg size={p.size}>
		<path d="m15 18-6-6 6-6" />
	</Svg>
);

export const IconChevronRight = (p: P) => (
	<Svg size={p.size}>
		<path d="m9 18 6-6-6-6" />
	</Svg>
);

export const IconChevronDown = (p: P) => (
	<Svg size={p.size}>
		<path d="m6 9 6 6 6-6" />
	</Svg>
);

export const IconSearch = (p: P) => (
	<Svg size={p.size}>
		<circle cx="11" cy="11" r="7" />
		<path d="m20 20-3.5-3.5" />
	</Svg>
);

export const IconPanel = (p: P) => (
	<Svg size={p.size}>
		<rect x="3" y="3" width="18" height="18" rx="2.5" />
		<path d="M9 3v18" />
	</Svg>
);

export const IconAll = (p: P) => (
	<Svg size={p.size}>
		<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3" />
	</Svg>
);

export const IconUsers = (p: P) => (
	<Svg size={p.size}>
		<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
		<circle cx="9" cy="7" r="4" />
		<path d="M22 21v-2a4 4 0 0 0-3-3.87" />
		<path d="M16 3.13a4 4 0 0 1 0 7.75" />
	</Svg>
);

export const IconCopy = (p: P) => (
	<Svg size={p.size}>
		<rect x="9" y="9" width="12" height="12" rx="2.5" />
		<path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
	</Svg>
);

export const IconCheck = (p: P) => (
	<Svg size={p.size}>
		<path d="m5 12.5 4.5 4.5L19 7.5" />
	</Svg>
);

export const IconArrowRight = (p: P) => (
	<Svg size={p.size}>
		<path d="M5 12h14M13 6l6 6-6 6" />
	</Svg>
);

// Provider marks: small, recognisable by colour and shape, not copies of
// any company's logo.
const MARK_COLOR: Readonly<Record<string, string>> = {
	antigravity: "#5b9cff",
	"claude-code": "#e07b53",
	nvidia: "#76b900",
	"opencode-go": "#d4d4d8",
	"opencode-zen": "#d4d4d8",
	amd: "#ef4444",
};

export function providerColor(id: string): string {
	return MARK_COLOR[id] ?? "#a1a1aa";
}

export function ProviderMark(props: { id: string; size?: number }) {
	const s = props.size ?? 16;
	const c = providerColor(props.id);
	if (props.id === "claude-code") {
		return (
			<svg width={s} height={s} viewBox="0 0 24 24" aria-hidden="true" class="mark">
				<g stroke={c} stroke-width="2.6" stroke-linecap="round">
					<path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" />
				</g>
			</svg>
		);
	}
	if (props.id === "antigravity") {
		return (
			<svg width={s} height={s} viewBox="0 0 24 24" aria-hidden="true" class="mark">
				<path d="M3 20 12 4l9 16" fill="none" stroke={c} stroke-width="3" stroke-linejoin="round" stroke-linecap="round" />
			</svg>
		);
	}
	const letter = (props.id[0] ?? "?").toUpperCase();
	return (
		<svg width={s} height={s} viewBox="0 0 24 24" aria-hidden="true" class="mark">
			<rect x="2" y="2" width="20" height="20" rx="5" fill={c} />
			<text x="12" y="16.5" text-anchor="middle" font-size="13" font-weight="700" fill="#0b0b0c" font-family="Geist, system-ui, sans-serif">
				{letter}
			</text>
		</svg>
	);
}

// A provider's mark on a softly tinted, rounded tile.
export function ProviderTile(props: { id: string; size?: number }) {
	const s = props.size ?? 32;
	const c = providerColor(props.id);
	return (
		<span
			class="ptile"
			style={{ width: `${s}px`, height: `${s}px`, background: `${c}1f`, boxShadow: `inset 0 0 0 1px ${c}33` }}
			aria-hidden="true"
		>
			<ProviderMark id={props.id} size={Math.round(s * 0.5)} />
		</span>
	);
}
