// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** The files tab key: from PanCode opens or focuses the files tab; from Yazi returns to PanCode; a second tap closes it. */
import type { DockKeyGate } from "../lib/panes/dock-keys.js";
import { panesInactiveWords } from "../session-control/slash-commands.js";
import type { InteractiveDeps } from "./interactive-deps.js";
import type { InteractivePresentation } from "./interactive-presentation.js";

/** Where a dock key arrived: PanCode's composer, or from inside the dock pane itself. */
export type DockKeyOrigin = "composer" | "dock";

export const pressFilesKey = (
	deps: InteractiveDeps,
	notify: InteractivePresentation["notify"],
	dockKeys: DockKeyGate,
	origin: DockKeyOrigin,
): void => {
	const panes = deps.panes;
	if (!panes) {
		notify("info", panesInactiveWords("the files pane is inactive"), "files:info");
		return;
	}
	void dockKeys.press("files", {
		single: async () => {
			if (origin === "dock") {
				await deps.mux?.focusSelf();
				notify("info", "returned to PanCode; files tab stays open (press twice quickly to close)", "files:hide");
				return;
			}
			const result = await panes.files("open");
			if (result.status === "opened") {
				if (result.paneId !== null) {
					notify(
						"success",
						result.revealed ? "files tab shown" : result.existing ? "files tab focused" : "files tab opened",
						"files:open",
					);
				}
			} else if (result.status === "hidden") {
				notify("info", "files tab hidden, still running; the key shows it again, twice quickly closes it", "files:hide");
			} else if (result.status === "closed") notify("info", "files tab closed", "files:close");
			else if (result.status === "missing-binary") notify("warning", result.detail, "files:missing");
			else notify("warning", result.reason, "files:refused");
		},
		double: async () => {
			await panes.files("close");
			if (origin === "dock") await deps.mux?.focusSelf();
			notify("info", "files tab closed", "files:close");
		},
	});
};

/** The board key: a first tap shows or parks the board dock, a second inside the window closes it. */
export const pressBoardKey = (
	deps: InteractiveDeps,
	notify: InteractivePresentation["notify"],
	dockKeys: DockKeyGate,
	origin: DockKeyOrigin,
): void => {
	const panes = deps.panes;
	if (!panes) {
		notify(
			"info",
			`${panesInactiveWords("the board dock is inactive")}. /view board shows the same views here`,
			"board:info",
		);
		return;
	}
	void dockKeys.press("board", {
		single: async () => {
			const result = await panes.board("toggle");
			if (result.status === "opened" || result.status === "shown")
				notify("success", `board dock ${result.status}`, "board:open");
			else if (result.status === "hidden") {
				if (origin === "dock") await deps.mux?.focusSelf();
				notify("info", "board dock hidden; the key shows it again, twice quickly closes it", "board:hide");
			} else if (result.status === "unavailable") notify("warning", result.reason, "board:refused");
		},
		double: async () => {
			await panes.board("close");
			await deps.mux?.focusSelf();
			notify("info", "board dock closed", "board:close");
		},
	});
};
