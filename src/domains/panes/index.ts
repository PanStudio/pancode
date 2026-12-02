// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export type { MuxContract, MuxOpenUtilityPaneRequest, MuxPaneOpenFailure } from "./contract.js";
export { detectMux } from "./detect.js";
export { createMuxClient } from "./socket-client.js";
export type {
	MuxLog,
	MuxOwnedTab,
	MuxPaneKind,
	MuxPanePlacement,
	MuxPaneRecord,
	MuxPaneRef,
	MuxTabLayout,
	PanesShareCapReason,
} from "./types.js";
export { findOwnedTabByName, PANE_LAYOUTS, PANE_PLACEMENTS } from "./types.js";
export {
	describeYaziProfile,
	ensureYaziProfile,
	inspectCurrentYaziProfile,
	resetYaziProfile,
	userYaziConfigDir,
	yaziProfileDir,
} from "./yazi/profile.js";
