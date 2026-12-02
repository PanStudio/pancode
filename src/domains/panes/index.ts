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
} from "./types.js";
export { PANE_LAYOUTS } from "./types.js";
export {
	describeYaziProfile,
	ensureYaziProfile,
	inspectCurrentYaziProfile,
	resetYaziProfile,
	userYaziConfigDir,
	yaziProfileDir,
} from "./yazi/profile.js";
