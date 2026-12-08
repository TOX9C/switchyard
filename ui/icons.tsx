import type { JSX } from "preact";

const PATHS: Record<string, string[]> = {
	overview: ["M5 3h3a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "M16 3h3a2 2 0 0 1 2 2v1a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "M16 12h3a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2z", "M5 16h3a2 2 0 0 1 2 2v1a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-1a2 2 0 0 1 2-2z"],
	logs: ["M4 6h16M4 12h16M4 18h10"],
	usage: ["M5 20V10M12 20V4M19 20v-7"],
	quota: ["M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z", "M12 3.5V12l6 6"],
	providers: ["M4 5h16a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z", "M4 14h16a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z", "M7.5 7.5h.01M7.5 16.5h.01"],
	settings: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"],
	dashboard: ["M3 3h7v7H3zM14 3h7v4h-7zM14 11h7v10h-7zM3 14h7v7H3z"],
	plus: ["M12 5v14M5 12h14"],
	refresh: ["M20 11a8 8 0 1 0-2.3 5.7", "M20 5v6h-6"],
	search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "m20 20-3.5-3.5"],
	copy: ["M9 9h11v11H9z", "M5 15H4V4h11v1"],
	check: ["m4 12.5 5 5L20 6.5"],
	x: ["M6 6l12 12M18 6 6 18"],
	chevronRight: ["m9 6 6 6-6 6"],
	chevronLeft: ["m15 6-6 6 6 6"],
	chevronDown: ["m6 9 6 6 6-6"],
	chevronUp: ["m6 15 6-6 6 6"],
	externalLink: ["M14 4h6v6", "M20 4 11 13", "M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"],
	trash: ["M4 7h16", "M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2", "M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13", "M10 11v6M14 11v6"],
	key: ["M14 10a4 4 0 1 0-4 4c.5 0 1-.1 1.4-.3L13 15h3v3h3v3h3", "M8.5 10.5h.01"],
	link: ["M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.6-5.6l-1.7 1.7", "M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.6 5.6l1.7-1.7"],
	clock: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 7v5l3 3"],
	alert: ["M12 3 2.5 20h19L12 3z", "M12 10v4", "M12 17.5h.01"],
	info: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 11v5", "M12 7.5h.01"],
	filter: ["M4 5h16l-6 8v6l-4-2v-4L4 5z"],
	sortAsc: ["M7 4v16M7 20l-3-3M7 20l3-3", "M13 8h8M13 12h5M13 16h3"],
	sortDesc: ["M7 4v16M7 4 4 7M7 4l3 3", "M13 8h8M13 12h5M13 16h3"],
	play: ["M7 4.5v15l13-7.5-13-7.5z"],
	pause: ["M8 5v14M16 5v14"],
	stream: ["M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"],
	inbox: ["M3 13h5l2 3h4l2-3h5", "M5 5h14l2 8v6H3v-6l2-8z"],
	dot: ["M12 12h.01"],
	sun: ["M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z", "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"],
	moon: ["M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"],
	appearance: ["M4 5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z", "M9 20h6M12 16v4"],
	sidebar: ["M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z", "M9 4v16"],
};

export function Icon(props: { name: string; size?: number; class?: string; weight?: number }): JSX.Element {
	const d = PATHS[props.name] ?? PATHS.dot ?? [];
	return (
		<svg
			class={props.class}
			width={props.size ?? 15}
			height={props.size ?? 15}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width={props.weight ?? 1.7}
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
