// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { Text } from "../engine/tui.js";
import { truncateToWidth, visibleWidth } from "../engine/tui.js";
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

export function fitFooterText(text: string, width: number, ellipsis = ""): string {
	const safeWidth = Math.max(1, Math.floor(width));
	return visibleWidth(text) > safeWidth ? truncateToWidth(text, safeWidth, ellipsis, true) : text;
}
