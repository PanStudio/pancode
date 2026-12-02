// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `/fleet run <playbook>` approval: the whole plan, before anything dispatches.
 *
 * The operator reads the compiled plan here and decides. Enter accepts and the
 * run starts; Esc cancels and nothing is dispatched, nothing is written, and no
 * ledger row exists. A contract that failed preflight opens the same overlay
 * refused, with its diagnostics and no accept key, so the only way out of a
 * broken plan is to close it.
 *
 * The island pins the verdict, isolation, budget, and choices around the scrollable plan.
 */

import { onPresentationTierChange, type TierPolicy, tierPolicy } from "../../core/presentation-tier.js";
import { renderUsdLimit, renderUsdSpend } from "../../core/telemetry/render.js";
import type { ExecutionPlan, ExecutionPlanStep } from "../../domains/dispatch/execution-plan.js";
import { executionPlanIsolationText, executionPlanStepScope } from "../../domains/dispatch/execution-plan.js";
import type { FleetRunPreview, FleetRunPreviewStep } from "../../domains/dispatch/index.js";
import type { OverlayHandle, TUI } from "../../engine/tui.js";
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import type { IslandButton, IslandWindow } from "../decision-island.js";
import {
	ISLAND_FRAME,
	ISLAND_MAX_WIDTH,
	islandButtons,
	islandFace,
	islandFrame,
	islandVerdict,
	wordCut,
} from "../decision-island.js";
import { buildResponsiveHint, createCachedBody, FocusBox, showPancodeOverlayFrame } from "../overlay-frame.js";
import {
	type Fact,
	factRows,
	formatConnectionLabel,
	GLYPH,
	padAnsi,
	pancodeTheme,
	type Tone,
	toneRole,
} from "../theme/index.js";
import { scrollJump } from "./confirm-once.js";

const FLEET_RUN_APPROVAL_OVERLAY_TITLE = "Fleet run approval";

const FLEET_RUN_APPROVAL_MIN_WIDTH = 48;
const FLEET_RUN_APPROVAL_MAX_WIDTH = 110;
/** Rows of plan shown at once when the frame has not said how many it has. */
const FLEET_RUN_APPROVAL_VISIBLE_ROWS = 22;
/**
 * A preview budget under this many rows cannot hold a step and the position row that says how many more there are,
 * so the verdict's step count stands for the list (compact's budget is 2).
 */
const STEP_LIST_MIN_PREVIEW_ROWS = 3;

function fleetRunApprovalOverlayWidth(columns: number): number {
	return Math.max(FLEET_RUN_APPROVAL_MIN_WIDTH, Math.min(FLEET_RUN_APPROVAL_MAX_WIDTH, columns - 4));
}

/** What the overlay renders: an accepted-shaped plan or the reasons there is none. */
export type FleetRunApprovalSubject =
	| { ok: true; preview: FleetRunPreview }
	| { ok: false; name: string; diagnostics: ReadonlyArray<string> };

export interface OpenFleetRunApprovalOverlayOptions {
	subject: FleetRunApprovalSubject;
	/** Live terminal width, so the box tracks the window it opened in. */
	columns: number;
	/** Enter: dispatch this exact plan. Never called for a failed preflight. */
	onAccept: () => void;
	/** Esc: nothing is dispatched and nothing is written. */
	onCancel: () => void;
}

const sep = (): string => ` ${GLYPH.sep} `;

/** The declared boundary as one phrase: an empty allowlist is a claim, not an absence. */
function formatWriteBoundary(writes: ReadonlyArray<string> | undefined): string {
	if (writes === undefined) return "writes unenforced";
	if (writes.length === 0) return "writes nothing";
	return `writes ${writes.join(", ")}`;
}

/** An argv as a shell would show it: bare words bare, anything else quoted exactly. */
function formatArgv(argv: ReadonlyArray<string>): string {
	return argv.map((arg) => (/^[\w./:=@%+-]+$/u.test(arg) ? arg : JSON.stringify(arg))).join(" ");
}

/** A step's id with its loop position: `repair 1` when the loop is named after its role. */
function stepLabel(step: FleetRunPreviewStep): string {
	if (step.loop === undefined) return step.stepId;
	return step.loop.loopId === step.loop.role
		? `${step.stepId} (${step.loop.role} ${step.loop.attempt})`
		: `${step.stepId} (${step.loop.loopId} ${step.loop.role} ${step.loop.attempt})`;
}

/** Who runs a step, as one word: the agent, the command, or the prior result a resume replays. */
function stepRunner(step: FleetRunPreviewStep): string {
	if (step.replayed === true) return "replay";
	if (step.kind === "code") return step.commandId ?? "?";
	return step.agentId ?? "?";
}

const UNRESOLVED_ROUTE = "route unresolved";

/** Where an agent step's model call goes, `connection · model`, read before approval on every tier. */
function stepRoute(step: FleetRunPreviewStep, width?: number): string {
	if (step.replayed === true || step.kind === "code") return "";
	if (step.route === undefined) return UNRESOLVED_ROUTE;
	return formatConnectionLabel(step.route.connectionId, step.route.wireModelId, width === undefined ? {} : { width });
}

/** A step's task as one line: the agent's compiled task, the command's argv, or the replay. */
function stepTask(step: FleetRunPreviewStep, planSteps: ReadonlyMap<string, ExecutionPlanStep>): string {
	if (step.replayed === true) return "prior sealed result, not dispatched";
	if (step.kind === "code") return step.argv === undefined ? `command ${step.commandId ?? "?"}` : formatArgv(step.argv);
	const planned = planSteps.get(step.stepId);
	const task = planned?.kind === "agent" ? planned.task : "";
	return task.replace(/\s+/gu, " ").trim();
}

/** Where a step runs and what it may write, the facts detailed adds under its row. */
function stepFacts(step: FleetRunPreviewStep, plan: Pick<ExecutionPlan, "isolation">): Fact[] {
	if (step.replayed === true) return [];
	const scope: Fact = {
		label: "scope",
		value: `${executionPlanStepScope(plan, step.scope)}${sep()}${formatWriteBoundary(step.writes)}`,
		tone: "muted",
	};
	if (step.kind === "code") {
		const gate = step.gate === undefined ? "" : `${sep()}gate path ${step.gate.path}`;
		const where = step.argv === undefined ? `command ${step.commandId ?? "?"}` : formatArgv(step.argv);
		return [{ label: "runs", value: `${where}${gate}`, tone: "muted" }, scope];
	}
	const route =
		step.route === undefined
			? UNRESOLVED_ROUTE
			: formatConnectionLabel(step.route.connectionId, step.route.wireModelId, { abbreviate: false });
	const node = step.route === undefined ? "" : `${sep()}node ${step.route.nodeId}`;
	const declaredRoute =
		step.connection !== undefined
			? `${sep()}connection ${step.connection}`
			: step.profile !== undefined
				? `${sep()}profile ${step.profile}`
				: "";
	const gate =
		step.gate !== undefined
			? `${sep()}gate path ${step.gate.path}${sep()}run ${"commandId" in step.gate ? step.gate.commandId : "?"}${sep()}baseline ${"commandId" in step.gate ? step.gate.commandId : "?"}`
			: "";
	const dynamicPlan =
		step.plan === undefined
			? ""
			: `${sep()}roster ${step.plan.roster.join(", ")}${sep()}maxTasks ${step.plan.maxTasks}${step.plan.proposals ? `${sep()}proposals` : ""}`;
	const expect = step.expect === undefined ? "" : `${sep()}expect ${step.expect}`;
	return [
		{ label: "route", value: `${route}${node}${declaredRoute}${gate}${dynamicPlan}${expect}`, tone: "muted" },
		scope,
	];
}

export function formatBudgetLine(preview: FleetRunPreview): string {
	const playbook =
		preview.budget.playbookUsd === null
			? "playbook declares no ceiling"
			: `playbook ceiling ${renderUsdLimit(preview.budget.playbookUsd)}`;
	const ceiling =
		preview.budget.ceilingUsd === 0
			? "no session ceiling"
			: `${renderUsdLimit(preview.budget.ceilingUsd)} session ceiling`;
	return `budget: admitted under ${ceiling}, ${renderUsdSpend(preview.budget.currentUsd, preview.budget.pricing)} spent, ${playbook}`;
}

/** The budget fact in `formatBudgetLine`'s words, toned by how near the spend is to the session ceiling. */
function budgetFact(preview: FleetRunPreview): Fact {
	const { ceilingUsd, currentUsd } = preview.budget;
	const tone: Tone =
		ceilingUsd <= 0
			? "neutral"
			: currentUsd >= ceilingUsd
				? "error"
				: currentUsd >= ceilingUsd * 0.8
					? "warning"
					: "neutral";
	return { label: "budget", value: formatBudgetLine(preview).slice("budget: ".length), tone };
}

/** The worktree a resumed run continues in: the prior record's, else the prior run's own id. */
function resumedWorktree(preview: FleetRunPreview): string | null {
	if (preview.resume === undefined || preview.plan.isolation !== "worktree") return null;
	return preview.resume.record.worktree ?? preview.resume.record.id;
}

/** Where the run writes, the isolation fact every tier pins. */
function isolationText(preview: FleetRunPreview): string {
	if (preview.plan.isolation !== "worktree") return "every step runs in this checkout";
	if (resumedWorktree(preview) !== null)
		return "every step runs in the task worktree the resumed run kept; this checkout does not change until it lands";
	return executionPlanIsolationText();
}

/**
 * One row per step, `w1  build  coder  copilot · gpt-6-luna  Implement this change…`, cut with an ellipsis and never
 * wider than `width`. The route column is the model each agent step will call, so no tier approves an unseen route.
 */
function stepRows(preview: FleetRunPreview, width: number, policy: TierPolicy): string[] {
	const theme = pancodeTheme();
	const planSteps = new Map((preview.plan.steps ?? []).map((step) => [step.id, step]));
	const entries = preview.waves.flatMap((wave) => wave.steps.map((step) => ({ wave: `w${wave.index + 1}`, step })));
	const widest = (values: ReadonlyArray<string>): number => values.reduce((max, v) => Math.max(max, visibleWidth(v)), 0);
	const waveWidth = widest(entries.map((entry) => entry.wave));
	const idWidth = Math.min(widest(entries.map((entry) => stepLabel(entry.step))), Math.max(6, Math.floor(width / 5)));
	const runnerWidth = Math.min(
		widest(entries.map((entry) => stepRunner(entry.step))),
		Math.max(5, Math.floor(width / 6)),
	);
	const routeWidth = Math.min(
		widest(entries.map((entry) => stepRoute(entry.step))),
		Math.max(10, Math.floor(width / 3)),
	);
	const taskWidth = width - waveWidth - idWidth - runnerWidth - (routeWidth > 0 ? routeWidth + 8 : 6);
	const rows: string[] = [];
	for (const { wave, step } of entries) {
		const route = stepRoute(step, routeWidth);
		const cells = [
			padAnsi(theme.fg("annotation", wave), waveWidth, GLYPH.ellipsis),
			padAnsi(theme.fg(toneRole("neutral"), stepLabel(step)), idWidth, GLYPH.ellipsis),
			padAnsi(theme.fg(toneRole("accent"), stepRunner(step)), runnerWidth, GLYPH.ellipsis),
			...(routeWidth > 0
				? [padAnsi(theme.fg(toneRole(route === UNRESOLVED_ROUTE ? "warning" : "info"), route), routeWidth, GLYPH.ellipsis)]
				: []),
		];
		const task = stepTask(step, planSteps);
		const row =
			taskWidth >= 4 && task.length > 0
				? `${cells.join("  ")}  ${truncateToWidth(theme.fg(toneRole("muted"), task), taskWidth, GLYPH.ellipsis)}`
				: cells.join("  ").trimEnd();
		rows.push(truncateToWidth(row, width, GLYPH.ellipsis));
		if (policy.runSubRows > 0) {
			rows.push(...factRows(theme, stepFacts(step, preview.plan), Math.max(1, width - 4)).map((line) => `    ${line}`));
		}
	}
	return rows;
}

/**
 * The island's rows, and whether its frame is too short to hold the budget and the buttons together, in which case
 * Dispatch cannot answer at this size however the plan is scrolled.
 */
function layoutFleetRunApproval(
	subject: FleetRunApprovalSubject,
	width: number,
	rows: number,
	window: IslandWindow,
): { lines: string[]; cramped: boolean } {
	const theme = pancodeTheme();
	const entries: IslandButton[] = subject.ok
		? [
				{ label: ["Dispatch", "Run"], key: "Enter" },
				{ label: ["Cancel", "Cancel"], key: "Esc" },
			]
		: [{ label: ["Close", "Close"], key: "Esc" }];
	// What each answer does, on one row under the buttons: the longest form that fits, never a block of prose.
	const said = subject.ok
		? [
				`Dispatch starts this plan${sep()}Cancel dispatches nothing, writes nothing`,
				"Cancel dispatches nothing and writes nothing",
				"Cancel writes nothing",
			]
		: ["Close: nothing was dispatched or written"];
	const consequence = said.find((words) => visibleWidth(words) <= width) ?? wordCut(said.at(-1) ?? "", width);
	const buttonRows = [
		...islandButtons(theme, entries, "warning", [], width).rows,
		theme.fg("decisionConsequence", consequence),
	];
	if (!subject.ok) {
		const verdict = islandVerdict(
			theme,
			theme.style("error", `${subject.name}: preflight refused. Nothing will be dispatched.`, { bold: true }),
			null,
			width,
		);
		const body = subject.diagnostics.flatMap((diagnostic) => wrapTextWithAnsi(theme.fg("body", diagnostic), width));
		return { lines: islandFace(theme, { verdict, body, buttons: buttonRows }, width, rows, window), cramped: false };
	}
	const { preview } = subject;
	const policy = tierPolicy();
	// The count is of the steps the waves list, so the verdict and the rows under it agree.
	const steps = preview.waves.reduce((total, wave) => total + wave.steps.length, 0);
	const waves = preview.waves.length;
	const count = `${steps} ${steps === 1 ? "step" : "steps"} in ${waves} ${waves === 1 ? "wave" : "waves"}`;
	const title = `${preview.name}: ${count} admitted${preview.resume === undefined ? "" : " to resume"}.`;
	const verdict = islandVerdict(theme, theme.style("heading", title, { bold: true }), "warning", width);
	const body: string[] = [];
	// Lineage, the resumed worktree, each step's route and boundary and the seal are provenance, read where runs carry
	// their telemetry row (detailed); the other tiers keep the word `resumed` and one row per step.
	const detailed = policy.runSubRows > 0;
	if (detailed && preview.resume !== undefined) {
		const replayed = [...preview.resume.replayed.keys()];
		const from = `${preview.resume.fromRunId} from ${preview.resume.record.cwd ?? "(unknown workspace)"}`;
		const value =
			replayed.length === 0
				? `${from}: no successful prefix to replay; every step runs`
				: `${from}: replays ${replayed.length} step${replayed.length === 1 ? "" : "s"} (${replayed.join(", ")}), runs the rest`;
		const facts: Fact[] = [{ label: "resumes", value, tone: "info" }];
		const worktree = resumedWorktree(preview);
		if (worktree !== null) {
			facts.push({
				label: "worktree",
				value: `continues in task worktree ${worktree}, kept from run ${preview.resume.fromRunId}`,
				tone: "info",
			});
		}
		body.push(...factRows(theme, facts, width));
	}
	// Compact states the count in the verdict; standard and detailed list every step.
	if (policy.decisionPreviewRows >= STEP_LIST_MIN_PREVIEW_ROWS) body.push(...stepRows(preview, width, policy));
	if (detailed) {
		body.push(
			...factRows(
				theme,
				[
					{
						label: "sealed",
						value: `plan ${preview.plan.hash.slice(0, 12)}, approval ${preview.planHash.slice(0, 12)}: recipes, routes, commands, budget and replay cannot change after you approve`,
						tone: "muted",
					},
				],
				width,
			),
		);
	}
	// Where the run writes and what it may spend are pinned with the buttons, so a label never scrolls off without its
	// value and Dispatch is live only while both are on screen.
	const budget = factRows(
		theme,
		[{ label: "isolation", value: isolationText(preview), tone: "info" }, budgetFact(preview)],
		width,
	);
	const buttons = [...budget, ...buttonRows];
	if (rows <= 0 || rows > buttons.length) {
		// The plan reads in a window the tier bounds, as every decision preview does, however tall the frame is.
		const cap = verdict.length + policy.decisionPreviewRows + 1 + buttons.length;
		const bounded = rows > 0 && body.length > policy.decisionPreviewRows ? Math.min(rows, cap) : rows;
		return { lines: islandFace(theme, { verdict, body, buttons }, width, bounded, window), cramped: false };
	}
	// In reading form the action can come into view without its budget. It is not a live default until both fit.
	const dimmed = islandButtons(
		theme,
		entries.map((entry) => (entry.key === "Enter" ? { ...entry, dimmed: true } : entry)),
		"warning",
		[],
		width,
	).rows;
	const lines = islandFace(theme, { verdict, body, buttons: [...budget, ...dimmed] }, width, rows, window);
	window.buttonsShown = false;
	return { lines, cramped: true };
}

/**
 * Render the body at the current tier: the verdict, isolation, budget and
 * choices pinned, the steps windowed between them. Zero rows means the frame
 * has not said how many it has.
 */
export function formatFleetRunApprovalBody(
	subject: FleetRunApprovalSubject,
	width: number,
	scroll: number,
	rows = 0,
): string[] {
	return layoutFleetRunApproval(subject, Math.max(1, Math.floor(width)), rows || FLEET_RUN_APPROVAL_VISIBLE_ROWS, {
		scroll,
		maxScroll: 0,
		pageRows: 1,
		buttonsShown: false,
	}).lines;
}

export function openFleetRunApprovalOverlay(tui: TUI, options: OpenFleetRunApprovalOverlayOptions): OverlayHandle {
	const acceptable = options.subject.ok;
	const window: IslandWindow = { scroll: 0, maxScroll: 0, pageRows: 1, buttonsShown: false };
	let cramped = false;
	let settled = false;
	const body = createCachedBody((width, rows) => {
		const island = Math.min(width, ISLAND_MAX_WIDTH);
		const inner = Math.max(1, island - ISLAND_FRAME);
		const budget = rows > 0 ? Math.max(1, rows - 2) : FLEET_RUN_APPROVAL_VISIBLE_ROWS;
		const layout = layoutFleetRunApproval(options.subject, inner, budget, window);
		cramped = layout.cramped;
		return islandFrame(pancodeTheme(), layout.lines, island, null);
	});
	// The body memoizes on its own revision, so a tier change touches it and the held card redraws on the next frame.
	const unsubscribe = onPresentationTierChange(() => {
		body.touch();
		tui.requestRender();
	});

	const accept = (): void => {
		if (settled || !acceptable || !window.buttonsShown) return;
		settled = true;
		unsubscribe();
		options.onAccept();
	};
	const cancel = (): void => {
		if (settled) return;
		settled = true;
		unsubscribe();
		options.onCancel();
	};
	const scrollTo = (next: number): void => {
		const clamped = Math.max(0, Math.min(window.maxScroll, next));
		if (clamped === window.scroll) return;
		window.scroll = clamped;
		body.touch();
		tui.requestRender();
	};

	const focus = new FocusBox(body, {
		x: 0,
		// Keys are matched by name, never by raw bytes: under the kitty keyboard
		// protocol Esc arrives as CSI 27 u, and a byte comparison against "\x1b"
		// left the overlay unanswerable. Everything unmatched is swallowed.
		onInput: (data: string): void => {
			if (settled || isKeyRelease(data)) return;
			const jump = scrollJump(data, window.scroll, window.maxScroll);
			if (jump !== null) {
				scrollTo(jump);
				return;
			}
			if (matchesKey(data, "up")) {
				scrollTo(window.scroll - 1);
				return;
			}
			if (matchesKey(data, "down")) {
				scrollTo(window.scroll + 1);
				return;
			}
			if (matchesKey(data, "enter")) {
				accept();
				return;
			}
			if (matchesKey(data, "escape")) cancel();
		},
	});

	const esc = { key: "Esc", verb: acceptable ? "cancel" : "close" };
	const scrolledHint = buildResponsiveHint([{ key: GLYPH.upDown, verb: "scroll" }], esc);
	const closeHint = buildResponsiveHint([], esc);
	const handle = showPancodeOverlayFrame(tui, focus, {
		anchor: "center",
		width: fleetRunApprovalOverlayWidth(options.columns),
		markerId: "fleet-run-approval",
		adaptiveHeight: true,
		island: true,
		title: FLEET_RUN_APPROVAL_OVERLAY_TITLE,
		// A plan that can dispatch is a decision, so the rails carry the approval
		// tone. A refused plan has nothing to approve and stays informational.
		...(acceptable ? { approval: true, awaitingInput: true, tone: "decisionCue" as const } : {}),
		// Dispatch waiting is said in words, never left silently inert: scrolling reaches it, or only a taller frame can.
		footerHint: (innerWidth) => {
			if (window.buttonsShown) return "";
			const keys = (cramped ? closeHint : scrolledHint)(innerWidth);
			if (!acceptable) return keys;
			const words = cramped
				? ["too short to dispatch: use a taller terminal", "too short to dispatch", "too short"]
				: ["scroll down to dispatch", "scroll to dispatch"];
			const fits = words.map((why) => `${why}${sep()}${keys}`).find((row) => visibleWidth(row) <= innerWidth - 3);
			return fits ?? keys;
		},
	});

	return {
		...handle,
		hide(): void {
			cancel();
			unsubscribe();
			handle.hide();
		},
	};
}
