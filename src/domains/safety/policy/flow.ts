// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ApprovedFlowPolicy } from "../flow-policy-snapshot.js";
import {
	forgetApprovedFlowPolicy,
	recallApprovedFlowPolicy,
	rememberApprovedFlowPolicy,
} from "../flow-policy-snapshot.js";
import type { InformationFlowPolicy } from "../information-flow.js";
import { compileInformationFlowPolicy } from "../information-flow.js";
import type { LoadedProjectSafetyPolicy } from "../project-policy.js";

export function compileEngineInformationFlow(
	cwd: string,
	projectPolicy: LoadedProjectSafetyPolicy,
	projectPolicyRoot: string,
): InformationFlowPolicy {
	const flowTrusted = projectPolicy.trustVerdict === "trusted" && projectPolicy.valid;
	// The approved flow section is remembered while trusted and consulted while
	// not, so an unapproved edit cannot unlabel files an approved rule named.
	// A snapshot that cannot be written or read is a refusal, not a fallback.
	let flowRefusal: string | null = null;
	let approvedFlow: ApprovedFlowPolicy | null = null;
	if (projectPolicy.path === null && projectPolicy.valid) {
		// Deleting the policy disables future source labeling; carried labels stay in the session ledger.
		flowRefusal = forgetApprovedFlowPolicy(cwd);
	} else if (flowTrusted && projectPolicy.hash !== null && projectPolicy.path !== null) {
		flowRefusal =
			projectPolicy.informationFlow.sources.length > 0
				? rememberApprovedFlowPolicy(cwd, projectPolicy.path, projectPolicy.hash, projectPolicy.informationFlow)
				: forgetApprovedFlowPolicy(cwd);
	} else {
		const recalled = recallApprovedFlowPolicy(cwd);
		if (recalled.kind === "approved") approvedFlow = recalled.approved;
		else if (recalled.kind === "unavailable") flowRefusal = recalled.reason;
	}
	return compileInformationFlowPolicy(
		projectPolicy.informationFlow,
		projectPolicyRoot,
		projectPolicy.hash,
		flowTrusted,
		approvedFlow,
		flowRefusal,
	);
}
