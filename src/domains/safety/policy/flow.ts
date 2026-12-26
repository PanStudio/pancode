// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { unreadLinkError } from "../../../core/unread-links.js";
import { redactSecretString } from "../../../lib/secrets/redaction.js";
import type { ApprovedFlowPolicy } from "../flow-policy-snapshot.js";
import {
	forgetApprovedFlowPolicy,
	recallApprovedFlowPolicy,
	rememberApprovedFlowPolicy,
} from "../flow-policy-snapshot.js";
import type { InformationFlowPolicy } from "../information-flow.js";
import { compileInformationFlowPolicy } from "../information-flow.js";
import type { LoadedProjectSafetyPolicy } from "../project-policy.js";

const MAX_POLICY_ERROR_CHARS = 512;

/** Bounded, single-line, redacted policy diagnostics safe to carry into model-facing refusals. */
function formatPolicyErrors(errors: ReadonlyArray<string>): string {
	const cleaned: string[] = [];
	for (const raw of errors) {
		// Drop any multi-line excerpt and control bytes before redacting and clipping.
		const firstLine = (raw.split(/\r?\n/u, 1)[0] ?? "")
			.replace(/\p{Cc}/gu, " ")
			.replace(/:\s*$/u, "")
			.replace(/\s+/gu, " ")
			.trim();
		if (firstLine.length === 0) continue;
		cleaned.push(redactSecretString(firstLine));
	}
	const joined = cleaned.join("; ");
	return joined.length <= MAX_POLICY_ERROR_CHARS ? joined : `${joined.slice(0, MAX_POLICY_ERROR_CHARS - 3)}...`;
}

function invalidApprovedPolicyRefusal(projectPolicy: LoadedProjectSafetyPolicy): string {
	const file = projectPolicy.path ?? ".pancode/safety.yaml";
	const detail = formatPolicyErrors(projectPolicy.errors);
	const reason = detail.length > 0 ? `${file} cannot be read (${detail})` : `${file} cannot be read`;
	return `approved safety policy ${reason}; edit ${file}, re-approve with pancode config trust safety, and restart`;
}

export function compileEngineInformationFlow(
	cwd: string,
	projectPolicy: LoadedProjectSafetyPolicy,
	projectPolicyRoot: string,
): InformationFlowPolicy {
	const flowTrusted = projectPolicy.trustVerdict === "trusted" && projectPolicy.valid;
	// The approved flow section is remembered while trusted and consulted while
	// not, so an unapproved edit cannot unlabel files an approved rule named.
	// An approved policy that cannot be read or validated, or a snapshot that
	// cannot be written or read, is a refusal, never a fallback.
	let flowRefusal: string | null = null;
	let approvedFlow: ApprovedFlowPolicy | null = null;
	const policyFile = path.join(projectPolicyRoot, ".pancode", "safety.yaml");
	// Behind a link left unread the policy is not deleted, so what the user approved of it holds.
	if (projectPolicy.path === null && projectPolicy.valid && unreadLinkError(policyFile) === null) {
		// Deleting the policy disables future source labeling; carried labels stay in the session ledger.
		flowRefusal = forgetApprovedFlowPolicy(cwd);
	} else if (!projectPolicy.valid && projectPolicy.trustVerdict !== "untrusted") {
		flowRefusal = invalidApprovedPolicyRefusal(projectPolicy);
	} else if (flowTrusted && projectPolicy.hash !== null && projectPolicy.path !== null) {
		flowRefusal =
			projectPolicy.informationFlow.sources.length > 0
				? rememberApprovedFlowPolicy(cwd, projectPolicy.path, projectPolicy.hash, projectPolicy.informationFlow)
				: forgetApprovedFlowPolicy(cwd);
	} else {
		const recalled = recallApprovedFlowPolicy(cwd, projectPolicy.path ?? undefined);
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
