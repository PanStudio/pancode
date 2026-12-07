// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export { inspectInstallation } from "./install-method.js";
export { inspectRuntimeComponent } from "./runtime-components.js";
export {
	claimComponentRestore,
	ensurePancodeState,
	repairSettingsAfterUpgrade,
	repairSettingsAfterUpgradeUnattended,
	takeContainedYoloNotice,
	takeSettingsRepairNote,
	takeUpgradeNotice,
} from "./state.js";
export { describeUpgradeNotice } from "./upgrade-notice.js";
export { getVersionInfo } from "./version.js";
