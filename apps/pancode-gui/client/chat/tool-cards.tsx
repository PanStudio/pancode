// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Tool rows. Every decision lives in `tool-presentation.ts`, `tool-cards-model.ts`
 * and `diff-model.ts`; this file is the markup and nothing else.
 *
 * A call is one line by default: status glyph, a plain verb, what it touched,
 * and the one fact worth reading. Opening the row shows the evidence. Four
 * properties are load-bearing and easy to lose in a refactor:
 *
 * 1. The row is the default and the JSON is the escape hatch, not the other
 *    way round. Every row keeps a closed `raw input and result` disclosure,
 *    because an operator debugging a tool needs the bytes.
 * 2. The live output pane is ONE element whose identity never changes across
 *    the running/settled boundary. `partialOutput` and the final result render
 *    into the same `<pre>` so the row does not flash or reflow when the
 *    terminal frame lands. A row that opened for live output stays open when
 *    the call settles; the operator was reading it.
 * 3. A failure is never hidden behind a closed line: the folded row carries the
 *    last line the call printed, as the terminal does, and the group around it
 *    opens. A call that was not approved says so instead of printing the
 *    refusal's last line, which is written for the model.
 * 4. Status meaning never rides on colour. The glyph's shape differs per state
 *    and every state other than done is also written out; done is written for
 *    assistive technology.
 */

import { lazy, memo, Suspense, useMemo, useState } from "react";
import type { TimelineItem } from "../../contracts/sessions.js";
import { StatusMark } from "../design/status.js";
import { STATUS_GLYPHS } from "../design/status-model.js";
import { parseAnsi } from "../render/ansi.js";
import { parseJsonContainer } from "../render/json-tree-model.js";
import { CopyButton, JsonTreeView } from "../render/Markdown.js";
import { offersJsonTree } from "../render/markdown-model.js";
import { ELAPSED_TITLE } from "./chat-turn.js";
import type { DiffPanel } from "./diff-model.js";
import type { OutputDetail } from "./output-detail-model.js";
import { lineCountOf, OUTPUT_VISIBLE_LINES, resultLabel, spanClass } from "./tool-cards-model.js";
import { type ToolImagesView, toolImagesView } from "./tool-image-model.js";
import {
	formatLocation,
	type MatchGroup,
	type OutputPane,
	type PresentOptions,
	presentTool,
	type ToolFact,
	type ToolLocation,
	type ToolPresentation,
	type ToolStep,
	toolOpensAtDetail,
} from "./tool-presentation.js";
import { useOutputDetail } from "./use-output-detail.js";
import "./tool-cards.css";

const DiffView = lazy(() => import("./Diff.js").then((module) => ({ default: module.DiffView })));

function DiffSlot({ panel, detail }: { panel: DiffPanel; detail: OutputDetail }) {
	return (
		<Suspense fallback={<div className="diff is-empty" aria-busy="true" />}>
			<DiffView panel={panel} detail={detail} />
		</Suspense>
	);
}

function FactStrip({ facts }: { facts: readonly ToolFact[] }) {
	if (facts.length === 0) return null;
	return (
		<ul className="tool-card__facts">
			{facts.map((fact) => (
				<li className="tool-card__fact" key={`${fact.label}:${fact.value}`}>
					{fact.tone === undefined ? (
						<>
							<span className="tool-card__fact-label">{fact.label}</span>
							<span className="tool-card__fact-value">{fact.value}</span>
						</>
					) : (
						<StatusMark tone={fact.tone} label={fact.label} detail={fact.value} />
					)}
				</li>
			))}
		</ul>
	);
}

function Locations({ locations, headline }: { locations: readonly ToolLocation[]; headline: string }) {
	if (locations.length === 0) return null;
	// One location that only restates the headline path is noise.
	if (locations.length === 1 && locations[0] !== undefined && formatLocation(locations[0]) === headline) return null;
	const shown = locations.slice(0, 3);
	const rest = locations.length - shown.length;
	return (
		<p className="tool-card__locations">
			{shown.map((location) => (
				<code className="tool-card__location" key={formatLocation(location)}>
					{formatLocation(location)}
				</code>
			))}
			{rest > 0 ? <span className="tool-card__more">+{rest} more</span> : null}
		</p>
	);
}

/**
 * The output pane. It renders unconditionally for a terminal-shaped row so the
 * DOM node exists from the first frame, which is what keeps the
 * partialOutput-to-result handover from reflowing the row.
 */
function OutputBlock({ pane }: { pane: OutputPane }) {
	const spans = useMemo(() => (pane.styled === null ? null : parseAnsi(pane.styled)), [pane.styled]);
	const [expanded, setExpanded] = useState(false);
	// Offered once the output is final, so a running command's well does not change height under it.
	const lines = useMemo(
		() => (pane.source === "final" && pane.text ? lineCountOf(pane.text) : 0),
		[pane.source, pane.text],
	);
	const foldable = lines > OUTPUT_VISIBLE_LINES;
	const json = useMemo(
		() => (lines > 0 && offersJsonTree(lines, pane.text.length) ? parseJsonContainer(pane.text) : undefined),
		[lines, pane.text],
	);
	const [tree, setTree] = useState(false);
	const showTree = tree && json !== undefined;
	return (
		<div
			className="tool-card__output"
			data-source={pane.source}
			data-running={pane.running ? "yes" : "no"}
			data-expanded={foldable && expanded ? "" : undefined}
		>
			<div className="tool-card__output-head">
				<span className="tool-card__output-label" role="status">
					{pane.source === "partial" ? "Output so far" : pane.running ? "Waiting for output" : "Output"}
				</span>
				{pane.truncated ? <span className="tool-card__output-cap">Output may be shortened</span> : null}
				{json === undefined ? null : (
					<button
						type="button"
						className="tool-card__fold tool-card__tree-toggle"
						aria-pressed={tree}
						title="Show the JSON as a tree of folded objects and arrays"
						onClick={() => setTree((current) => !current)}
					>
						Tree
					</button>
				)}
				{pane.text ? <CopyButton text={pane.text} label="Copy output" /> : null}
			</div>
			{showTree ? (
				<div className="tool-card__tree">
					<JsonTreeView value={json} fallback={null} />
				</div>
			) : null}
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: A long output scrolls inside its own bounded well, so the keyboard must be able to focus it to scroll. */}
			<pre className="tool-card__pre" tabIndex={0} hidden={showTree}>
				{pane.source === "none"
					? (pane.placeholder ?? "")
					: spans === null
						? pane.text
						: spans.map((span, index) => {
								const name = spanClass(span);
								return name === undefined ? (
									span.text
								) : (
									// biome-ignore lint/suspicious/noArrayIndexKey: spans are positional and rebuilt as a whole per output.
									<span className={name} key={index}>
										{span.text}
									</span>
								);
							})}
			</pre>
			{foldable && !showTree ? (
				<button
					type="button"
					className="tool-card__fold"
					aria-expanded={expanded}
					onClick={() => setExpanded((current) => !current)}
				>
					{expanded ? "Collapse" : `Show all ${lines} lines`}
				</button>
			) : null}
		</div>
	);
}

function ResultDisclosure({ pane, label }: { pane: OutputPane; label: string }) {
	const [open, setOpen] = useState(false);
	return (
		<details className="tool-card__result" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
			<summary>{label}</summary>
			{open ? <OutputBlock pane={pane} /> : null}
		</details>
	);
}

function Matches({ groups, dropped }: { groups: readonly MatchGroup[]; dropped: number }) {
	if (groups.length === 0) return <p className="tool-card__empty">No matches.</p>;
	return (
		<div className="tool-card__matches">
			{groups.map((group) => (
				<details className="tool-card__match-file" key={group.path} open={groups.length === 1}>
					<summary>
						<code>{group.path}</code>
						<span className="tool-card__more">
							{group.total} {group.total === 1 ? "row" : "rows"}
						</span>
					</summary>
					{group.rows.map((row) => (
						<div className="tool-card__match" key={row.id}>
							<span className="tool-card__match-line" aria-hidden="true">
								{row.line ?? ""}
							</span>
							<code className="tool-card__match-text">{row.text}</code>
						</div>
					))}
				</details>
			))}
			{dropped > 0 ? <p className="tool-card__empty">{dropped} further rows are not drawn.</p> : null}
		</div>
	);
}

const STEP_GLYPH: Readonly<Record<ToolStep["status"], string>> = {
	done: STATUS_GLYPHS.success,
	failed: STATUS_GLYPHS.fail,
	"not run": "–",
	planned: "·",
};

/** A gateway chain's steps, one line each, in the order they settled. The status is written, never colour alone. */
function ChainSteps({ steps, detail }: { steps: readonly ToolStep[]; detail: OutputDetail }) {
	if (steps.length === 0) return null;
	return (
		<ol className="tool-card__steps">
			{steps.map((step) => (
				<li className="tool-card__step-item" key={step.id}>
					<div className="tool-card__step" data-status={step.status}>
						<span className="tool-card__glyph" aria-hidden="true">
							{STEP_GLYPH[step.status]}
						</span>
						<span className="tool-card__verb">{step.name}</span>
						<span className="tool-card__headline" title={step.headline}>
							{step.headline}
						</span>
						<span className={step.status === "done" ? "sr-only" : "tool-card__state"}>{step.status}</span>
					</div>
					{step.diff !== undefined && step.diff !== null ? <DiffSlot panel={step.diff} detail={detail} /> : null}
				</li>
			))}
		</ol>
	);
}

/** Images the call returned, drawn in the card, and screenshot files it named instead, as their paths. */
function ToolImages({ view }: { view: ToolImagesView }) {
	if (view.images.length === 0 && view.links.length === 0) return null;
	return (
		<div className="tool-card__images">
			{view.images.map((image) => (
				<img className="tool-card__image" key={image.key} src={image.src} alt={image.alt} loading="lazy" />
			))}
			{view.links.length === 0 ? null : (
				<p className="tool-card__locations">
					{view.links.map((link) => (
						<code className="tool-card__location" key={link.key} title={link.label}>
							{link.path}
						</code>
					))}
				</p>
			)}
		</div>
	);
}

function RawDisclosure({ item }: { item: TimelineItem }) {
	const [open, setOpen] = useState(false);
	return (
		<details className="tool-card__raw" onToggle={(event) => setOpen(event.currentTarget.open)}>
			<summary>Raw input and result</summary>
			{open ? (
				<pre className="tool-card__pre">{JSON.stringify({ input: item.rawInput, output: item.rawOutput }, null, 2)}</pre>
			) : null}
		</details>
	);
}

/**
 * A `terminal` row keeps ONE output node for the life of the call, which is
 * what stops the partialOutput-to-result handover from flashing. The other
 * bodies swap a live pane for a structured body when they settle. A failure
 * always keeps its output visible, so an error is never mistaken for an empty
 * successful result.
 */
function Body({ card, status, detail }: { card: ToolPresentation; status: string; detail: OutputDetail }) {
	if (status === "unknown" && card.body !== "diff") return <OutputBlock pane={card.output} />;
	switch (card.body) {
		case "diff":
			// A change that did not land keeps the proposal on screen, labelled as not applied or unverified,
			// with the error under it. Dropping the proposal erased what the operator had just turned down.
			if (!card.failed) return card.diff === null ? null : <DiffSlot panel={card.diff} detail={detail} />;
			return (
				<>
					{card.diff?.diff || card.diff?.doc ? <DiffSlot panel={card.diff} detail={detail} /> : null}
					<OutputBlock pane={card.output} />
				</>
			);
		case "terminal":
			return <OutputBlock pane={card.output} />;
		case "matches":
			return card.output.running || card.failed ? (
				<OutputBlock pane={card.output} />
			) : (
				<Matches groups={card.matches} dropped={card.matchesDropped} />
			);
		case "file":
		case "fetch":
		case "dispatch":
			if (card.output.running || card.failed) return <OutputBlock pane={card.output} />;
			if (card.output.source !== "final") return null;
			return <ResultDisclosure pane={card.output} label={resultLabel(card)} />;
		case "ask":
			return card.failed ? <OutputBlock pane={card.output} /> : null;
		case "chain":
			// The steps are the body; the aggregate output is the model's digest of
			// them and stays in the raw disclosure. A chain that never parsed has
			// no steps, and its refusal is the output.
			return (
				<>
					<ChainSteps steps={card.steps} detail={detail} />
					{card.output.running || card.steps.length === 0 ? <OutputBlock pane={card.output} /> : null}
				</>
			);
		default:
			return <OutputBlock pane={card.output} />;
	}
}

export interface ToolCardProps {
	readonly item: TimelineItem;
	readonly options?: PresentOptions;
	/** Delegated worker named by PanCode's provenance, or null for the orchestrator. */
	readonly agent?: string | null;
	/** Browser-measured running time, already formatted, or null when not worth showing. */
	readonly elapsed?: string | null;
	/** Transcript output detail tier; defaults to the live `useOutputDetail()` preference. */
	readonly detail?: OutputDetail;
}

const TOOK_TITLE = "Time the engine spent on this call";

interface ResolvedToolCardProps {
	readonly item: TimelineItem;
	readonly options: PresentOptions | undefined;
	readonly agent: string | null;
	readonly elapsed: string | null;
	readonly detail: OutputDetail;
}

const ToolCardBody = memo(function ToolCardBody({ item, options, agent, elapsed, detail }: ResolvedToolCardProps) {
	const card = useMemo(() => presentTool(item, options), [item, options]);
	const [userOpen, setUserOpen] = useState<boolean | null>(null);
	const [trackedDetail, setTrackedDetail] = useState<OutputDetail>(detail);
	if (trackedDetail !== detail) {
		setTrackedDetail(detail);
		setUserOpen(null);
	}
	const open = userOpen ?? toolOpensAtDetail(card, detail);
	return (
		<details
			className={`tool-card is-${card.body}`}
			data-tone={card.tone}
			data-settled={card.settled ? "yes" : "no"}
			open={open}
			onToggle={(event) => {
				if (event.currentTarget.open !== open) setUserOpen(event.currentTarget.open);
			}}
		>
			<summary className="tool-card__head">
				<span className="tool-card__glyph" aria-hidden="true">
					{card.glyph}
				</span>
				<span className="tool-card__verb" title={`PanCode tool: ${card.name}`}>
					{card.verb}
				</span>
				<span className="tool-card__headline" title={card.headline}>
					{card.headline}
				</span>
				<span className="tool-card__trail">
					{card.viaGateway ? <span className="tool-card__via">via gateway</span> : null}
					{agent === null ? null : <span className="tool-card__agent">agent {agent}</span>}
					{card.digest === null ? null : (
						<span className="tool-card__digest" data-tone={card.digestTone ?? undefined}>
							{card.digest}
						</span>
					)}
					{card.took === null ? null : (
						<span className="tool-card__took" title={TOOK_TITLE}>
							{card.took}
						</span>
					)}
					{elapsed === null ? null : (
						<span className="tool-card__elapsed" title={ELAPSED_TITLE}>
							{elapsed}
						</span>
					)}
					<span className={card.tone === "success" ? "sr-only" : "tool-card__state"}>{card.statusLabel}</span>
				</span>
			</summary>
			{open ? (
				<div className="tool-card__body">
					<FactStrip facts={card.facts} />
					{card.note === null ? null : <p className="tool-card__note">{card.note}</p>}
					<Locations locations={card.locations} headline={card.headline} />
					<Body card={card} status={item.status} detail={detail} />
					<ToolImages view={toolImagesView(item, card.name)} />
					<RawDisclosure item={item} />
				</div>
			) : null}
		</details>
	);
});

function ToolCardWithPreference({ item, options, agent, elapsed }: Omit<ResolvedToolCardProps, "detail">) {
	const [detail] = useOutputDetail();
	return <ToolCardBody item={item} options={options} agent={agent} elapsed={elapsed} detail={detail} />;
}

export const ToolCard = memo(function ToolCard({ item, options, agent = null, elapsed = null, detail }: ToolCardProps) {
	if (detail === undefined) {
		return <ToolCardWithPreference item={item} options={options} agent={agent} elapsed={elapsed} />;
	}
	return <ToolCardBody item={item} options={options} agent={agent} elapsed={elapsed} detail={detail} />;
});
