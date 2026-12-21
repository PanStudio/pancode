// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * SemVer range evaluation for extension compatibility.
 *
 * Extension manifests are untrusted package input, so this delegates to the
 * shared bounded, fail-closed SemVer parser in `src/core/semver.ts`.
 */

import { compatibilityVersion } from "../../core/build-info.js";
import { isSemanticVersion, isValidSemVerRange, satisfiesSemVerRange } from "../../core/semver.js";
import { getVersionInfo } from "../install/version.js";

export { isSemanticVersion, satisfiesSemVerRange };

interface PancodeCompatibilityEvaluation {
	rangeValid: boolean;
	satisfied: boolean;
	runningVersion: string;
}

export function evaluatePancodeCompatibility(
	range: string,
	runningVersion = getVersionInfo().pancode,
): PancodeCompatibilityEvaluation {
	const rangeValid = isValidSemVerRange(range);
	return {
		rangeValid,
		satisfied: rangeValid && satisfiesSemVerRange(compatibilityVersion(runningVersion), range),
		runningVersion,
	};
}
