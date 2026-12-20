// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** What the attach domain offers outside itself: the port `page_operator` pages the operator through. */

import type { AttachPageReceipt, AttachPageRequest } from "./host.js";

export type { CommsRoundOutcome, CommsRoundRequest } from "./comms.js";
export type { AttachPageReceipt, AttachPageRequest } from "./host.js";
export {
	ATTACH_PAGE_TEXT_MAX,
	ATTACH_PAGE_URGENCIES,
	type AttachActiveTool,
	type AttachMailTaskDetail,
	type AttachOperatorTaskDetail,
	type AttachPageUrgency,
	type AttachPlanTaskDetail,
	type AttachTasks,
} from "./protocol.js";
export { attachSocketReady } from "./socket.js";

/** The terminal's attach host as a tool sees it; the tool layer never imports the terminal. */
export interface AttachPagePort {
	/** True only while the host is open with a ceiling of pair or approver. */
	canPage(): boolean;
	/** Null when the host stopped taking pages between the turn's tool list and this call. */
	page(request: AttachPageRequest): AttachPageReceipt | null;
	/** `listener` runs whenever `canPage` may have changed: attach opened, closed, or its ceiling moved. */
	watch(listener: () => void): void;
}
