// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The terminal's `/report` host: it composes the draft, opens the review, and runs the send the operator pressed.
 * Loaded on first use, with the report domain behind it, so a session that never reports pays nothing at boot.
 */

import { editTextExternally, resolveExternalEditor } from "../core/external-editor.js";
import { canOpenBrowser, openBrowser } from "../core/open-browser.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import { formatBundleSummary } from "../domains/report/bundle-flow.js";
import {
	applyReportEdit,
	type BuiltBundle,
	buildBundle,
	composeReportDraft,
	forgetReport,
	type IdentitySettings,
	type LocalIdentity,
	localIdentity,
	observeSessionAsync,
	outboxEntry,
	planReport,
	previewBundle,
	REPORT_DRAFT_SAVED,
	type ReportDraft,
	type ReportDraftSnapshot,
	type ReportOfferPrefill,
	type ReportPlanTransport,
	type ReportSessionFacts,
	type ReportTransport,
	readReportDraft,
	refreshReportStatus,
	rememberIdentity,
	renderBundlePreview,
	reportBundlePath,
	reportDraftsDirectory,
	reportEditTemplate,
	reportRows,
	routeFor,
	runReportSend,
	saveBuiltBundle,
	saveReportDraft,
	sentLine,
	setReplyCheck,
	snapshotReportDraft,
	updateOutbox,
	verifyReportDraftSnapshot,
} from "../domains/report/index.js";
import { detectHostReportTransport } from "../domains/report/plan.js";
import type { TUI } from "../engine/tui.js";
import type { SlashReportRequest } from "../session-control/slash-command-types.js";
import type { OverlayTransitions } from "./overlay-transitions.js";
import { openListOverlay } from "./overlays/list-overlay.js";
import type { ListOverlayItem } from "./overlays/list-overlay-model.js";
import { openReportBatchReviewOverlay, type ReportBatchDone } from "./overlays/report-batch-review.js";
import {
	HOST_REPORT_REVIEW_INPUT_GUARD_MS,
	openReportReviewOverlay,
	type ReportBundleChoice,
	type ReportBundleView,
	type ReportReviewDone,
} from "./overlays/report-review.js";

export interface ReportHostDeps {
	tui: TUI;
	transitions: OverlayTransitions;
	stateDir: string;
	notify(level: NotificationLevel, text: string, key?: string): void;
	terminal?: { columns: number };
	/** Stop and restart the terminal around `$EDITOR`. */
	suspendTerminal?<T>(run: () => T): T;
	session?: () => { id: string; cwd?: string; facts: ReportSessionFacts } | null;
	identitySettings?: () => IdentitySettings;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	findGh?: () => string | null;
	detect?: (env: NodeJS.ProcessEnv) => Promise<ReportTransport>;
	openReview?: typeof openReportReviewOverlay;
	openBatchReview?: typeof openReportBatchReviewOverlay;
	/** The report offer on screen, consumed by a bug report so its draft carries the offer's trigger and fingerprint. */
	takeOffer?: () => ReportOfferPrefill | null;
	/** Flush the live telemetry journals before a bundle reads them. */
	flushTelemetry?: () => Promise<void>;
	/** This process's telemetry scope, shared in a bundle as a live snapshot. */
	telemetryProcess?: () => string | null;
	/** Monotonic clock forwarded to the review overlay's host-opened input guard. */
	now?: () => number;
}

export interface OpenReportOptions {
	/** True when the host auto-opens review so in-flight type-ahead cannot walk review to send. */
	hostOpened?: boolean;
	/** Extra guard for host-triggered review; non-null blocks opening and triggers `onUnavailable`. */
	canOpen?: () => string | null;
	/** Called instead of the slash-command refusal notice when a host-triggered review cannot take the screen. */
	onUnavailable?: (reason: string) => void;
}

export interface ReportHost {
	open(request: SlashReportRequest, options?: OpenReportOptions): void;
	status(): void;
	forget(id: string): void;
}

/** Why `/report` cannot open now, or null when it can. An approval waiting on the operator always wins. */
function refusal(transitions: OverlayTransitions, request?: SlashReportRequest): string | null {
	if (transitions.state === "closed") return null;
	const retry =
		request?.kind === "draft"
			? `/report send ${request.draftId}`
			: request?.kind === "batch"
				? request.draftIds && request.draftIds.length > 0
					? `/report send ${request.draftIds.join(" ")}`
					: "/report send all"
				: "/report again";
	if (transitions.state === "permission-confirm") return `an approval is waiting; answer it, then run ${retry}`;
	return `close the open panel first, then run ${retry}`;
}

/** Short block reason when a host-triggered review yields to an active modal or approval. */
function overlayBlockReason(transitions: OverlayTransitions): string | null {
	if (transitions.state === "closed") return null;
	if (transitions.state === "permission-confirm") return "an approval is waiting";
	if (transitions.state === "ask-user") return "a question is waiting";
	return "another panel is open";
}

function summarizeBatchDone(summary: ReportBatchDone): { level: NotificationLevel; text: string } {
	let sent = 0;
	let stopped = 0;
	let failed = 0;
	const urls: string[] = [];
	for (const item of summary.results) {
		if (item.kind === "error") {
			failed += 1;
		} else if (item.outcome.kind === "stopped") {
			stopped += 1;
		} else if (item.outcome.result.status === "failed") {
			failed += 1;
		} else {
			sent += 1;
			if (
				item.outcome.result.status === "sent" ||
				item.outcome.result.status === "commented" ||
				item.outcome.result.status === "reacted"
			) {
				urls.push(item.outcome.result.url);
			}
		}
	}
	const parts: string[] = [];
	if (sent > 0) parts.push(`sent ${sent}${urls.length > 0 ? ` (${urls.join(", ")})` : ""}`);
	if (stopped > 0) parts.push(`stopped ${stopped}`);
	if (failed > 0) parts.push(`failed ${failed}`);
	if (summary.forgotten.length > 0) parts.push(`forgot ${summary.forgotten.length}`);
	if (summary.kept.length > 0) parts.push(`kept ${summary.kept.length}`);
	if (parts.length === 0) parts.push("nothing sent");
	const level: NotificationLevel =
		failed > 0 ? "warning" : sent > 0 || summary.forgotten.length > 0 ? "success" : "info";
	return { level, text: `report batch: ${parts.join("; ")}` };
}

function resolveHostBatchDrafts(
	stateDir: string,
	draftIds?: ReadonlyArray<string>,
): { drafts: ReportDraft[]; skipped: string[] } {
	const drafts: ReportDraft[] = [];
	const skipped: string[] = [];
	if (draftIds !== undefined && draftIds.length > 0) {
		const seen = new Set<string>();
		for (const id of draftIds) {
			if (seen.has(id)) continue;
			seen.add(id);
			const entry = outboxEntry(stateDir, id);
			if (entry !== null && (entry.state === "sent" || entry.state === "withdrawn" || entry.state === "sending")) {
				skipped.push(`${id} (${entry.state})`);
				continue;
			}
			const saved = readReportDraft(stateDir, id);
			if (saved === null) {
				skipped.push(`${id} (missing)`);
				continue;
			}
			drafts.push(saved);
		}
		return { drafts, skipped };
	}
	for (const row of reportRows(stateDir)) {
		if (row.state !== "draft") continue;
		const saved = readReportDraft(stateDir, row.id);
		if (saved !== null) drafts.push(saved);
	}
	drafts.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { drafts, skipped };
}

function keepDraftInStore(stateDir: string, draft: ReportDraft, title: string): void {
	saveReportDraft(stateDir, draft);
	// A `sending` entry stays so: its last create may have filed, and the next send checks for it first.
	const state = outboxEntry(stateDir, draft.id)?.state === "sending" ? "sending" : "draft";
	updateOutbox(stateDir, draft.id, {
		kind: draft.kind,
		title,
		state,
		...(draft.sessionId !== null ? { sessionId: draft.sessionId } : {}),
	});
}

function openReportStatusOverlay(
	deps: ReportHostDeps,
	env: NodeJS.ProcessEnv,
	findGh: () => Promise<string | null>,
	open: (request: SlashReportRequest) => void,
): void {
	const refused = refusal(deps.transitions);
	if (refused !== null) {
		deps.notify("warning", `report: ${refused}`, "report:refused");
		return;
	}
	let rows = reportRows(deps.stateDir);
	const draftCount = (): number => rows.filter((row) => row.state === "draft").length;
	const items = (): ListOverlayItem[] => {
		const multipleDrafts = draftCount() >= 2;
		return rows.map((row) => ({
			id: row.id,
			label: row.title.length > 0 ? row.title : "(no title yet)",
			meta: row.state,
			detail: () => [
				`kind: ${row.kind}`,
				`state: ${row.state}`,
				...(row.url !== null ? [`url: ${row.url}`] : []),
				`consented to: ${row.consent === "none" ? "the public text only; no bundle" : row.consent}`,
				`credit: ${row.credit ? "yes" : "no"}`,
				...(row.state === "sent" ? [`reply check: ${row.replyCheck ? "on, once a day" : "off"}`] : []),
				...(row.lastSeen !== null ? [`GitHub: ${row.lastSeen}`] : []),
				`id: ${row.id}`,
				...(row.state === "draft"
					? [
							"",
							multipleDrafts
								? "Enter reviews it (send or forget); a reviews and sends all drafts; /report forget <id> deletes it."
								: "Enter reviews it (send or forget); /report forget <id> deletes it.",
						]
					: []),
				...(row.replyCheck ? ["", "r turns the daily reply check off."] : []),
			],
			detailFormat: "rows" as const,
		}));
	};
	deps.transitions.state = "report-status";
	const handle = openListOverlay(deps.tui, {
		markerId: "report-status",
		size: "small",
		title: "Your reports",
		unit: "reports",
		layout: "split",
		emptyMessage: "No reports yet.",
		emptyRemedy: "/report bug <summary> starts one.",
		items: items(),
		hints: (selected) => [
			...(selected?.meta === "draft" ? [{ key: "Enter", verb: "review and send", short: "review", critical: true }] : []),
			...(draftCount() >= 2 ? [{ key: "a", verb: "review and send all drafts", short: "send all" }] : []),
			...(selected !== undefined && rows.find((row) => row.id === selected.id)?.replyCheck
				? [{ key: "r", verb: "stop checking for replies", short: "no replies" }]
				: []),
		],
		actions: {
			a: () => {
				if (draftCount() < 2) return;
				deps.transitions.close();
				open({ kind: "batch" });
			},
			r: (item) => {
				if (!rows.find((row) => row.id === item.id)?.replyCheck) return;
				setReplyCheck(deps.stateDir, item.id, false);
				deps.notify("info", `report: no more reply checks for ${item.id}`, "report:reply-check");
				reread();
			},
		},
		onSelect: (item) => {
			if (item.meta !== "draft") return;
			deps.transitions.close();
			open({ kind: "draft", draftId: item.id });
		},
		onClose: () => deps.transitions.close(),
	});
	deps.transitions.handle = handle;
	// The open list takes the new rows in place, so the cursor stays on the report it was on.
	function reread(): void {
		rows = reportRows(deps.stateDir);
		handle.setItems(items());
	}
	// The operator asked, so this reads GitHub with no further consent; the list then shows what it said.
	void (async () => {
		const gh = await findGh();
		if (gh === null || !rows.some((row) => row.state === "sent")) return;
		await refreshReportStatus(deps.stateDir, { findGh: () => gh, env });
		if (deps.transitions.handle !== handle) return;
		reread();
	})().catch(() => {
		// The stored state is already on screen; a failed read leaves it there.
	});
}

export function createReportHost(deps: ReportHostDeps): ReportHost {
	const env = deps.env ?? process.env;
	const cwd = (): string => deps.session?.()?.cwd ?? deps.cwd ?? process.cwd();
	let opening = false;

	const findGh = async (): Promise<string | null> => {
		if (deps.findGh) return deps.findGh();
		const { resolveProgramBinary } = await import("../lib/programs/index.js");
		return resolveProgramBinary("gh").binaryPath;
	};

	const keepDraft = (draft: ReportDraft, title: string): void => keepDraftInStore(deps.stateDir, draft, title);

	const edit = (draft: ReportDraft): ReportDraft | null => {
		const command = resolveExternalEditor(env);
		if (!command) {
			deps.notify("warning", "report: no external editor configured; set VISUAL or EDITOR", "report:no-editor");
			return null;
		}
		const suspend = deps.suspendTerminal ?? (<T>(run: () => T): T => run());
		const result = suspend(() =>
			editTextExternally(reportEditTemplate(draft), command, ".md", reportDraftsDirectory(deps.stateDir)),
		);
		if (result.ok && result.text !== undefined) return applyReportEdit(draft, result.text);
		if (result.error) deps.notify("warning", `report: ${result.error}`, "report:editor-failed");
		return null;
	};

	const announce = (done: ReportReviewDone): void => {
		if (done.kind === "forgotten") {
			deps.notify("success", `report: ${done.message}`, "report:forgotten");
			return;
		}
		if (done.kind === "error") {
			deps.notify("warning", `report not sent: ${done.message}; ${REPORT_DRAFT_SAVED}`, "report:failed");
			return;
		}
		const outcome = done.outcome;
		if (outcome.kind === "stopped") deps.notify("info", `report: nothing sent; ${REPORT_DRAFT_SAVED}`, "report:stopped");
		else deps.notify(outcome.result.status === "failed" ? "warning" : "success", `report: ${sentLine(outcome.result)}`);
	};

	const announceBatch = (summary: ReportBatchDone): void => {
		const { level, text } = summarizeBatchDone(summary);
		deps.notify(level, text, "report:batch-done");
	};

	const checkBlocked = (request: SlashReportRequest, options?: OpenReportOptions): string | null => {
		if (options?.onUnavailable) return overlayBlockReason(deps.transitions) ?? options.canOpen?.() ?? null;
		return refusal(deps.transitions, request) ?? options?.canOpen?.() ?? null;
	};

	const rejectOpen = (reason: string, options?: OpenReportOptions): void => {
		if (options?.onUnavailable) options.onUnavailable(reason);
		else deps.notify("warning", `report: ${reason}`, "report:refused");
	};

	async function review(composed: ReportDraft, request: SlashReportRequest, options?: OpenReportOptions): Promise<void> {
		opening = true;
		try {
			const isSavedDraft = request.kind === "draft";
			const identity: LocalIdentity = await localIdentity(cwd(), deps.identitySettings?.() ?? {}, { env });
			const draft = rememberIdentity(composed, identity);
			let expectedSnapshot: ReportDraftSnapshot | null = null;
			if (isSavedDraft) {
				if (JSON.stringify(draft) !== JSON.stringify(composed)) saveReportDraft(deps.stateDir, draft);
				expectedSnapshot = snapshotReportDraft(deps.stateDir, draft.id);
			}
			const onDraftChange = (updated: ReportDraft): void => {
				if (expectedSnapshot === null) return;
				const check = verifyReportDraftSnapshot(deps.stateDir, updated.id, expectedSnapshot);
				if (!check.ok) return;
				saveReportDraft(deps.stateDir, updated);
				expectedSnapshot = snapshotReportDraft(deps.stateDir, updated.id);
			};
			const forgetDraft = (current: ReportDraft): { ok: true; message: string } | { ok: false; reason: string } => {
				if (expectedSnapshot === null) return { ok: false, reason: "draft changed since review; reopen review to confirm" };
				return forgetReport(deps.stateDir, current.id, expectedSnapshot);
			};
			// Opened against what is on this machine. Who gh is signed in as is asked only after `s`, the reporter's consent.
			const gh = await findGh();
			let shown: ReportPlanTransport =
				gh !== null ? { kind: "gh", login: null } : canOpenBrowser(env) ? { kind: "browser" } : { kind: "file" };
			let detected: ReportTransport | null = null;
			let detection: Promise<ReportTransport> | null = null;
			const prepare = async (): Promise<boolean> => {
				detection ??= detectHostReportTransport(deps, env, gh);
				const transport = await detection;
				const planned = shown.kind;
				detected = transport;
				shown = transport;
				// gh is not signed in, so the report would go another way than the send step said: show that first.
				return transport.kind === planned;
			};
			// The awaits above leave room for an approval, modal, or typing to arrive first; it keeps the screen.
			const refused = checkBlocked(request, options);
			if (refused !== null) {
				rejectOpen(refused, options);
				return;
			}
			// The attach step's bundle: built by the one bundle builder with the consent the ticks grant, written only on send.
			const bundles = new Map<string, BuiltBundle>();
			const bundle = async (choice: ReportBundleChoice): Promise<ReportBundleView> => {
				const scope = deps.telemetryProcess?.() ?? null;
				const built = await buildBundle(draft, {
					consent: { scopes: choice.dataset ? ["debug", "dataset"] : ["debug"] },
					...(choice.transcript ? { transcript: {} } : {}),
					identity,
					stateDir: deps.stateDir,
					models: choice.anonymizeModels ? "anonymize" : "keep",
					write: false,
					...(deps.flushTelemetry ? { flush: deps.flushTelemetry } : {}),
					...(scope !== null ? { process: scope } : {}),
				});
				bundles.set(built.sha256, built);
				return {
					sha256: built.sha256,
					summary: formatBundleSummary(built, reportBundlePath(deps.stateDir, draft.id)).trimEnd().split("\n"),
					pages: renderBundlePreview(previewBundle(built.bytes)).trimEnd().split("\n"),
				};
			};
			const open = deps.openReview ?? openReportReviewOverlay;
			deps.transitions.state = "report-review";
			const session = open(deps.tui, {
				draft,
				columns: deps.terminal?.columns ?? 80,
				...(options?.hostOpened === true ? { inputGuardMs: HOST_REPORT_REVIEW_INPUT_GUARD_MS } : {}),
				...(deps.now ? { now: deps.now } : {}),
				plan: (current) => planReport(current, { identity, transport: shown, stateDir: deps.stateDir }),
				prepare,
				edit,
				...(isSavedDraft ? { forget: forgetDraft, onDraftChange } : {}),
				...(draft.sessionId !== null ? { bundle } : {}),
				send: (current, plan, choose, choices) => {
					if (detected === null) throw new Error("the send step did not learn how to send");
					if (isSavedDraft) {
						const check =
							expectedSnapshot === null
								? { ok: false as const, reason: "draft changed since review; reopen review to confirm" }
								: verifyReportDraftSnapshot(deps.stateDir, current.id, expectedSnapshot);
						if (!check.ok) throw new Error(check.reason);
					}
					const kept = choices.bundle !== null ? bundles.get(choices.bundle.sha256) : undefined;
					if (choices.bundle !== null && kept === undefined) throw new Error("the attached bundle was not built here");
					if (kept !== undefined) saveBuiltBundle(deps.stateDir, current, kept);
					return runReportSend(current, plan.rendered, {
						stateDir: deps.stateDir,
						identity,
						transport: detected,
						env,
						replyCheck: choices.replyCheck,
						chooseDuplicate: choose,
					});
				},
				onCancel: (current, plan) => {
					deps.transitions.close();
					try {
						if (isSavedDraft) {
							if (expectedSnapshot === null || !verifyReportDraftSnapshot(deps.stateDir, current.id, expectedSnapshot).ok) {
								deps.notify("info", "report review closed; draft already updated on disk.", "report:cancelled");
								return;
							}
						}
						keepDraft(current, plan.rendered.title);
					} catch (error) {
						// The overlay's key handler has no try, so a damaged or newer outbox would end the TUI here.
						const why = error instanceof Error ? error.message : String(error);
						deps.notify("warning", `report: nothing sent; the draft was not fully kept: ${why}`, "report:cancelled");
						return;
					}
					deps.notify("info", `report: nothing sent; ${REPORT_DRAFT_SAVED}`, "report:cancelled");
				},
				onDone: (done) => {
					deps.transitions.close();
					announce(done);
				},
			});
			deps.transitions.handle = session;
		} finally {
			opening = false;
		}
	}

	async function reviewBatch(
		composedDrafts: ReadonlyArray<ReportDraft>,
		request: SlashReportRequest,
		options?: OpenReportOptions,
	): Promise<void> {
		opening = true;
		try {
			const identity: LocalIdentity = await localIdentity(cwd(), deps.identitySettings?.() ?? {}, { env });
			const snapshots = new Map<string, ReportDraftSnapshot>();
			const drafts: ReportDraft[] = [];
			for (const composed of composedDrafts) {
				const remembered = rememberIdentity(composed, identity);
				if (JSON.stringify(remembered) !== JSON.stringify(composed)) saveReportDraft(deps.stateDir, remembered);
				const snapshot = snapshotReportDraft(deps.stateDir, remembered.id);
				if (snapshot !== null) snapshots.set(remembered.id, snapshot);
				drafts.push(remembered);
			}
			const onDraftChange = (updated: ReportDraft): void => {
				const expected = snapshots.get(updated.id);
				if (expected === undefined) return;
				if (!verifyReportDraftSnapshot(deps.stateDir, updated.id, expected).ok) return;
				saveReportDraft(deps.stateDir, updated);
				const next = snapshotReportDraft(deps.stateDir, updated.id);
				if (next !== null) snapshots.set(updated.id, next);
			};
			const forgetDraft = (current: ReportDraft): { ok: true; message: string } | { ok: false; reason: string } => {
				const expected = snapshots.get(current.id);
				if (expected === undefined) return { ok: false, reason: "draft changed since review; reopen review to confirm" };
				const result = forgetReport(deps.stateDir, current.id, expected);
				if (result.ok) snapshots.delete(current.id);
				return result;
			};
			const gh = await findGh();
			let shown: ReportPlanTransport =
				gh !== null ? { kind: "gh", login: null } : canOpenBrowser(env) ? { kind: "browser" } : { kind: "file" };
			let detected: ReportTransport | null = null;
			let detection: Promise<ReportTransport> | null = null;
			const prepare = async (): Promise<boolean> => {
				detection ??= detectHostReportTransport(deps, env, gh);
				const transport = await detection;
				const planned = shown.kind;
				detected = transport;
				shown = transport;
				return transport.kind === planned;
			};
			const refused = checkBlocked(request, options);
			if (refused !== null) {
				rejectOpen(refused, options);
				return;
			}
			const openBatch = deps.openBatchReview ?? openReportBatchReviewOverlay;
			deps.transitions.state = "report-review";
			const session = openBatch(deps.tui, {
				drafts,
				columns: deps.terminal?.columns ?? 80,
				...(options?.hostOpened === true ? { inputGuardMs: HOST_REPORT_REVIEW_INPUT_GUARD_MS } : {}),
				...(deps.now ? { now: deps.now } : {}),
				plan: (current) => planReport(current, { identity, transport: shown, stateDir: deps.stateDir }),
				prepare,
				edit,
				forget: forgetDraft,
				onDraftChange,
				send: (current, plan, choose, choices) => {
					if (detected === null) throw new Error("the send step did not learn how to send");
					const expected = snapshots.get(current.id);
					const check =
						expected === undefined
							? { ok: false as const, reason: "draft changed since review; reopen review to confirm" }
							: verifyReportDraftSnapshot(deps.stateDir, current.id, expected);
					if (!check.ok) throw new Error(check.reason);
					return runReportSend(current, plan.rendered, {
						stateDir: deps.stateDir,
						identity,
						transport: detected,
						env,
						replyCheck: choices.replyCheck,
						chooseDuplicate: choose,
					});
				},
				onCancel: (remaining) => {
					deps.transitions.close();
					let keptCount = 0;
					let changedCount = 0;
					let failedWhy: string | null = null;
					for (const { draft: current, plan } of remaining) {
						try {
							const expected = snapshots.get(current.id);
							if (expected === undefined || !verifyReportDraftSnapshot(deps.stateDir, current.id, expected).ok) {
								changedCount += 1;
								continue;
							}
							keepDraft(current, plan.rendered.title);
							keptCount += 1;
						} catch (error) {
							failedWhy = error instanceof Error ? error.message : String(error);
						}
					}
					if (failedWhy !== null)
						deps.notify("warning", `report: nothing sent; a draft was not fully kept: ${failedWhy}`, "report:cancelled");
					else if (changedCount > 0 && keptCount === 0)
						deps.notify("info", "report review closed; drafts already updated on disk.", "report:cancelled");
					else if (changedCount > 0)
						deps.notify(
							"info",
							`report: nothing sent; kept ${keptCount} draft(s) (${changedCount} already updated on disk).`,
							"report:cancelled",
						);
					else deps.notify("info", `report: nothing sent; ${keptCount} drafts kept; /report status`, "report:cancelled");
				},
				onDone: (summary) => {
					deps.transitions.close();
					announceBatch(summary);
				},
			});
			deps.transitions.handle = session;
		} finally {
			opening = false;
		}
	}

	function start(task: () => Promise<void>, onUnavailable?: (reason: string) => void): void {
		void task().catch((error: unknown) => {
			if (deps.transitions.state === "report-review") deps.transitions.close();
			const message = error instanceof Error ? error.message : String(error);
			if (onUnavailable) onUnavailable(message);
			else deps.notify("error", `report: ${message}`, "report:error");
		});
	}

	function open(request: SlashReportRequest, options?: OpenReportOptions): void {
		const refused = opening ? "a report review is already opening" : checkBlocked(request, options);
		if (refused !== null) {
			rejectOpen(refused, options);
			return;
		}
		if (request.kind === "security") {
			const route = routeFor("security");
			const url = route.name === "security" ? route.url : "";
			const opened = canOpenBrowser(env) && openBrowser(url, env);
			deps.notify(
				"info",
				`Security problems go to a private advisory, not a public issue; only the maintainers see it: ${url}${opened ? " (opened in your browser)" : ""}`,
				"report:security",
			);
			return;
		}
		if (request.kind === "batch") {
			const { drafts, skipped } = resolveHostBatchDrafts(deps.stateDir, request.draftIds);
			if (drafts.length === 0) {
				if (!options?.onUnavailable) {
					const suffix = skipped.length > 0 ? ` (skipped ${skipped.join(", ")})` : "";
					deps.notify("info", `report: no unsent drafts to review${suffix}; /report status lists them`);
				}
				return;
			}
			if (skipped.length > 0 && !options?.onUnavailable) {
				deps.notify("info", `report: skipping ${skipped.join(", ")}`, "report:batch-skipped");
			}
			if (drafts.length === 1) {
				const only = drafts[0];
				if (only !== undefined) {
					start(() => review(only, { kind: "draft", draftId: only.id }, options), options?.onUnavailable);
				}
				return;
			}
			start(() => reviewBatch(drafts, request, options), options?.onUnavailable);
			return;
		}
		if (request.kind === "draft") {
			const entry = outboxEntry(deps.stateDir, request.draftId);
			if (entry !== null && (entry.state === "sent" || entry.state === "withdrawn")) {
				if (!options?.onUnavailable)
					deps.notify("info", `report: ${request.draftId} is already ${entry.state}${entry.url ? `: ${entry.url}` : ""}`);
				return;
			}
			const saved = readReportDraft(deps.stateDir, request.draftId);
			if (saved === null) {
				if (!options?.onUnavailable)
					deps.notify("warning", `report: no saved draft ${request.draftId}; /report status lists them`);
				return;
			}
			start(() => review(saved, request, options), options?.onUnavailable);
			return;
		}
		const current = deps.session?.() ?? null;
		const kind = request.kind;
		const summary = request.summary;
		const offer = kind === "bug" ? (deps.takeOffer?.() ?? null) : null;
		start(async () => {
			const draft = composeReportDraft({
				kind,
				surface: "tui",
				...(offer !== null ? { offer } : {}),
				...(summary !== undefined ? { title: summary } : {}),
				session:
					current === null
						? null
						: {
								id: current.id,
								observations: await observeSessionAsync(deps.stateDir, current.id),
								facts: current.facts,
							},
			});
			await review(draft, request, options);
		}, options?.onUnavailable);
	}

	function status(): void {
		openReportStatusOverlay(deps, env, findGh, open);
	}

	function forget(id: string): void {
		const result = forgetReport(deps.stateDir, id);
		if (result.ok) deps.notify("success", `report: ${result.message}`);
		else
			deps.notify(
				"warning",
				`report: ${result.reason}${result.reason.startsWith("no report") ? "; /report status lists them" : ""}`,
			);
	}

	return { open, status, forget };
}
