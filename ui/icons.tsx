import type { JSX } from "preact";

const PATHS: Record<string, string[]> = {
	dashboard: [
		"M3 3h7v7H3zM14 3h7v4h-7zM14 11h7v10h-7zM3 14h7v7H3z",
	],
	providers: ["M12 2 3 7l9 5 9-5-9-5z", "m3 12 9 5 9-5", "m3 17 9 5 9-5"],
	quota: ["M12 15a7 7 0 1 0 0-14 7 7 0 0 0 0 14z", "M12 15 12 8", "M9 11l3-3 3 3"],
	usage: ["M3 3v18h18", "M7 15v3M12 10v8M17 6v12"],
	logs: ["M8 6h13M8 12h13M8 18h13", "M3.5 6h.01M3.5 12h.01M3.5 18h.01"],
	settings: ["M4 7h10M18 7h2M4 17h4M12 17h8", "M16 5v4M10 15v4"],
	search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "m20 20-3.5-3.5"],
	copy: ["M9 9h11v11H9z", "M5 15H4V4h11v1"],
	check: ["m4 12.5 5 5L20 6.5"],
	x: ["M6 6l12 12M18 6 6 18"],
	chevronDown: ["m6 9 6 6 6-6"],
	chevronUp: ["m6 15 6-6 6 6"],
	chevronLeft: ["m15 6-6 6 6 6"],
	chevronRight: ["m9 6 6 6-6 6"],
	refresh: ["M20 11a8 8 0 1 0-2.3 5.7", "M20 5v6h-6"],
	plus: ["M12 5v14M5 12h14"],
	link: ["M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.6-5.6l-1.7 1.7", "M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.6 5.6l1.7-1.7"],
	alert: ["M12 3 2.5 20h19L12 3z", "M12 10v4", "M12 17.5h.01"],
	clock: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 7v5l3 3"],
	key: ["M14 10a4 4 0 1 0-4 4c.5 0 1-.1 1.4-.3L13 15h3v3h3v3h3", "M8.5 10.5h.01"],
	collapse: ["M4 6h16M4 12h10M4 18h16", "m15 9 3 3-3 3"],
	expand: ["M4 6h16M4 12h10M4 18h16", "m11 9-3 3 3 3"],
	inbox: ["M3 13h5l2 3h4l2-3h5", "M5 5h14l2 8v6H3v-6l2-8z"],
	dot: ["M12 12h.01"],
};

export function Icon(props: { name: string; size?: number; class?: string }): JSX.Element {
	const d = PATHS[props.name] ?? PATHS.dot ?? [];
	return (
		<svg
			class={props.class}
			width={props.size ?? 15}
			height={props.size ?? 15}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="1.8"
			stroke-linecap="round"
			stroke-linejoin="round"
			aria-hidden="true"
		>
			{d.map((path) => (
				<path d={path} key={path} />
			))}
		</svg>
	);
}
