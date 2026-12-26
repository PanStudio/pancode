// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { isDeepStrictEqual } from "node:util";
import { GLYPH } from "../../core/glyphs.js";
import { repositoryRoot } from "../../core/project-root.js";
import { shellCommandOnlyReads } from "../../core/read-only-calls.js";
import { readFleetRootRecord } from "../../domains/dispatch/fleet-root-record.js";
import { sessionAncestorIds } from "../../domains/dispatch/ownership.js";
import { listFleetRuns, readLedgerSnapshot } from "../../domains/dispatch/state.js";
import { forkParentSessionId } from "../../domains/session/fork-journal.js";
import {
	createWorkspaceSnapshots,
	type RewindPlan,
	type WorkspaceSnapshots,
	type WriteSpan,
} from "../../domains/workspace-snapshots/index.js";
import type { OverlayHandle } from "../../engine/tui.js";
import { backgroundShellLabel } from "../../tools/background-work.js";
import {
	formatRewindOutcome,
	openRewindConfirmOverlay,
	openRewindListOverlay,
	rewindRefusal,
} from "../overlays/rewind.js";
import type { OverlayGeneralOpenersDeps } from "./types.js";

export function createRewindOpener(
	deps: Pick<
		OverlayGeneralOpenersDeps,
		| "isTurnInFlight"
		| "notify"
		| "transitions"
		| "tui"
		| "closeOverlay"
		| "dismissNotification"
		| "getSlashNotice"
		| "refreshFooter"
		| "requestRender"
		| "getSessionId"
		| "getSessionMeta"
		| "stateDir"
		| "dispatch"
		| "backgroundWork"
		| "jobs"
	>,
): () => void {
	/** What still runs and can write in this work tree. A task worktree has its own root, also under `.pancode/`. */
	const stillWriting = (): string[] => {
		const root = repositoryRoot(process.cwd());
		const here = (folder: string): boolean => repositoryRoot(folder) === root;
		const shells = deps.backgroundWork?.list() ?? [];
		return [
			...shells
				.filter((shell) => shell.state === "running" && !shellCommandOnlyReads(shell.command) && here(shell.cwd ?? "."))
				.map((shell) => `${backgroundShellLabel(shell.command)} (${shell.id})`),
			...deps.dispatch
				.snapshot()
				.running.filter((run) => run.writesIn !== undefined && here(run.writesIn))
				.map((run) => `worker ${run.agentId} (${run.runId})`),
		];
	};

	const ancestorsOf = (sessionId: string): string[] =>
		sessionAncestorIds(sessionId, deps.getSessionMeta()?.parentSessionId, (id) => forkParentSessionId(deps.stateDir, id));

	/** When the runs, playbooks and loop commands of the session, or of one it was forked from, may have written files. */
	const ranBesideTheTurns = (sessionId: string): WriteSpan[] => {
		const own = new Set<string | null | undefined>([sessionId, ...ancestorsOf(sessionId)]);
		type Time = string | number | null | undefined;
		const span = (from: Time, to: Time): WriteSpan => ({
			from: new Date(from ?? 0).getTime(),
			to: to == null ? Number.POSITIVE_INFINITY : new Date(to).getTime(),
		});
		const runs = readLedgerSnapshot(null, deps.stateDir).runs.filter((run) => own.has(run.sessionId));
		const playbooks = listFleetRuns().flatMap(({ id }) => readFleetRootRecord(id) ?? []);
		const loops = (deps.jobs?.list() ?? []).filter(
			(job) => own.has(job.owner.sessionId) && job.spec.runner.kind === "command",
		);
		return [
			...runs.map((run) => span(run.startedAt, run.endedAt)),
			...playbooks.filter((root) => own.has(root.session)).map((root) => span(root.startedAt, root.sealedAt)),
			...loops.flatMap(({ createdAt, settled, history, active }) => [
				// A loop keeps its last runs only; before those it may have written at any time.
				...(settled > history.length ? [span(createdAt, history[0]?.startedAt)] : []),
				...[...history, ...(active ? [active] : [])].map((once) => span(once.startedAt ?? once.scheduledAt, once.endedAt)),
			]),
		];
	};

	/** Files are only written while no turn runs: a turn in flight is about to change them again. */
	const turnBlocksRewind = (): boolean => {
		const inFlight = deps.isTurnInFlight?.();
		if (!inFlight) return false;
		deps.notify("warning", rewindRefusal(inFlight), "rewind:turn");
		return true;
	};

	const restoreFiles = (snapshots: WorkspaceSnapshots, n: number): void => {
		deps.closeOverlay();
		if (turnBlocksRewind()) return;
		deps.notify("info", `restoring files from snapshot #${n}${GLYPH.ellipsis}`, "rewind:outcome");
		void snapshots.restore(n).then(
			(outcome) => {
				// A restore changes the work tree, so the record goes in the transcript;
				// a footer notice can sit behind another one and then scroll away for good.
				deps.dismissNotification?.("rewind:outcome");
				const notice = formatRewindOutcome(outcome);
				const transcript = deps.getSlashNotice?.();
				if (transcript)
					transcript(notice.level === "warning" ? "warn" : notice.level === "error" ? "error" : "info", notice.text);
				else deps.notify(notice.level, notice.text, "rewind:outcome");
				deps.refreshFooter();
				deps.requestRender();
			},
			(error: unknown) => {
				deps.dismissNotification?.("rewind:outcome");
				const message = `/rewind: ${error instanceof Error ? error.message : String(error)}`;
				const transcript = deps.getSlashNotice?.();
				if (transcript) transcript("error", message);
				else deps.notify("error", message, "rewind:outcome");
				deps.refreshFooter();
				deps.requestRender();
			},
		);
	};

	let rewindPreviewing = false;
	/** `seen` is the plan on screen at Enter: carried out if it still stands, and shown once more if a file changed since. */
	const previewRewind = (snapshots: WorkspaceSnapshots, n: number, from: OverlayHandle, seen?: RewindPlan): void => {
		// The list's status row says why while a turn runs and its rail offers no Enter; a footer notice would outlive the turn.
		const record = deps.isTurnInFlight?.() ? undefined : snapshots.list().find((candidate) => candidate.n === n);
		if (record === undefined && seen !== undefined) restoreFiles(snapshots, n);
		if (record === undefined || rewindPreviewing) return;
		rewindPreviewing = true;
		void snapshots
			.preview(n, ranBesideTheTurns(snapshots.sessionId))
			.then(
				(preview) => {
					if (deps.transitions.handle !== from) return;
					if (seen !== undefined && (preview.kind !== "plan" || isDeepStrictEqual(preview.plan, seen))) {
						restoreFiles(snapshots, n);
						return;
					}
					if (preview.kind === "unavailable") {
						deps.notify("error", `/rewind: ${preview.reason}`, "rewind:preview");
						return;
					}
					from.hide();
					const confirm = openRewindConfirmOverlay(deps.tui, {
						record,
						plan: preview.plan,
						stillWriting,
						// The preview is a layer over the snapshot list, so Esc goes back to the list with nothing changed.
						onCancel: () => {
							deps.closeOverlay();
							openRewind();
						},
						// A file saved while the preview was open is not named in it yet. One look again: a program that keeps
						// making files would move every plan.
						onConfirm: () =>
							seen === undefined ? previewRewind(snapshots, n, confirm, preview.plan) : restoreFiles(snapshots, n),
					});
					deps.transitions.handle = confirm;
					deps.requestRender();
				},
				(error: unknown) => {
					deps.notify("error", `/rewind: ${error instanceof Error ? error.message : String(error)}`, "rewind:preview");
					deps.requestRender();
				},
			)
			.finally(() => {
				rewindPreviewing = false;
			});
	};

	const openRewind = (): void => {
		if (deps.transitions.state !== "closed") return;
		const sessionId = deps.getSessionId?.() ?? null;
		if (sessionId === null) {
			deps.notify("warning", "/rewind needs an open session.", "rewind:no-session");
			return;
		}
		// A refusal from an earlier attempt would sit on the footer of the very list it said could not open.
		deps.dismissNotification?.("rewind:no-session");
		deps.dismissNotification?.("rewind:turn");
		const snapshotsOf = (id: string): WorkspaceSnapshots =>
			createWorkspaceSnapshots({ stateDir: deps.stateDir, sessionId: id, cwd: process.cwd() });
		const snapshots = snapshotsOf(sessionId);
		const records = snapshots.list();
		// A fork starts with no snapshots of its own; the nearest ancestor that has some can still rewind to them.
		const original =
			records.length > 0 ? undefined : ancestorsOf(sessionId).find((id) => snapshotsOf(id).list().length > 0);
		deps.transitions.state = "rewind";
		const list = openRewindListOverlay(deps.tui, {
			records,
			...(original !== undefined ? { original } : {}),
			turnInFlight: () => deps.isTurnInFlight?.() ?? false,
			onSelect: (n) => previewRewind(snapshots, n, list),
			onClose: deps.closeOverlay,
		});
		deps.transitions.handle = list;
		if (records.length > 0) {
			void snapshots.differences().then(
				(counts) => {
					if (deps.transitions.handle === list) list.setCounts(counts);
				},
				(error: unknown) => {
					if (deps.transitions.handle === list) {
						list.setCounts({
							kind: "unavailable",
							reason: error instanceof Error ? error.message : String(error),
						});
					}
				},
			);
		}
		deps.requestRender();
	};

	return openRewind;
}
