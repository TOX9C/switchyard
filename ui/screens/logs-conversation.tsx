import { useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { CallDetail } from "../api/types.ts";
import { buildConversation, payloadSections, type Turn } from "../conversation.ts";
import { Button, Collapsible, CopyButton, EmptyState } from "../components.tsx";
import { isLongTurn } from "./logs-model.ts";

const ROLE_LABEL: Record<Turn["role"], string> = {
	system: "System",
	developer: "Developer",
	user: "User",
	assistant: "Assistant",
	tool: "Tool",
};

function Bubble(props: { turn: Turn }): JSX.Element {
	const t = props.turn;
	const long = isLongTurn(t.role, t.text);
	const [expanded, setExpanded] = useState(!long);
	const meta = [
		t.name,
		t.toolCallId,
		t.images !== undefined && t.images > 0 ? `${t.images} image${t.images > 1 ? "s" : ""}` : undefined,
	].filter((m): m is string => m !== undefined && m !== "");
	return (
		<div class={`bubble bubble-${t.role}`}>
			<div class="bubble-role">
				{ROLE_LABEL[t.role]}
				{meta.map((m) => <span key={m} class="bubble-meta">{m}</span>)}
			</div>
			<div class="bubble-card">
				{t.reasoning !== undefined && <div class="bubble-reason">{t.reasoning}</div>}
				{t.text !== "" && <div class={`bubble-text${expanded ? "" : " clamped"}`}>{t.text}</div>}
				{long && (
					<Button variant="plain" size="sm" onClick={() => setExpanded((v) => !v)}>
						{expanded ? "Show less" : `Show all · ${t.text.length.toLocaleString("en-US")} characters`}
					</Button>
				)}
				{t.toolCalls?.map((c, i) => <pre class="bubble-tool" key={i}>{c.name}({c.args})</pre>)}
			</div>
		</div>
	);
}

export function LogConversation(props: { clientRequest: unknown; clientResponse: unknown }): JSX.Element {
	const conv = useMemo(() => buildConversation(props.clientRequest, props.clientResponse), [props.clientRequest, props.clientResponse]);
	if (conv.request.length === 0 && conv.reply.length === 0) {
		return <EmptyState icon="inbox" title="No conversation" sub="The recorded payloads could not be read as messages." />;
	}
	return (
		<div class="conv">
			{conv.request.map((t) => <Bubble key={t.id} turn={t} />)}
			{conv.reply.length > 0 && (
				<>
					<div class="conv-divider">Response</div>
					{conv.reply.map((t) => <Bubble key={t.id} turn={t} />)}
				</>
			)}
		</div>
	);
}

export function PayloadSections(props: { artifact: NonNullable<CallDetail["artifact"]> }): JSX.Element {
	const sections = useMemo(() => payloadSections(props.artifact), [props.artifact]);
	return (
		<div class="payloads">
			{sections.map((s) => (
				<Collapsible
					key={s.key}
					title={s.title}
					sub={s.omitted ? "Omitted at the artifact size limit" : undefined}
					defaultOpen={false}
					right={s.json !== null ? <CopyButton text={s.json} label="Copy JSON" /> : undefined}
				>
					{s.omitted ? (
						<div class="payload-omitted">Section omitted. The call log artifact size limit was exceeded.</div>
					) : (
						<pre class="payload-json">{s.json}</pre>
					)}
				</Collapsible>
			))}
		</div>
	);
}
