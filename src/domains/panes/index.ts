// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export type { MuxContract, MuxOpenUtilityPaneRequest, MuxPaneOpenFailure } from "./contract.js";
export { detectMux } from "./detect.js";
export type { OuterHerdrReporter, OuterHerdrReporterDeps } from "./outer-herdr-reporter.js";
/** Loads the outer-herdr reporter only when an interactive boot runs inside an operator's herdr. */
export async function loadOuterHerdrReporter(): Promise<
	typeof import("./outer-herdr-reporter.js").createOuterHerdrReporter
> {
	return (await import("./outer-herdr-reporter.js")).createOuterHerdrReporter;
}
export { createMuxClient } from "./socket-client.js";
export type {
	MuxLog,
	MuxOpenedPaneRef,
	MuxOwnedTab,
	MuxPaneKind,
	MuxPanePlacement,
	MuxPaneRecord,
	MuxPaneRef,
	MuxResizePaneResult,
	MuxTabLayout,
	MuxWakePaneResult,
	PanesShareCapReason,
} from "./types.js";
export { findOwnedTabByName, NO_ANCHOR_BACKGROUND_REFUSAL, PANE_LAYOUTS, PANE_PLACEMENTS } from "./types.js";
export {
	describeYaziProfile,
	ensureYaziProfile,
	inspectCurrentYaziProfile,
	resetYaziProfile,
	userYaziConfigDir,
	yaziProfileDir,
} from "./yazi/profile.js";
