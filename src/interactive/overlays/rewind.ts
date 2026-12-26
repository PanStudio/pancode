// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `/rewind`: the workspace snapshots of this session, newest first, and the
 * confirmation that restores one. `/tree` rewinds the conversation; this
 * rewinds files. The snapshot service lives in `src/domains/workspace-snapshots/`;
 * this module only renders what it reports.
 */

import { clockLocal, dateLocal } from "../../core/format-time.js";
import { tierPolicy } from "../../core/presentation-tier.js";
import type {
	RewindOutcome,
	RewindPlan,
	RewindRef,
	SnapshotDifferences,
	SnapshotPin,
	WorkspaceSnapshotRecord,
} from "../../domains/workspace-snapshots/index.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { type IslandRisk, type IslandWindow, islandButtons, islandFace, islandVerdict } from "../decision-island.js";
import { displaySafe } from "../display-safe.js";
import {
	buildResponsiveHint,
	createCachedBody,
	FocusBox,
	pageVerb,
	type RowBudgetedBody,
	showPancodeOverlayFrame,
} from "../overlay-frame.js";
import {
	chip,
	chipRows,
	choiceRows,
	commandBlock,
	type Fact,
	factRows,
	GLYPH,
	pancodeTheme,
	sectionRule,
	statusChip,
	titleRow,
} from "../theme/index.js";
import { decisionKeys } from "../theme/stone.js";
import { type ListOverlayHandle, openListOverlay } from "./list-overlay.js";
import { detailWithHead, type ListOverlayItem } from "./list-overlay-model.js";

const REWIND_EMPTY =
	"No workspace snapshots in this session yet. PanCode takes one before it first changes files in a turn and before every destructive command, in a Git work tree with safety.snapshots on.";

const forkEmpty = (original: string): string =>
	`No workspace snapshots in this fork yet. Files changed before the fork can be rewound in the original session: /resume ${original}, then /rewind.`;

/** Why nothing restores while the session is busy; `inFlight` is what keeps it busy. */
export const rewindRefusal = (inFlight: string): string =>
	`${inFlight}, so nothing restores now. Wait for it to finish, or close this and stop it.`;

/** Differences from the work tree: still counting, counted, or not countable. */
export type RewindCounts = "pending" | SnapshotDifferences;

/**
 * How far the work tree has moved from a snapshot, as one chip. The count is
 * the fact the operator picks a snapshot by, so it carries the outcome glyph:
 * nothing to restore reads as a check, a count still being taken says so, and
 * a count that could not be taken says so instead of printing a question mark.
 */
function differenceChip(n: number, counts: RewindCounts): string {
	const theme = pancodeTheme();
	if (counts === "pending") return chip(theme, "counting differences", "muted", GLYPH.running);
	if (counts.kind === "unavailable") return statusChip(theme, "warning", "not counted");
	const count = counts.counts.get(n);
	if (count === undefined) return statusChip(theme, "warning", "not counted");
	const ignored = counts.ignored?.get(n) ?? 0;
	if (count === 0 && ignored === 0) return statusChip(theme, "ok", "same as now");
	if (count === 0) return statusChip(theme, "ok", `0 to restore ${GLYPH.sep} ${ignored} left alone`);
	if (ignored > 0) return chip(theme, `${count} to restore ${GLYPH.sep} ${ignored} left alone`, "neutral");
	return chip(theme, `${count} file${count === 1 ? "" : "s"} differ${count === 1 ? "s" : ""}`, "neutral");
}

/** One pinned ref as the operator reads it: what it is and the commit it holds. */
function pinLabel(pin: SnapshotPin): string {
	const short = pin.sha.slice(0, 12);
	if (pin.kind === "head") return `HEAD ${short} ${pin.branch !== undefined ? `on ${pin.branch}` : "(detached)"}`;
	if (pin.kind === "stash") return `stash@{${pin.index}} ${short}${pin.message.length > 0 ? ` ${pin.message}` : ""}`;
	return `branch ${pin.name} ${short}`;
}

const REF_STATE_LABEL: Readonly<Record<RewindRef["state"], string>> = {
	"in-place": "still in place",
	moved: "moved since",
	gone: "gone",
	unknown: "not checked",
};

const FACT_OPTIONS = { labelRole: "fieldName" as const, stack: "never" as const };
/** Paths or refs a detailed pane lists before counting the rest. */
const DETAIL_LIST_SHOWN = 12;
/** Paths a standard pane lists before counting the rest; compact states the count alone. */
const KEY_LIST_SHOWN = 3;

/** What a snapshot was taken before, in words; reasons the service does not name pass through. */
const SNAPSHOT_REASON_WORDS: Readonly<Record<string, string>> = {
	"turn-start": "before a turn's changes",
	destructive: "before a destructive call",
	land: "before the land",
};
/** PanCode's own bookkeeping tools: naming one would not tell the operator what the turn changed. */
const INTERNAL_SNAPSHOT_TOOLS: ReadonlySet<string> = new Set(["store"]);

function snapshotWhat(record: Pick<WorkspaceSnapshotRecord, "reason" | "tool">): string {
	const reason = Object.hasOwn(SNAPSHOT_REASON_WORDS, record.reason)
		? (SNAPSHOT_REASON_WORDS[record.reason] ?? record.reason)
		: record.reason;
	if (record.tool === undefined || INTERNAL_SNAPSHOT_TOOLS.has(record.tool)) return reason;
	return `${reason} ${GLYPH.sep} ${record.tool}`;
}

/**
 * Rows for the snapshot list, one per snapshot, newest first as the service
 * returns them. The clock is enough while every snapshot is from one day; a
 * list that spans days carries the date too, so two snapshots an hour apart on
 * different days never read as one hour apart.
 */
function rewindListItems(
	raw: ReadonlyArray<WorkspaceSnapshotRecord>,
	counts: RewindCounts,
	turnInFlight: () => string | false,
): ListOverlayItem[] {
	// Reasons, tool names, skipped paths and stash messages are text from the
	// work tree; they are neutralized once here.
	const records = displaySafe(raw);
	const days = new Set(records.map((record) => dateLocal(record.at)));
	return records.map((record) => {
		const when = days.size > 1 ? `${dateLocal(record.at)} ${clockLocal(record.at)}` : clockLocal(record.at);
		const what = snapshotWhat(record);
		return {
			id: String(record.n),
			label: `#${record.n} ${when} ${what}`,
			cells: { lead: `#${record.n}`, text: `${when}  ${what}` },
			get meta() {
				return differenceChip(record.n, counts);
			},
			...detailWithHead((width) => {
				const theme = pancodeTheme();
				// Compact keeps the outcome and anything adverse; standard adds the key
				// facts; detailed adds the raw reason, the call id, the ref and every list.
				const detail = tierPolicy().pickerDetail;
				const listShown = detail === "pane" ? DETAIL_LIST_SHOWN : detail === "facts" ? KEY_LIST_SHOWN : 0;
				const facts: Fact[] = [];
				if (detail !== "status") facts.push({ label: "Taken", value: `${dateLocal(record.at)} ${clockLocal(record.at)}` });
				if (detail === "pane") facts.push({ label: "Reason", value: record.reason });
				if (record.tool !== undefined && detail !== "status")
					facts.push({
						label: "Before",
						value: `${record.tool}${record.toolCallId && detail === "pane" ? ` (${record.toolCallId})` : ""}`,
					});
				if (counts !== "pending" && counts.kind === "unavailable")
					facts.push({ label: "Not counted", value: sanitizeCallTargetText(counts.reason), tone: "warning" });
				if (detail !== "status")
					facts.push({
						label: "Commit",
						value: `${record.commit.slice(0, 12)}${detail === "pane" && record.ref !== undefined ? ` (${record.ref})` : ""}`,
					});
				const skipped = record.skipped
					.slice(0, listShown)
					.map((skip) => `${skip.path} (${skip.why === "too-large" ? "untracked, over 16 MiB" : "nested repository"})`);
				if (record.skipped.length > listShown)
					skipped.push(
						listShown === 0
							? `${record.skipped.length} path${record.skipped.length === 1 ? "" : "s"}`
							: `and ${record.skipped.length - listShown} more`,
					);
				if (skipped.length > 0) facts.push({ label: "Not in it", value: skipped.join("\n"), tone: "warning" });
				const pinCount = record.pins?.length ?? 0;
				if (detail === "pane") {
					const pins = (record.pins ?? []).slice(0, DETAIL_LIST_SHOWN).map(pinLabel);
					if (pinCount > DETAIL_LIST_SHOWN) pins.push(`and ${pinCount - DETAIL_LIST_SHOWN} more`);
					if (pins.length > 0) facts.push({ label: "Pinned refs", value: pins.join("\n") });
				} else if (detail === "facts" && pinCount > 0) {
					facts.push({ label: "Pinned refs", value: String(pinCount) });
				}
				// The title, the difference and the Enter choice stay pinned while the
				// facts scroll, so the key that previews is never scrolled away.
				return {
					head: [
						titleRow(theme, `Snapshot #${record.n}`, width, { meta: `${dateLocal(record.at)} ${clockLocal(record.at)}` }),
						...chipRows(theme, [differenceChip(record.n, counts), chip(theme, what, "muted")], width),
						...(turnInFlight()
							? []
							: choiceRows(
									theme,
									[
										{
											key: "Enter",
											verb: "preview rewind",
											consequence: "shows what restoring this snapshot would change; nothing is written until you confirm",
											tone: "action",
										},
									],
									width,
								)),
					],
					rest: facts.length > 0 ? ["", ...factRows(theme, facts, width, FACT_OPTIONS)] : [],
				};
			}),
		};
	});
}

export interface OpenRewindListOptions {
	records: ReadonlyArray<WorkspaceSnapshotRecord>;
	/** With no records: the session this one was forked from, which holds the snapshots from before the fork. */
	original?: string;
	/** A turn may still change these files, so the list reads but offers no restore while it runs. */
	turnInFlight?: () => string | false;
	onSelect: (n: number) => void;
	onClose: () => void;
}

export interface RewindListHandle extends ListOverlayHandle {
	setCounts(counts: RewindCounts): void;
}

export function openRewindListOverlay(tui: TUI, options: OpenRewindListOptions): RewindListHandle {
	const turnInFlight = options.turnInFlight ?? ((): false => false);
	const handle = openListOverlay(tui, {
		markerId: "rewind",
		size: "half",
		title: "Rewind workspace files",
		items: rewindListItems(options.records, "pending", turnInFlight),
		layout: "split",
		unit: "snapshots",
		emptyMessage: options.original === undefined ? REWIND_EMPTY : forkEmpty(options.original),
		hints: () => (turnInFlight() ? [] : [{ key: "Enter", verb: "preview rewind", short: "preview", critical: true }]),
		leadWithHints: true,
		status: (width) => {
			const inFlight = turnInFlight();
			if (!inFlight || options.records.length === 0) return undefined;
			const text = `${GLYPH.warn} ${rewindRefusal(inFlight)}`;
			const fitted = visibleWidth(text) <= width ? text : `${GLYPH.warn} ${inFlight}, so nothing restores now.`;
			return pancodeTheme().fg("warning", truncateToWidth(fitted, width, GLYPH.ellipsis));
		},
		onSelect: (item) => options.onSelect(Number(item.id)),
		onClose: options.onClose,
	});
	return Object.assign(handle, {
		setCounts(counts: RewindCounts): void {
			handle.setItems(rewindListItems(options.records, counts, turnInFlight));
		},
	});
}

function resetsHead(plan: RewindPlan): boolean {
	return plan.refs.some((ref) => ref.resetsWithRewind === true);
}

function rewindRisk(plan: RewindPlan): IslandRisk {
	if (resetsHead(plan)) return "error";
	return plan.restore.length + plan.remove.length > 0 ? "warning" : "info";
}

function rewindVerdictText(record: WorkspaceSnapshotRecord, plan: RewindPlan): string {
	const r = plan.restore.length;
	const rm = plan.remove.length;
	const headResets = resetsHead(plan);
	if (r + rm === 0 && !headResets)
		return `Snapshot #${record.n}: 0 to restore, 0 to remove${plan.kept.some((kept) => kept.gone) ? "" : " (already matches)"}.`;
	return `Rewind to snapshot #${record.n}: restore ${r}, remove ${rm}${headResets ? ", reset HEAD and index" : ""}.`;
}

/**
 * What stays in place around the evidence: the verdict with its risk tag, the warnings, the snapshot's reason and time
 * and the promise of a pre-rewind snapshot above it, the buttons below.
 */
function rewindIslandEdges(
	rawRecord: WorkspaceSnapshotRecord,
	plan: RewindPlan,
	writers: string,
	width: number,
): { verdict: string[]; buttons: string[] } {
	const theme = pancodeTheme();
	const record = displaySafe(rawRecord);
	const inner = Math.max(8, Math.floor(width));
	const risk = rewindRisk(plan);
	const headResets = resetsHead(plan);
	const actionable = plan.restore.length + plan.remove.length > 0 || headResets;
	const gone = plan.kept.filter((kept) => kept.gone).map((kept) => kept.path);

	const when = `${dateLocal(record.at)} ${clockLocal(record.at)} ${GLYPH.sep} ${snapshotWhat(record)}`;
	const promise = !actionable
		? `${gone.length > 0 ? "Everything else" : "The workspace"} already matches this snapshot. Nothing would change.`
		: headResets
			? "A pre-rewind snapshot is taken first: rewinding to it restores files only and lists the git reset command for HEAD."
			: "A pre-rewind snapshot is taken first, so /rewind can undo this.";
	const warned = (line: string): string[] => (line ? wrapTextWithAnsi(theme.fg("warning", line), inner) : []);
	const verdict = [
		...islandVerdict(theme, theme.style("heading", rewindVerdictText(record, plan), { bold: true }), risk, inner),
		...warned(namesLine("Gone and not in this snapshot, so their files do not come back", gone)),
		...(actionable ? warned(writers) : []),
		...warned(
			namesLine("Changed by you or another program while no tool ran; the pre-rewind snapshot keeps them", plan.outside),
		),
		...wrapTextWithAnsi(theme.fg("annotation", when), inner),
		...wrapTextWithAnsi(theme.fg("info", promise), inner),
	];
	const entries = [
		...(actionable ? [{ label: ["Restore", "Restore"] as const, key: "Enter" }] : []),
		{ label: ["Back to snapshots", "Back"] as const, key: "Esc" },
	];
	return { verdict, buttons: islandButtons(theme, entries, risk, [], inner) };
}

/** What scrolls: every path the rewind touches or leaves, the pinned refs with their commands, and the guarantees. */
function rewindEvidence(rawPlan: RewindPlan, width: number): string[] {
	const theme = pancodeTheme();
	const plan = displaySafe(rawPlan);
	const inner = Math.max(8, Math.floor(width));
	const headResets = resetsHead(plan);
	const outside = new Set(plan.outside);
	const body: string[] = [];
	const pushWrapped = (token: Parameters<typeof theme.fg>[0], text: string): void => {
		body.push(...wrapTextWithAnsi(theme.fg(token, text), inner));
	};
	const group = (heading: string, paths: ReadonlyArray<string>): void => {
		if (paths.length === 0) return;
		body.push(sectionRule(theme, inner, heading, { meta: String(paths.length) }));
		const [first, rest] = [paths.filter((rel) => outside.has(rel)), paths.filter((rel) => !outside.has(rel))];
		for (const rel of first) pushWrapped("warning", `${GLYPH.warn} ${rel}`);
		for (const rel of rest) pushWrapped("menuDescription", `  ${rel}`);
	};
	group("Restore", plan.restore);
	group("Remove", plan.remove);
	group(
		"Left alone",
		plan.kept.map((kept) => `${kept.path}: ${kept.why}`),
	);
	if (plan.refs.length > 0) {
		body.push(sectionRule(theme, inner, "Pinned refs", { meta: String(plan.refs.length) }));
		for (const ref of plan.refs) {
			const autoReset = ref.resetsWithRewind === true;
			pushWrapped(
				"menuDescription",
				`  ${pinLabel(ref.pin)} ${GLYPH.sep} ${REF_STATE_LABEL[ref.state]}${autoReset ? " (resets with rewind)" : ""}`,
			);
			if (ref.recover !== null && !autoReset)
				body.push(...commandBlock(theme, ref.recover, Math.max(4, inner - 2)).map((line) => `  ${line}`));
		}
	}
	body.push(sectionRule(theme, inner, "Never touched"));
	pushWrapped(
		"annotation",
		headResets
			? "Gitignored files are never touched. HEAD and your Git index reset to the pinned commit before the land."
			: "Gitignored files are never touched. Your Git index, HEAD and branches do not change.",
	);
	if (plan.refs.some((ref) => ref.recover !== null && ref.resetsWithRewind !== true)) {
		pushWrapped(
			"annotation",
			headResets
				? "Run the commands shown to bring back any other moved or deleted ref."
				: "A rewind restores files only. Run the commands shown to bring back a moved or deleted ref.",
		);
	}
	return body;
}

export interface OpenRewindConfirmOptions {
	record: WorkspaceSnapshotRecord;
	plan: RewindPlan;
	/** What runs now and can overwrite the restored files, each by name; read again for every frame and at Enter. */
	stillWriting: () => string[];
	/** Enter: restore. Never called when the plan changes nothing. */
	onConfirm: () => void;
	/** Esc: nothing is written. */
	onCancel: () => void;
}

/** The names a pinned line shows before it counts the rest, so the buttons stay on a small screen. */
const NAMES_SHOWN = 3;

function namesLine(what: string, names: ReadonlyArray<string>): string {
	if (names.length === 0) return "";
	const more = names.length > NAMES_SHOWN ? ` and ${names.length - NAMES_SHOWN} more` : "";
	return displaySafe(`${GLYPH.warn} ${what}: ${names.slice(0, NAMES_SHOWN).join(", ")}${more}.`);
}

const writersLine = (writers: ReadonlyArray<string>): string =>
	namesLine("Still running, can overwrite the restored files", writers);

class RewindConfirmBody implements Component, RowBudgetedBody {
	private rows = 0;
	private writers = "";
	private readonly window: IslandWindow = { scroll: 0, maxScroll: 0, pageRows: 1, buttonsShown: true };
	/** Kept between frames: a rewind can touch thousands of paths. */
	private readonly evidence = createCachedBody((width) => rewindEvidence(this.plan, width));

	constructor(
		private readonly record: WorkspaceSnapshotRecord,
		private readonly plan: RewindPlan,
		private readonly stillWriting: () => string[],
	) {}

	/** Whether the last frame names what runs now: a writer can start between that frame and the Enter that reads it. */
	writersShown(): boolean {
		return this.writers === writersLine(this.stillWriting());
	}

	setBodyRows(rows: number): void {
		this.rows = Math.max(0, Math.floor(rows));
	}

	/** Whether `data` is a scroll key. A page is what the window shows, so paging skips no path. */
	scroll(data: string): boolean {
		const { pageRows, maxScroll } = this.window;
		const steps = { up: -1, down: 1, pageUp: -pageRows, pageDown: pageRows, first: -maxScroll, last: maxScroll };
		const step = steps[pageVerb(data) as keyof typeof steps];
		if (step === undefined) return false;
		this.window.scroll = Math.max(0, Math.min(this.window.scroll + step, maxScroll));
		return true;
	}

	buttonsShown(): boolean {
		return this.window.buttonsShown;
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		this.writers = writersLine(this.stillWriting());
		const edges = rewindIslandEdges(this.record, this.plan, this.writers, width);
		return islandFace(theme, { ...edges, body: this.evidence.render(width) }, width, this.rows, this.window);
	}

	invalidate(): void {
		this.evidence.invalidate();
	}
}

export function openRewindConfirmOverlay(tui: TUI, options: OpenRewindConfirmOptions): OverlayHandle {
	const body = new RewindConfirmBody(options.record, options.plan, options.stillWriting);
	const actionable = options.plan.restore.length + options.plan.remove.length > 0 || resetsHead(options.plan);
	let settled = false;
	const focus = new FocusBox(body, {
		x: 0,
		onInput: (data: string): void => {
			if (settled || isKeyRelease(data)) return;
			if (body.scroll(data)) {
				tui.requestRender();
				return;
			}
			if (matchesKey(data, "enter") && actionable && body.buttonsShown()) {
				if (!body.writersShown()) {
					tui.requestRender();
					return;
				}
				settled = true;
				options.onConfirm();
				return;
			}
			if (matchesKey(data, "escape")) {
				settled = true;
				options.onCancel();
			}
		},
	});
	const scrolledHint = buildResponsiveHint([{ key: GLYPH.upDown, verb: "scroll" }], {
		key: "Esc",
		verb: "back to snapshots",
		short: "back",
	});
	return showPancodeOverlayFrame(tui, focus, {
		markerId: "rewind-confirm",
		card: true,
		title: `Rewind to snapshot #${options.record.n}`,
		...(actionable
			? {
					awaitingInput: true,
					tone: "decisionCue" as const,
					asks: () => ({
						who: `Rewind to snapshot #${options.record.n}`,
						wants: "",
						brief: "",
						keys: decisionKeys(body.buttonsShown() ? "restore" : null, "back"),
					}),
				}
			: {}),
		footerHint: (innerWidth) => (body.buttonsShown() ? "" : scrolledHint(innerWidth)),
	});
}

/** One notice line for a finished rewind. */
export function formatRewindOutcome(outcome: RewindOutcome): {
	level: "success" | "warning" | "error";
	text: string;
} {
	if (outcome.kind === "unavailable") return { level: "error", text: `/rewind: ${outcome.reason}` };
	if (outcome.kind === "failed")
		return {
			level: "error",
			text: `/rewind failed: ${outcome.reason}. Snapshot #${outcome.preRewind.n} holds the files from before the rewind.`,
		};
	const { failed } = outcome;
	const kept = outcome.kept.filter((entry) => !entry.gone);
	const named = failed.slice(0, DETAIL_LIST_SHOWN).map((entry) => `${entry.path}: ${entry.why}`);
	if (failed.length > named.length) named.push(`and ${failed.length - named.length} more`);
	const recover = outcome.refs.flatMap((ref) => (ref.recover !== null ? [`  ${ref.recover}`] : []));
	const refs =
		recover.length > 0
			? `\nRefs pinned by snapshot #${outcome.n} have moved or are gone. Run these to bring them back:\n${recover.join("\n")}`
			: "";
	return {
		level: failed.length > 0 || recover.length > 0 ? "warning" : "success",
		text: `Rewound ${failed.length > 0 ? "only some " : ""}files to snapshot #${outcome.n}: restored ${outcome.restored.length}, removed ${outcome.removed.length}${kept.length > 0 ? `, left ${kept.length} alone` : ""}${failed.length > 0 ? `, failed on ${failed.length}, which may be cut short or missing now (${named.join("; ")})` : ""}. Snapshot #${outcome.preRewind.n} holds the files from before the rewind.${refs}`,
	};
}
