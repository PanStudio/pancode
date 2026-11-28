// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { HubImportPlan } from "../../domains/interop/index.js";
import { applyHubImport, planHubImport, releaseHubImport } from "../../domains/interop/index.js";
import type { HubActionPlan, HubOperation } from "../../domains/resources/index.js";
import { hubImportOutcome, hubRefreshTouch } from "../../domains/resources/index.js";
import { stripTerminalSequences, type TUI } from "../../engine/tui.js";
import type { NoticeLevel } from "../command-output.js";
import { fitUnits, keyCap, pancodeTheme } from "../theme/index.js";
import type { HubActionPort } from "./hub-actions.js";
import { type HubRowSet, type HubRowSubject, type HubView, hubRowActions } from "./hub-model.js";
import { hubOutcomeHeadline, hubRefreshSummary, openHubImportOverlay, openHubReviewOverlay } from "./hub-review.js";
import { refWords } from "./hub-words.js";
import { type ListOverlayHandle, openListOverlay } from "./list-overlay.js";
import type { ListOverlayItem } from "./list-overlay-model.js";

export interface HubModalFlowsContext {
	tui: TUI;
	cwd: string;
	view: HubView;
	lifecycle: HubActionPort;
	notice: (level: NoticeLevel, text: string) => void;
	columns: () => number;
	openReview?: typeof openHubReviewOverlay;
	openImportReview?: typeof openHubImportOverlay;
	openList?: typeof openListOverlay;
	planImport?: typeof planHubImport;
	applyImport?: typeof applyHubImport;
	isClosed: () => boolean;
	getHandle: () => ListOverlayHandle;
	getRowSet: () => HubRowSet;
	selected: (item: ListOverlayItem | undefined) => HubRowSubject | undefined;
	redraw: (keepSelection?: string) => void;
}

export interface HubModalFlows {
	manage: (operation: HubOperation, item: ListOverlayItem | undefined) => void;
	importSource: (source: string) => boolean;
	openNotices: () => void;
	clearPendingRequirements: () => void;
	releaseChild: () => void;
}

/** The typed reference a management key sends to the lifecycle, or why it cannot. */
function requestRefFor(subject: HubRowSubject): { ref: string; reason?: string } {
	if (subject.kind === "package" || subject.kind === "hint") return { ref: subject.record.ref };
	if (subject.kind === "copy") return { ref: subject.copy.ref };
	if (subject.kind === "member") return { ref: subject.owner.ref };
	if (subject.kind === "component")
		return subject.resource.owner
			? { ref: subject.resource.owner.ref }
			: {
					ref: "",
					reason:
						subject.resource.source.class === "core"
							? `${subject.resource.name} is a core component and has no pack to manage.`
							: `${subject.resource.name} was found directly in a resource root, so there is no pack to manage.`,
				};
	return { ref: "", reason: "This row is a notice, not a pack." };
}

export function createHubModalFlows(ctx: HubModalFlowsContext): HubModalFlows {
	const openReview = ctx.openReview ?? openHubReviewOverlay;
	let busy = false;
	/**
	 * The review on screen and how to abandon it.
	 *
	 * A browser that closes while a plan is open would otherwise leave a staged
	 * source on disk and a modal with nothing routing keys to it. Holding the
	 * child here is what lets `hide()` release the one and close the other.
	 */
	let child: { hide: () => void; release: () => void } | null = null;
	/** The row whose install was refused for missing requirements; a second `i` includes them. */
	let pendingWithRequirements: string | null = null;

	/**
	 * Review one managed change and, only if the operator accepts it, apply it.
	 *
	 * Nothing here writes. The plan is built, the browser steps aside so the
	 * review owns the screen, and the two exits are exact: cancel releases the
	 * staged source and writes nothing, and an applied plan comes back with the
	 * outcome the list is then redrawn against.
	 */
	const manage = (operation: HubOperation, item: ListOverlayItem | undefined): void => {
		if (busy) return;
		const subject = ctx.selected(item);
		if (!subject) {
			ctx.notice("warn", "Select a row first; b, s, o and R work without one.");
			return;
		}
		const actions = hubRowActions(subject, ctx.view);
		const allowed: Record<HubOperation, boolean> = {
			install: actions.install,
			update: actions.update,
			enable: actions.enable,
			disable: actions.enable,
			remove: actions.remove,
		};
		const { ref, reason } = requestRefFor(subject);
		if (!ref || !allowed[operation]) {
			const name = stripTerminalSequences(item?.label ?? "This row").replace(/\s*\[[^\]]*\]$/u, "") || "This row";
			const installed = actions.update || actions.remove || actions.enable;
			const fallback =
				operation === "install"
					? installed
						? `${name} is already installed in ${ctx.view.scope} scope; u reviews an update and x a removal.`
						: `${name} cannot be installed from this row.`
					: installed
						? `${name} has nothing to ${operation} in ${ctx.view.scope} scope.`
						: `${name} is not installed in ${ctx.view.scope} scope, so there is nothing to ${operation}.`;
			ctx.notice("warn", reason ?? actions.reasons[0] ?? fallback);
			return;
		}
		const withRequirements = operation === "install" && pendingWithRequirements === ref;
		let plan: HubActionPlan;
		try {
			plan = ctx.lifecycle.plan({
				operation,
				ref,
				scope: ctx.view.scope,
				cwd: ctx.cwd,
				...(withRequirements ? { withRequirements: true } : {}),
			});
		} catch (error) {
			ctx.notice("error", `${refWords(ref)}: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		const missing = plan.steps.flatMap((step) => step.dependencies.missing);
		if (operation === "install" && !plan.applicable && missing.length > 0 && !withRequirements) {
			ctx.lifecycle.release(plan);
			pendingWithRequirements = ref;
			ctx.notice(
				"info",
				`The ${refWords(ref)} needs the ${missing.map(refWords).join(", the ")}, which ${missing.length === 1 ? "is" : "are"} not installed. Press i again to review installing ${missing.length === 1 ? "both" : "them all"}; nothing is written until you confirm.`,
			);
			return;
		}
		pendingWithRequirements = null;
		busy = true;
		const handle = ctx.getHandle();
		const selectionId = item?.id;
		const restore = (): void => {
			busy = false;
			if (ctx.isClosed()) return;
			handle.setHidden(false);
			handle.focus();
		};
		handle.setHidden(true);
		child = { hide: () => review.hide(), release: () => ctx.lifecycle.release(plan) };
		const review = openReview(ctx.tui, {
			plan,
			columns: ctx.columns(),
			commit: (accepted) => ctx.lifecycle.apply(accepted),
			retryRefresh: () => ctx.lifecycle.retryRefresh(ctx.cwd),
			onCancel: () => {
				child = null;
				ctx.lifecycle.release(plan);
				restore();
				ctx.notice("info", `${refWords(ref)}: canceled; nothing was written.`);
				review.hide();
			},
			onDone: (result) => {
				child = null;
				restore();
				const level: NoticeLevel = result.failed > 0 ? "error" : result.committed > 0 ? "success" : "info";
				const next = result.committed > 0 ? hubRefreshSummary(result.refresh) : "";
				const said = result.outcomes.length > 0 ? hubOutcomeHeadline(result) : `${refWords(ref)}: nothing changed`;
				ctx.notice(level, `${said}.${next ? ` ${next}` : ""}`);
				// A partial batch still redraws: the writes that landed are real.
				if (result.committed > 0) ctx.redraw(selectionId);
				review.hide();
			},
		});
	};

	/**
	 * Review the exact source `/hub import` named.
	 *
	 * The source the operator typed is the source that gets planned. Local-agent
	 * discovery is a different way in, reached with `o`, and it never stands in
	 * for a path or URL that was given explicitly.
	 */
	const importSource = (source: string): boolean => {
		if (busy) return true;
		let plan: HubImportPlan;
		try {
			plan = (ctx.planImport ?? planHubImport)(source, { cwd: ctx.cwd, scope: ctx.view.scope });
		} catch (error) {
			ctx.notice("error", `import ${source}: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
		busy = true;
		const handle = ctx.getHandle();
		const restore = (): void => {
			busy = false;
			if (ctx.isClosed()) return;
			handle.setHidden(false);
			handle.focus();
		};
		handle.setHidden(true);
		child = { hide: () => review.hide(), release: () => releaseHubImport(plan) };
		const review = (ctx.openImportReview ?? openHubImportOverlay)(ctx.tui, {
			plan,
			columns: ctx.columns(),
			commit: (accepted) => (ctx.applyImport ?? applyHubImport)(accepted, true),
			outcome: (accepted, result) => {
				const outcome = hubImportOutcome(accepted, result);
				const committed = outcome.status === "committed";
				return {
					planId: accepted.reviewFingerprint,
					dryRun: false,
					outcomes: [outcome],
					committed: committed ? 1 : 0,
					failed: outcome.status === "failed" ? 1 : 0,
					unattempted: outcome.status === "unattempted" ? 1 : 0,
					refresh: committed
						? ctx.lifecycle.retryRefresh(ctx.cwd, hubRefreshTouch([outcome]))
						: { status: "not-applicable", reason: "nothing was imported" },
				};
			},
			retryRefresh: () => ctx.lifecycle.retryRefresh(ctx.cwd),
			onCancel: () => {
				child = null;
				// The staged copy of the vendor tree is released here. Cancel means the
				// reviewed bytes leave no trace, not merely that nothing was installed.
				releaseHubImport(plan);
				restore();
				ctx.notice("info", `Import of ${plan.id ?? source} canceled; nothing was written.`);
				review.hide();
			},
			onDone: (result) => {
				// Apply released the staged source itself, whether it installed or refused.
				child = null;
				restore();
				const next = result.committed > 0 ? hubRefreshSummary(result.refresh) : "";
				ctx.notice(
					result.failed > 0 ? "error" : "success",
					`${result.outcomes.length > 0 ? hubOutcomeHeadline(result) : `Could not import ${source}`}.${next ? ` ${next}` : ""}`,
				);
				if (result.committed > 0) ctx.redraw();
				review.hide();
			},
		});
		return true;
	};

	/** A child keeps the resource browser's cursor, search draft and focus intact. */
	const openNotices = (): void => {
		if (busy) return;
		busy = true;
		const rowSet = ctx.getRowSet();
		const handle = ctx.getHandle();
		const items = rowSet.items.filter((item) => rowSet.subjects.get(item.id)?.kind === "notice");
		const close = (): void => {
			child = null;
			busy = false;
			notices.hide();
			if (ctx.isClosed()) return;
			handle.setHidden(false);
			handle.focus();
		};
		handle.setHidden(true);
		const notices = (ctx.openList ?? openListOverlay)(ctx.tui, {
			markerId: "hub",
			title: "Hub notices",
			items,
			filterable: true,
			explicitSearch: true,
			fullScreen: true,
			layout: "split",
			status: (width) =>
				fitUnits(
					pancodeTheme(),
					"",
					[
						`${keyCap(pancodeTheme(), "n")} ${pancodeTheme().fg("annotation", "back to resources")}`,
						pancodeTheme().fg("fieldValue", `${items.length} ${items.length === 1 ? "notice" : "notices"}`),
					],
					width,
				),
			emptyMessage:
				"No notices in this view. From browse focus, n returns to resources. Esc clears a filter or leaves search focus before returning to the parent browser.",
			globalHints: [{ key: "n", verb: "resources", critical: true }],
			globalActions: { n: close },
			onClose: close,
			closeVerb: { verb: "back to resources", short: "back" },
		});
		child = { hide: () => notices.hide(), release: () => {} };
		notices.toggleDetail();
	};

	return {
		manage,
		importSource,
		openNotices,
		clearPendingRequirements: () => {
			pendingWithRequirements = null;
		},
		releaseChild: () => {
			const pending = child;
			child = null;
			if (pending) {
				pending.release();
				pending.hide();
			}
		},
	};
}
