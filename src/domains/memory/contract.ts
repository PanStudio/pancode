// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { MemoryGuardianState } from "../../core/telemetry/session-vocabulary.js";
import type { MemoryCommitScope } from "./commit-state.js";
import type { RetentionStatus } from "./completion-retention.js";
import type { TaskMemorySnapshot } from "./task-bank.js";
import type { TaskMemoryPolicyDecision } from "./task-memory-policy.js";
import type { TaskMemoryActivityEvent } from "./task-memory-status.js";

/** A closed tool exchange can be observed. Other units retain their ledger position for verbatim serialization. */
export interface ObservationSourceUnit {
	readonly refs: readonly string[];
	readonly digest: string;
	readonly toolCallIds: readonly string[];
	readonly successfulResultRefs: readonly string[];
	readonly messages: readonly { role: string; material: Record<string, unknown> }[];
	readonly complete: boolean;
}

export interface ObservationSource extends MemoryCommitScope {
	readonly checkpoint: { readonly id: string; readonly digest: string } | null;
	readonly units: readonly ObservationSourceUnit[];
}

/** Small ledger metadata. Meaning never depends on preparation sidecars. */
export interface MemoryConsumptionReceipt {
	readonly version: 1;
	readonly scope: MemoryCommitScope;
	readonly offerId: string;
	readonly batches: readonly { id: string; digest: string }[];
	readonly coverageDigest: string;
	readonly checkpoint: ObservationSource["checkpoint"];
}

export interface MemoryCompactionOffer {
	readonly text: string;
	readonly receipt: MemoryConsumptionReceipt;
	readonly isCurrent: () => boolean;
	/** The compactor chose this offer; the request sizes it priced the choice on. Use is credited only on commit. */
	readonly onUse?: (use: MemoryOfferUse) => void;
	/**
	 * The compactor's own verdict once it issued this offer: declined, with its reason, or failed with the summary.
	 * A committed fold reports itself through the context-commit notice, never here.
	 */
	readonly onOutcome?: (outcome: MemoryOfferOutcome) => void;
}

/** What a fold did with an offer it was given, short of a commit. */
export type MemoryOfferOutcome = { readonly kind: "declined"; readonly reason: string } | { readonly kind: "failed" };

/** Estimated summarizer input with the ordinary slice and with the offer substituted (SPEC R15). */
export interface MemoryOfferUse {
	readonly originalInputTokens: number;
	readonly substitutedInputTokens: number;
}

export interface MemoryOfferInput {
	readonly source: ObservationSource;
	readonly ordinary: string;
	readonly serialize: (refs: readonly string[]) => string;
}

export interface ObservationStatus {
	readonly enabled: boolean;
	readonly scope: MemoryCommitScope | null;
	readonly unobserved: number;
	readonly ready: number;
	readonly offered: number;
	readonly consumed: number;
	readonly sourceTokens: number;
	readonly noteTokens: number;
	readonly reflection: "idle" | "preparing";
	readonly lastCommit: string | null;
	readonly lastReceipt: string | null;
	readonly lastReason: string | null;
}

/** Last prepared memory selection. Submission is recorded only when the actual request carries its exact section. */
export interface MemoryPromptSelection {
	readonly turnId: string | null;
	readonly repository: string | null;
	readonly runtime: string;
	readonly model: string;
	readonly preparedAt: string;
	readonly submittedAt: string | null;
	readonly section: string;
	readonly tokenBudget: number;
	readonly items: readonly {
		readonly id: string;
		readonly text: string;
		readonly scope: string;
		readonly rank: number;
		readonly reason: "selected" | "token-budget" | "item-limit";
		/** CLI-P53: carried as a repository check lesson rather than by sharing the turn's words. */
		readonly eligibleBy?: "check-command";
	}[];
	/** Eligible records the selection left out before the caps: the relevance gate, or the delivery gate at load. */
	readonly withheld?: readonly { readonly id: string; readonly reason: "not-relevant" | "delivery-refused" }[];
}

/** Foreign domains receive this query surface only. */
export interface MemoryContract {
	promptSelection?(): MemoryPromptSelection | null;
	retentionStatus(): RetentionStatus;
	observationStatus(): ObservationStatus;
	taskSnapshot(): TaskMemorySnapshot;
	interventionStatus(): {
		stepInFlight: boolean;
		lastDecision: TaskMemoryPolicyDecision | null;
		activity: readonly TaskMemoryActivityEvent[];
	};
	guardianState(): MemoryGuardianState;
}

/** Composition supplies ledger authority and durability through a separate command port. */
export interface MemoryObservationCommands {
	offerCompaction(input: MemoryOfferInput): MemoryCompactionOffer | null;
	recoverConsumption(
		scope: MemoryCommitScope,
		commits: readonly { commitId: string; receipt: MemoryConsumptionReceipt }[],
	): void;
	consume(commitId: string, receipt: MemoryConsumptionReceipt): void;
}
