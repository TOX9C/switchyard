import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";

// Every screen renders inside one <Page>:
//
//   <Page
//     title="Logs"                       large title, and the toolbar's inline title once scrolled
//     subtitle="2,931 calls"             one muted line under the large title (optional)
//     accessory={<Chip tone="ok">…</Chip>}  sits at the large title's right edge (optional)
//     actions={<><SearchField …/><Button variant="primary">…</Button></>}  toolbar controls (optional)
//   >
//     …screen body…
//   </Page>
//
// The toolbar is a sticky strip at the top of the window. It is clear until
// content scrolls under it, then shows a glass layer with a soft bottom edge.
// When the large title passes under it, the toolbar picks the title up.

export function Page(props: {
	title: string;
	subtitle?: ComponentChildren;
	accessory?: ComponentChildren;
	actions?: ComponentChildren;
	children?: ComponentChildren;
}): JSX.Element {
	const edge = useRef<HTMLDivElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const [scrolled, setScrolled] = useState(false);
	const [condensed, setCondensed] = useState(false);

	useEffect(() => {
		const toolbar = getComputedStyle(document.documentElement).getPropertyValue("--toolbar-h").trim() || "52px";
		const io = new IntersectionObserver(
			(entries) => {
				for (const e of entries) {
					if (e.target === edge.current) setScrolled(!e.isIntersecting);
					if (e.target === heading.current) setCondensed(!e.isIntersecting && e.boundingClientRect.top < (e.rootBounds?.top ?? 0) + 1);
				}
			},
			{ rootMargin: `-${toolbar} 0px 0px 0px` },
		);
		if (edge.current !== null) io.observe(edge.current);
		if (heading.current !== null) io.observe(heading.current);
		return () => io.disconnect();
	}, []);

	return (
		<div class="page">
			<div class="toolbar" data-scrolled={scrolled ? "" : undefined} data-condensed={condensed ? "" : undefined}>
				<span class="toolbar-title" aria-hidden={!condensed}>
					{props.title}
				</span>
				<span class="spacer" />
				{props.actions !== undefined && <div class="toolbar-actions">{props.actions}</div>}
			</div>
			<div class="scroll-edge" ref={edge} aria-hidden="true" />
			<header class="large-title">
				<div class="large-title-text">
					<h1 ref={heading}>{props.title}</h1>
					{props.subtitle !== undefined && <p class="large-title-sub">{props.subtitle}</p>}
				</div>
				{props.accessory}
			</header>
			<div class="page-body">{props.children}</div>
		</div>
	);
}
