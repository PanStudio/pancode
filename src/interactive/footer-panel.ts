// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { Text } from "../engine/tui.js";
import type { DispatchBoardStatus } from "./dispatch-row-model.js";

/** Shared footer projection of live and failed worker states. */
export const ACTIVE_DISPATCH_STATUSES: ReadonlySet<DispatchBoardStatus> = new Set([
	"running",
	"enqueued",
	"cancelling",
	"retrying",
	"stale",
]);

export interface FooterPanel {
	view: Text;
	refresh(): void;
}
