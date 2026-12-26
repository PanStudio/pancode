// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { GLYPH } from "../../core/glyphs.js";
import { repositoryRoot } from "../../core/project-root.js";
import { shellCommandOnlyReads } from "../../core/read-only-calls.js";
import { createWorkspaceSnapshots, type WorkspaceSnapshots } from "../../domains/workspace-snapshots/index.js";
import { backgroundShellLabel } from "../../tools/background-work.js";
import {
	formatRewindOutcome,
	openRewindConfirmOverlay,
	openRewindListOverlay,
	type RewindListHandle,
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
		| "stateDir"
		| "dispatch"
		| "backgroundWork"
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

	/** Files are only written while no turn runs: a turn in flight is about to change them again. */
	const turnBlocksRewind = (): boolean => {
		const inFlight = deps.isTurnInFlight?.();
		if (!inFlight) return false;
		deps.notify("warning", rewindRefusal(inFlight), "rewind:turn");
		return true;
	};

	let rewindPreviewing = false;
	const previewRewind = (snapshots: WorkspaceSnapshots, n: number, list: RewindListHandle): void => {
		// The list's status row says why while a turn runs and its rail offers no Enter; a footer notice would outlive the turn.
		if (rewindPreviewing || deps.isTurnInFlight?.()) return;
		const record = snapshots.list().find((candidate) => candidate.n === n);
		if (record === undefined) return;
		rewindPreviewing = true;
		void snapshots
			.preview(n)
			.then(
				(preview) => {
					if (deps.transitions.handle !== list) return;
					if (preview.kind === "unavailable") {
						deps.notify("error", `/rewind: ${preview.reason}`, "rewind:preview");
						return;
					}
					list.hide();
					deps.transitions.handle = openRewindConfirmOverlay(deps.tui, {
						record,
						plan: preview.plan,
						stillWriting,
						// The preview is a layer over the snapshot list, so Esc goes back to the list with nothing changed.
						onCancel: () => {
							deps.closeOverlay();
							openRewind();
						},
						onConfirm: () => {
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
						},
					});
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
		const snapshots = createWorkspaceSnapshots({
			stateDir: deps.stateDir,
			sessionId,
			cwd: process.cwd(),
		});
		const records = snapshots.list();
		deps.transitions.state = "rewind";
		const list = openRewindListOverlay(deps.tui, {
			records,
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
