// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Policy registry. One id in, one pure policy out, so the live engine and the
 * bench in scripts/evals resolve the same object from the same settings value
 * and cannot drift into running different selections.
 *
 * `structural-v1` is the recorded previous default and `structural-v2` the
 * master composition; `age-horizon` stays resolvable as the exact pre-layer
 * selection. The bench in scripts/evals additionally resolves derived
 * composition ids (`<id>+<rung>`, `<id>-<rung>`, `rungs:<a>/<b>`), which the
 * live settings enum never admits.
 */

import type { WorkingSetPolicyId } from "../../../../core/defaults.js";
import type { WorkingSetPolicy } from "../contract.js";
import { ageHorizonPolicy } from "./age-horizon.js";
import { structuralPolicy, structuralV2Policy } from "./structural.js";

export function resolveWorkingSetPolicy(id: WorkingSetPolicyId): WorkingSetPolicy {
	if (id === "age-horizon") return ageHorizonPolicy;
	if (id === "structural-v2") return structuralV2Policy;
	return structuralPolicy;
}
