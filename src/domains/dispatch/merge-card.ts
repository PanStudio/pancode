// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type RunRefusedPackageCheck, unrunPackageChecksOf } from "../../core/host-verification.js";
import type { AskUserHandler, AskUserQuestion, AskUserResult } from "../../tools/ask-user.js";
import { createHarnessHold } from "../../tools/registry/contract.js";
import type { DecisionPresentation } from "../safety/decision-presentation.js";
import { hostCheckBaseNote } from "./host-verification-note.js";
import { boundedCheck } from "./merge-gate.js";
import type { RunHostVerification } from "./types.js";

/**
 * The operator's answer to a withheld task-worktree merge. The gate in
 * merge-gate.ts decides that a merge is held; this card lets an attached
 * operator overrule that for one branch. Land is the operator's own action: the
 * host lands the branch with the checks `pancode fleet land` runs, outside
 * the agent's sandbox, so landing an approved branch never needs a sandbox
 * escape. A headless run has no operator, and an ACP session has one only when
 * its client advertised interviews. Without one no card is built and the merge
 * stays withheld.
 */
export type MergeCardChoice = "land" | "keep" | "discard";

/** Why the card settled: an answer, or the fallback that applies Keep branch. */
export type MergeCardCause = "answered" | "unlisted" | "escaped" | "aborted";

export interface MergeCardOutcome {
	choice: MergeCardChoice;
	cause: MergeCardCause;
}

/** How a Keep branch came about, for the receipt detail. */
export function mergeCardCauseNote(cause: MergeCardCause): string {
	switch (cause) {
		case "answered":
			return "Keep branch chosen on the card";
		case "unlisted":
			return "the answer typed on the card was not one of its options";
		case "escaped":
			// Esc, Ctrl+C, and a handler that went away all settle the round as cancelled.
			return "the card was dismissed without an answer";
		case "aborted":
			return "the run was cancelled while the card was open";
	}
}

export interface MergeCardInput {
	hostVerification?: RunHostVerification;
	workerFailedChecks?: ReadonlyArray<string>;
	/** Refused `hub-confirm` package checks from the run; unrun entries are listed on the card. */
	unrunPackageChecks?: ReadonlyArray<RunRefusedPackageCheck>;
	branch: string;
	/** The branch Land would land on, as the source checkout has it checked out now. */
	destination?: string;
	changedPaths: ReadonlyArray<string>;
	/** The gate's reason clause, as `mergeGateVerdict` words it. */
	reason: string;
	/**
	 * Protected paths the branch changes. A merge of such a branch fails closed,
	 * so the card does not offer it and says why instead of offering a choice
	 * that can only be refused afterwards.
	 */
	protectedPaths?: ReadonlyArray<string>;
}

export interface MergeCardDeps {
	ask: AskUserHandler;
	/** Ends the card on Keep branch. Without it the card waits for the operator or Esc. */
	signal?: AbortSignal;
	/** Delay between attempts while another overlay owns the screen. */
	retryMs?: number;
}

const LAND = "Land";
const KEEP = "Keep branch";
const DISCARD = "Discard";
const DELETE = "Delete";
const BACK = "Back";
const RUN_CHECK = "Run check";
const SKIP_CHECK = "Skip";
const LISTED_PATHS = 8;
const DEFAULT_RETRY_MS = 500;

function mergeCardPresentation(
	title: string,
	authorization: string,
	reversibility: string,
	extra?: Partial<DecisionPresentation>,
): DecisionPresentation {
	return {
		tier: "workspace",
		tierLabel: "Task merge",
		title,
		kind: "task merge",
		semanticToken: "action",
		authorizationCopy: authorization,
		consequenceCopy: "The answer decides what happens to this task's branch and worktree.",
		reversibilityCopy: reversibility,
		requestedByCopy: "the dispatch merge gate",
		requiredActions: [
			{ id: "record-answer", label: "Choose", consequence: "Applies the highlighted option to this task branch." },
			{ id: "cancel", label: "Keep branch", consequence: "Leaves the branch preserved and merges nothing." },
		],
		...extra,
	};
}

function destinationOf(input: { destination?: string }): string {
	return input.destination ?? "your current branch";
}

function landAuthorization(destination: { destination?: string }): string {
	return `Land is your action, carried out by PanCode on the host outside the agent's sandbox: it lands the branch on ${destinationOf(destination)} with the checks \`pancode fleet land\` runs, and is refused if that checkout has since moved to another branch or the branch moved after this card was shown.`;
}

function choosePresentation(input: MergeCardInput): DecisionPresentation {
	const offerLand = offersLand(input);
	const noLandReason = hostVerificationUnavailable(input)
		? "Land is not offered because required host verification could not run (toolchain unavailable)."
		: "Land is not offered because the branch changes protected paths.";
	return mergeCardPresentation(
		"Land task branch?",
		offerLand
			? `${landAuthorization(input)} Keep branch merges nothing. Discard asks once more before deleting.`
			: `Keep branch merges nothing. Discard asks once more before deleting. ${noLandReason}`,
		offerLand
			? "Reversible: Land and Keep branch can be undone or redone with git. Discard deletes the branch and cannot be undone."
			: "Reversible: Keep branch can be undone with git. Discard deletes the branch and cannot be undone.",
	);
}

const CONFIRM_PRESENTATION = mergeCardPresentation(
	"Discard task branch?",
	"Delete removes the task branch and its worktree. Back returns to the merge choice.",
	"Reversible: no. The deleted branch is not recoverable from PanCode.",
);

export interface LandCardHostVerificationCheck {
	check: string;
	notRun?: string;
	unavailable?: { executable: string; reason: string; remedy: string };
}

export interface LandCardHostVerification {
	status?: string;
	reason?: string;
	unavailableCount?: number;
	checks: ReadonlyArray<LandCardHostVerificationCheck>;
}

function hostVerificationUnavailable(input: { hostVerification?: LandCardHostVerification }): boolean {
	return (
		input.hostVerification?.status === "unavailable" ||
		(input.hostVerification?.unavailableCount ?? 0) > 0 ||
		(input.hostVerification?.checks.some((check) => check.notRun === "unavailable") ?? false)
	);
}

function unavailableHostCheckLines(hostVerification: LandCardHostVerification | undefined): string[] {
	if (hostVerification === undefined) return [];
	const lines = hostVerification.checks
		.filter((check) => check.notRun === "unavailable")
		.map(
			(check) =>
				`Host check '${check.check}' could not run (toolchain unavailable): ${check.unavailable !== undefined ? `${check.unavailable.reason}. ${check.unavailable.remedy}` : "required toolchain is unavailable"}`,
		);
	if (
		lines.length === 0 &&
		(hostVerification.status === "unavailable" || (hostVerification.unavailableCount ?? 0) > 0)
	) {
		lines.push(
			`Required host verification could not run (toolchain unavailable)${hostVerification.reason !== undefined ? `: ${hostVerification.reason}` : ""}.`,
		);
	}
	return lines;
}

function offersLand(input: MergeCardInput): boolean {
	return (input.protectedPaths?.length ?? 0) === 0 && !hostVerificationUnavailable(input);
}

function clipMiddleCommand(text: string): string {
	const flat = text.replace(/[\p{Cc}\s]+/gu, " ").trim();
	return flat.length <= 120 ? flat : `${flat.slice(0, 76)}…${flat.slice(-43)}`;
}

function unrunPackageCheckLines(checks: ReadonlyArray<RunRefusedPackageCheck> | undefined): string[] {
	return unrunPackageChecksOf(checks).map(
		(entry) => `Unrun package check '${clipMiddleCommand(entry.command)}': refused in worker and not run on host.`,
	);
}

function mergeCardQuestion(input: MergeCardInput): AskUserQuestion {
	const total = input.changedPaths.length;
	const listed = input.changedPaths.slice(0, LISTED_PATHS).map((path) => `- ${boundedCheck(path)}`);
	const omitted = total - listed.length;
	const noun = total === 1 ? "path" : "paths";
	const protectedPaths = input.protectedPaths ?? [];
	const options = [
		...(offersLand(input) ? [{ label: LAND, description: `PanCode lands it on ${destinationOf(input)} now.` }] : []),
		{ label: KEEP, description: keepDescription(input.branch) },
		{ label: DISCARD, description: "Delete the branch and its worktree after one more confirmation." },
	];
	return {
		header: "Land task branch?",
		// Opens on Keep branch: an Enter that lands as the card appears must not merge.
		defaultOption: options.findIndex((option) => option.label === KEEP),
		question: [
			`Branch ${input.branch} changes ${total} ${noun}:`,
			...listed,
			...(omitted > 0 ? [`- … and ${omitted} more`] : []),
			"",
			`The merge was held because ${input.reason}.`,
			...(input.workerFailedChecks ?? []).slice(0, 3).map((name) => {
				const compared = input.hostVerification?.checks.find(
					(check) => check.check === name || check.argv.join(" ") === name,
				);
				return `Worker-reported check '${boundedCheck(name)}': ${compared && compared.exitCode !== 0 && compared.notRun !== "unavailable" ? hostCheckBaseNote(compared) : "no matching host failure was compared on the task base; whether the failure predates the worker is unknown"}.`;
			}),
			...unavailableHostCheckLines(input.hostVerification),
			...(input.hostVerification?.checks
				.filter((check) => check.exitCode !== 0 && check.notRun !== "unavailable")
				.map((check) => `Host check '${check.check}': ${hostCheckBaseNote(check)}.`) ?? []),
			...unrunPackageCheckLines(input.unrunPackageChecks),
			...(protectedPaths.length > 0
				? [
						`Land is not offered: the branch changes protected ${protectedPaths.length === 1 ? "path" : "paths"} ${protectedPaths.map(boundedCheck).join(", ")}, which a merge never lands.`,
					]
				: []),
		].join("\n"),
		options,
	};
}

function keepDescription(branch: string): string {
	return `Leave it on ${branch}; the agent's \`dispatch land\` or \`pancode fleet land ${branch}\` lands it later.`;
}

function discardConfirmQuestion(branch: string): AskUserQuestion {
	return {
		header: "Discard",
		// Opens on Back: an Enter that lands as the confirm appears must not delete.
		defaultOption: 1,
		question: `Delete branch ${branch} and its worktree? This cannot be undone.`,
		options: [
			{ label: DELETE, description: "Remove the branch and its worktree." },
			{ label: BACK, description: "Return to the merge choice." },
		],
	};
}

function chose(result: AskUserResult, label: string): boolean {
	// Only a labelled pick counts. Text typed into the implicit Other choice is
	// not consent to merge or delete, whatever it says.
	return result.answers[0]?.options?.includes(label) === true;
}

interface CardSession {
	put(question: AskUserQuestion, presentation: DecisionPresentation): Promise<AskUserResult | null>;
	close(): void;
}

function openCardSession(deps: MergeCardDeps): CardSession {
	const controller = new AbortController();
	const onParentAbort = (): void => controller.abort();
	if (deps.signal?.aborted === true) controller.abort();
	deps.signal?.addEventListener("abort", onParentAbort, { once: true });
	// Every round of the card, and the card again after Back, holds the screen
	// together: a waiting model question must not slip in between them.
	const hold = createHarnessHold();
	const options = { origin: "harness" as const, signal: controller.signal, harnessHold: hold };
	const waitForScreen = (): Promise<void> =>
		new Promise((resolve) => {
			const settle = (): void => {
				clearTimeout(wake);
				controller.signal.removeEventListener("abort", settle);
				resolve();
			};
			const wake = setTimeout(settle, deps.retryMs ?? DEFAULT_RETRY_MS);
			wake.unref?.();
			controller.signal.addEventListener("abort", settle, { once: true });
			if (controller.signal.aborted) settle();
		});
	return {
		// A round another overlay refused is retried until the card's own window
		// closes, so a permission prompt on screen delays the card rather than
		// silently settling it.
		async put(question, presentation) {
			for (;;) {
				if (controller.signal.aborted) return null;
				const result = await deps.ask([question], { ...options, decisionPresentation: presentation });
				if (controller.signal.aborted) return null;
				if (result.unavailable !== true) return result;
				await waitForScreen();
			}
		},
		close() {
			hold.release();
			deps.signal?.removeEventListener("abort", onParentAbort);
		},
	};
}

/**
 * Put the merge card to the operator. Esc and an abort both settle on Keep
 * branch, the behavior of a surface with no operator. Esc on the discard
 * confirm is Back.
 */
export async function askMergeCard(deps: MergeCardDeps, input: MergeCardInput): Promise<MergeCardOutcome> {
	const session = openCardSession(deps);
	const keep = (cause: MergeCardCause): MergeCardOutcome => ({ choice: "keep", cause });
	try {
		for (;;) {
			const picked = await session.put(mergeCardQuestion(input), choosePresentation(input));
			if (picked === null) return keep("aborted");
			if (picked.cancelled === true) return keep("escaped");
			if (offersLand(input) && chose(picked, LAND)) return { choice: "land", cause: "answered" };
			if (!chose(picked, DISCARD)) return { choice: "keep", cause: chose(picked, KEEP) ? "answered" : "unlisted" };
			const confirmed = await session.put(discardConfirmQuestion(input.branch), CONFIRM_PRESENTATION);
			if (confirmed === null) return keep("aborted");
			// Esc, Back, and anything but a labelled Delete return to the card.
			if (confirmed.cancelled !== true && chose(confirmed, DELETE)) return { choice: "discard", cause: "answered" };
		}
	} finally {
		session.close();
	}
}

interface LandCardInput {
	branch: string;
	/** The branch Land would land on, as the source checkout has it checked out now. */
	destination?: string;
	/** `<short> <subject>` for the branch's own commits, newest first, as fleet land plans them. */
	commits: ReadonlyArray<string>;
	/** The landing's `git diff --shortstat`. */
	changed: string;
	/** Paths in the kept worktree that Land commits onto the branch first. */
	uncommitted: number;
	/** Refused `hub-confirm` package checks from the run; unrun entries are listed on the card (79). */
	unrunPackageChecks?: ReadonlyArray<RunRefusedPackageCheck>;
	/** Stored host verification from the run; unavailable required checks block Land override fail-closed. */
	hostVerification?: LandCardHostVerification;
}

async function askBinaryCard<T extends string>(
	deps: MergeCardDeps,
	question: AskUserQuestion,
	presentation: DecisionPresentation,
	yes: readonly [string, T],
	no: readonly [string, T],
): Promise<{ choice: T; cause: MergeCardCause }> {
	const session = openCardSession(deps);
	try {
		const picked = await session.put(question, presentation);
		if (picked === null) return { choice: no[1], cause: "aborted" };
		if (picked.cancelled === true) return { choice: no[1], cause: "escaped" };
		return chose(picked, yes[0])
			? { choice: yes[1], cause: "answered" }
			: { choice: no[1], cause: chose(picked, no[0]) ? "answered" : "unlisted" };
	} finally {
		session.close();
	}
}

/** Land card for a kept task branch (`dispatch land`): offers Land and Keep branch (never Land when required checks are unavailable); Esc/abort settle on Keep. */
export function askLandCard(deps: MergeCardDeps, input: LandCardInput): Promise<MergeCardOutcome> {
	const offerLand = !hostVerificationUnavailable(input);
	const listed = input.commits.slice(0, LISTED_PATHS).map((line) => `- ${boundedCheck(line)}`);
	const prompt = [
		`The agent asks to land kept branch ${input.branch} (${boundedCheck(input.changed)}):`,
		...listed,
		...(input.commits.length > listed.length ? [`- … and ${input.commits.length - listed.length} more`] : []),
		...(input.uncommitted > 0
			? [
					`Land first commits ${input.uncommitted} uncommitted ${input.uncommitted === 1 ? "path" : "paths"} in its worktree onto the branch.`,
				]
			: []),
		...unavailableHostCheckLines(input.hostVerification),
		...unrunPackageCheckLines(input.unrunPackageChecks),
		...(!offerLand
			? ["Land is not offered: required host verification could not run because the toolchain is unavailable."]
			: []),
	].join("\n");
	const options = [
		...(offerLand ? [{ label: LAND, description: `PanCode lands it on ${destinationOf(input)} now.` }] : []),
		{ label: KEEP, description: keepDescription(input.branch) },
	];
	return askBinaryCard(
		deps,
		{
			header: "Land task branch?",
			// Opens on Keep branch: an Enter that lands as the card appears must not merge.
			defaultOption: options.findIndex((option) => option.label === KEEP),
			question: prompt,
			options,
		},
		mergeCardPresentation(
			"Land task branch?",
			offerLand
				? `${landAuthorization(input)} Keep branch merges nothing.`
				: "Keep branch merges nothing. Land is not offered because required host verification could not run (toolchain unavailable).",
			offerLand
				? "Reversible: Land and Keep branch can be undone or redone with git."
				: "Reversible: Keep branch merges nothing and can be undone or redone with git.",
			{ requestedByCopy: "the agent's dispatch land request" },
		),
		offerLand ? [LAND, "land"] : [KEEP, "keep"],
		[KEEP, "keep"],
	);
}

type DiscardCardInput = { entries: ReadonlyArray<{ label: string; detail: string; ignored?: string }> };

/** Single Discard card for 1..N kept task branches or compete groups; defaults to Keep (#78). */
export function askDiscardCard(deps: MergeCardDeps, input: DiscardCardInput): Promise<MergeCardOutcome> {
	const n = input.entries.length;
	const listed = input.entries
		.slice(0, LISTED_PATHS)
		.map(
			(e) => `- ${e.label}: ${boundedCheck(e.detail)}${e.ignored ? `\n  gitignored: ${boundedCheck(e.ignored)}` : ""}`,
		);
	return askBinaryCard(
		deps,
		{
			header: "Discard kept task work?",
			// Opens on Keep: an Enter that lands as the card appears must not delete branches.
			defaultOption: 1,
			question: [
				`The agent asks to discard ${n === 1 ? "this kept target" : `these ${n} kept targets`} on the host:`,
				...listed,
				...(n > listed.length ? [`- … and ${n - listed.length} more`] : []),
			].join("\n"),
			options: [
				{
					label: DELETE,
					description:
						"Removes kept worktrees (including gitignored files) and branches (compete commits are archived under refs/pancode/compete/).",
				},
				{ label: KEEP, description: "Leaves every branch and worktree preserved; deletes nothing." },
			],
		},
		mergeCardPresentation(
			"Discard kept task work?",
			"Discard is your action, carried out by PanCode on the host outside the agent's sandbox; refused if any target changed after this card was shown. Keep deletes nothing.",
			"Reversible: no for deleted task branches (compete commits are archived under refs/pancode/compete/). Keep deletes nothing.",
			{ requestedByCopy: "the agent's dispatch discard request" },
		),
		[DELETE, "discard"],
		[KEEP, "keep"],
	);
}

export type RefusedCheckCardInput = {
	agentId: string;
	runId: string;
	commands: ReadonlyArray<string>;
	cwd: string;
	branch?: string;
};

/** Main-session card listing all refused `hub-confirm` package checks for one run; opens on Skip so Enter never runs code. */
export function askRefusedCheckCard(deps: MergeCardDeps, input: RefusedCheckCardInput) {
	const many = input.commands.length > 1;
	const runLabel = many ? "Run all" : RUN_CHECK;
	const title = many ? "Run worker's package checks?" : "Run worker's package check?";
	return askBinaryCard(
		deps,
		{
			header: title,
			defaultOption: 1,
			question: [
				`Worker ${input.agentId} (${input.runId}) tried operator-only package ${many ? "checks" : "check"}, which workers cannot run:`,
				...input.commands.map((cmd) => `  ${clipMiddleCommand(cmd)}`),
				`Worktree root: ${boundedCheck(input.cwd)}${input.branch ? ` (branch ${input.branch})` : ""}`,
			].join("\n"),
			options: [
				{ label: runLabel, description: "Run once on the host inside the verification sandbox and record the verdict." },
				{ label: SKIP_CHECK, description: "Run nothing; leave reported as unrun package checks." },
			],
		},
		mergeCardPresentation(
			title,
			`${runLabel} executes these commands directly (no shell) inside the verification sandbox; worker hub-confirm stays denied. Skip runs nothing.`,
			"Reversible: runs inside the verification sandbox over the worker's tree; Skip makes no change.",
			{
				tierLabel: "Package check",
				kind: "package check",
				semanticToken: "warning",
				requestedByCopy: `worker ${input.agentId} (${input.runId})`,
			},
		),
		[runLabel, "run"],
		[SKIP_CHECK, "skip"],
	);
}
/**
 * Runs one card at a time. A batch can withhold several members at once and
 * the screen holds one round, so each member waits its turn here instead of
 * being refused. A member's card window opens when its turn does.
 */
export function createMergeCardQueue(): <T>(task: () => Promise<T>) => Promise<T> {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(task: () => Promise<T>): Promise<T> => {
		const result = tail.then(task);
		tail = result.catch(() => {
			// A failed card must not stall the members queued behind it; each caller sees its own rejection.
		});
		return result;
	};
}
