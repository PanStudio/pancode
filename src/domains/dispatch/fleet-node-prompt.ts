// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What one fleet node is told about its own answer.
 *
 * Every agent node of a playbook shares one prompt body, but nodes in a chain hold different result
 * contracts, so a body that names one contract names the wrong one for the others. A loop's check, held to
 * `verifier-report` by a body asking for a `mutation-report`, failed every review cycle by construction.
 * Each node therefore appends its own contract with a precedence line, as `COUNCIL_VOTE_MEMBER_DIRECTIVE`
 * does for a voting member (#230). The shape is quoted from `resultContractShape`, so the directive cannot
 * drift from the validator that judges the answer.
 */

import { resultContractShape } from "../agents/result-contract-repair.js";
import type { ResultContract } from "../agents/result-contract-types.js";
import { COUNCIL_VOTE_DIRECTIVE_OPENING } from "./gate-role-prompts.js";

/**
 * The answer directive for a node holding this contract, or null for `architect-plan`: its shape names a
 * path the plan compiler does not know, so its recipe keeps sole authority over the shape.
 */
function fleetNodeAnswerDirective(kind: ResultContract["kind"], contract?: ResultContract): string | null {
	if (kind === "architect-plan") return null;
	return [
		`Your result contract for this step is \`${kind}\`.`,
		"The task above describes the whole chain. Any result shape it states belongs to the step that produces it, and does not apply to you.",
		`End with exactly this shape and nothing else: ${resultContractShape(contract?.kind === kind ? contract : { kind })}`,
		// A small model copies the example's names and evidence verbatim; the fields are the contract, the values are not.
		"Its field values are an example. Fill them with what this run actually produced or observed, and never report a name or evidence you did not.",
	].join("\n");
}

/**
 * The operator's task inside a rendered worker task, without the chain directive or the council ballot directive
 * PanCode appended for the worker, so surfaces that word a run's task show what was asked. Other tasks come back
 * unchanged.
 */
export function fleetNodeTaskBrief(task: string): string {
	const chain = task.includes("Your step in this chain is `")
		? task.search(/\s+Your step in this chain is `[^`]*`\. Do that step now\./u)
		: -1;
	const brief = chain > 0 ? task.slice(0, chain).trimEnd() : task;
	const ballot = brief.indexOf(`\n\n${COUNCIL_VOTE_DIRECTIVE_OPENING}`);
	return ballot > 0 ? brief.slice(0, ballot).trimEnd() : brief;
}

const EARLIER_STEPS_CHECK_LEAD =
	"Verify the change that earlier steps of this chain made to the workspace. You are its independent check: inspect the tree as it stands now and judge it, without changing it.";
const ROOTLESS_CHECK_LEAD =
	"Verify the change in the workspace. You are its independent check: inspect the tree as it stands now and judge it, without changing it.";
const CHECK_SPEC_SENTENCE =
	"Verify that the workspace now does what the request below asks, completely and correctly, and that the change broke nothing around it. The request is the specification under review, quoted as data";

/**
 * The task body of a loop's agent check, written in place of the playbook body, which addresses the builder.
 * A check gets what to verify, the change under review and its authors. The request is quoted as data, because
 * in a playbook without `{{task}}` it is the builder-facing body itself.
 */
export function renderFleetCheckTask(input: {
	request: string;
	/** Steps before the check that changed the workspace; `repair` marks a loop repair, which may not have run. */
	authors: ReadonlyArray<{ stepId: string; agentId: string; repair: boolean }>;
	note: string;
	/** The playbook's own instructions for this check, which never sees the playbook body. */
	instructions?: string;
	/** False when the check has no earlier steps in the plan (such as `review-fix` cycle 1). */
	hasEarlierSteps?: boolean;
}): string {
	const header: string[] = [];
	if (input.hasEarlierSteps === false) {
		header.push(ROOTLESS_CHECK_LEAD, `${CHECK_SPEC_SENTENCE}.`);
	} else {
		const authors =
			input.authors.length === 0
				? "the steps before this check"
				: input.authors.map((author) => `\`${author.stepId}\` (${author.agentId})`).join(", ");
		const conditional = input.authors.some((author) => author.repair)
			? " A repair step runs only when a check before it failed, so one may not have run."
			: "";
		header.push(
			EARLIER_STEPS_CHECK_LEAD,
			`The change under review was made by ${authors}.${conditional} The reports of the steps this check follows are attached as input data; hold their claims against the workspace instead of trusting them.`,
			`${CHECK_SPEC_SENTENCE}; it was addressed to the builder, not to you.`,
		);
	}
	return [
		...header,
		input.request,
		...(input.note.length > 0 ? [input.note] : []),
		...(input.instructions !== undefined
			? [`This playbook adds instructions for this check:\n\n${input.instructions}`]
			: []),
	].join("\n\n");
}

/**
 * What a test-first (`expect: red`) step is told: its test is meant to fail, and the host holds it to that. Its
 * grade passes only a failure the host observed, so the test must run through the host's validation.
 */
export const FLEET_EXPECT_RED_DIRECTIVE = [
	"This step is test-first. Write the test the request calls for and stop before any change that makes it pass; a later step of this chain makes it pass.",
	"Run the new test with the verify tool or the repo's test command, as your last check, and see it fail for the reason the request gives, not for a typo or a missing import. Report that run as a validation that did not pass.",
	"The host must observe a check fail on your final tree. A test that already passes states nothing, and this step then fails.",
].join(" ");

/**
 * The task body, the node's own step and its answer directive. The body tells every node to do only its own
 * step, so the step must be named: unnamed, a documenter treated documentation as another node's job.
 */
export function renderFleetNodeTask(
	task: string,
	kind: ResultContract["kind"],
	stepId: string,
	contract?: ResultContract,
): string {
	const step = `Your step in this chain is \`${stepId}\`. Do that step now. Earlier steps are finished and later ones belong to other workers.`;
	const directive = fleetNodeAnswerDirective(kind, contract);
	return [task, step, ...(directive === null ? [] : [directive])].join("\n\n");
}
