// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { ToolNames } from "../../core/tool-names.js";
import type { MiddlewareHookRegistration } from "../middleware/runtime.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../middleware/types.js";
import {
	type CommandSegment,
	commandSegment,
	commandSegments,
	receiptVouches,
	successfulShellReceipt,
} from "./command-evidence.js";
import {
	enqueueRecallUse,
	foldRecallUseRecords,
	memoryDeliveryLedgerPath,
	type RecallUseEntry,
	type RecallUseTurn,
	readMemoryDeliveryLedger,
} from "./delivery-ledger.js";
import { lessonCommands, lessonSubject, repositoryRelativePath } from "./lesson-evidence.js";
import { memoryRecordsById } from "./state-file.js";
import { readMemoryStoreSnapshot } from "./store.js";
import type { MemoryRecord } from "./types.js";

export type { RecallUseEntry };

/**
 * Recall versus use. A memory record the host carried into a turn (the
 * `# Memory` selection, a lesson reminder, a `memory_recall` hit) counts as
 * recalled. It counts as used on a typed fact only: the turn cites its id, or
 * a shell call whose evidence identity is the lesson's recommended command
 * succeeded in the turn. Words the turn shares with the lesson are not use;
 * on generic coding vocabulary that rule marked one stale lesson used 202
 * times in 318 recalls (XR-26). Reading or changing a file the lesson names is
 * `exposed`: recorded, and neither use nor a verdict, so it leaves the unused
 * run unchanged. A lesson that recommends no command cannot be scored for use,
 * so an uncited recall of one leaves its unused run unchanged too. Records
 * recalled `MEMORY_DEMOTE_AFTER_UNUSED` scored turns running without use are
 * demoted: the relevance gate then asks more of them. Nothing is deleted or
 * unapproved; one use clears the demotion.
 */

export const MEMORY_DEMOTE_AFTER_UNUSED = 5;
/** Bounded evidence per turn; a huge tool argument says no more about use than its head. */
const EVIDENCE_MAX_CHARS = 64_000;

export interface RecallUseLedger {
	version: 1;
	records: Record<string, RecallUseEntry>;
}

/** `unscored`: the record recommends no command and was not cited, so the turn says nothing about its use. */
type MemoryUseSignal = "cited" | "command" | "exposed" | "unscored";

/** What one turn did, in typed facts. */
interface TurnUseEvidence {
	/** The turn's final text and tool arguments; searched for a cited record id and nothing else. */
	readonly text: string;
	/** Evidence identities of the shell segments that succeeded in the turn. */
	readonly segments: ReadonlyArray<CommandSegment>;
	/** Repository-relative paths the turn read or changed. */
	readonly touched: ReadonlySet<string>;
}

/**
 * Whether a turn used one record. Use is a cited id, or a succeeded segment that vouches for one of the lesson's
 * recommended commands by evidence identity; a `printf` of that command, a piped run or a run from another
 * checkout has a different identity or none. Reading or changing a file the lesson names is `exposed`. Null means
 * recalled and unused.
 */
function detectMemoryUse(
	record: Pick<MemoryRecord, "id" | "lesson" | "evidenceRefs">,
	evidence: TurnUseEvidence,
	root?: string,
): MemoryUseSignal | null {
	if (evidence.text.includes(record.id)) return "cited";
	const claims = lessonCommands(record.lesson, record.evidenceRefs, root).recommended.flatMap(
		(command) => commandSegment(command, root) ?? [],
	);
	if (claims.some((claim) => evidence.segments.some((segment) => receiptVouches(claim, segment)))) return "command";
	if (lessonSubject(record.lesson).paths.some((path) => evidence.touched.has(path))) return "exposed";
	return claims.length === 0 ? "unscored" : null;
}

/** Folds one turn into the ledger; returns a new ledger and leaves the input untouched. */
export function foldRecallUse(ledger: RecallUseLedger, turn: RecallUseTurn): RecallUseLedger {
	return { version: 1, records: foldRecallUseRecords(ledger.records, turn) };
}

export function demotedMemoryIds(ledger: RecallUseLedger): Set<string> {
	return new Set(
		Object.entries(ledger.records)
			.filter(([, entry]) => entry.consecutiveUnused >= MEMORY_DEMOTE_AFTER_UNUSED)
			.map(([id]) => id),
	);
}

let demotedRead: { path: string; stamp: string; ids: ReadonlySet<string> } | null = null;

/**
 * The demoted ids on disk (plus any unflushed in-process turns), shared with the unsettled-session
 * ledger through one stat-cached file read. Tool boundaries ask for it on every call, so the set is
 * rebuilt only when the unified ledger's file stamp or pending turn queue changes.
 */
export function readDemotedMemoryIds(stateDir: string): ReadonlySet<string> {
	const path = resolve(memoryDeliveryLedgerPath(stateDir));
	const { stamp, value } = readMemoryDeliveryLedger(stateDir);
	if (demotedRead?.path !== path || demotedRead.stamp !== stamp) {
		demotedRead = { path, stamp, ids: demotedMemoryIds({ version: 1, records: value.recallUse }) };
	}
	return demotedRead.ids;
}

/** The recall-use view of the unified ledger; missing or unreadable files read as empty. */
export function readRecallUseLedger(stateDir: string): RecallUseLedger {
	return { version: 1, records: readMemoryDeliveryLedger(stateDir).value.recallUse };
}

const MEMORY_RECALL_USE_REGISTRATION_ID = "observer.memory-recall-use";

interface MemoryRecallUseDeps {
	dataDir(): string;
	stateDir(): string;
	enabled(): boolean;
	/** The record ids carried into the turn now ending; the call clears them. */
	takeRecalled(): ReadonlyArray<string>;
	/** The checkout commands and paths are judged against; the process directory when absent. */
	workspaceRoot?(): string;
	/** Each turn's verdict, for tracing and tests. */
	onTurn?(turn: { recalled: ReadonlyArray<string>; used: ReadonlyArray<string>; exposed: ReadonlyArray<string> }): void;
}

const NO_EFFECTS: ReadonlyArray<MiddlewareEffect> = [];

/** Segments and paths kept per turn; a turn past these says no more about use than its first ones. */
const TURN_FACTS_MAX = 256;
const PATH_TOOLS: ReadonlySet<string> = new Set([ToolNames.Read, ToolNames.Write, ToolNames.Edit]);

/**
 * Observes a turn (the arguments of every tool it called, the shell tool's own
 * success receipts, the files it read or changed, and its final text) and
 * scores recall versus use at `turn_end` against the stat-cached store snapshot.
 * The ledger write is detached off the critical path and drained at shutdown.
 * It never emits an effect. Recalled ids carry no position in the turn, so a
 * command that succeeded earlier in the turn than a mid-turn reminder counts
 * as after it.
 */
export function createMemoryRecallUseRegistration(deps: MemoryRecallUseDeps): MiddlewareHookRegistration {
	let text: string[] = [];
	let textChars = 0;
	let segments: CommandSegment[] = [];
	let touched = new Set<string>();
	const root = (): string => {
		try {
			return deps.workspaceRoot?.() ?? process.cwd();
		} catch {
			return process.cwd();
		}
	};
	const note = (value: string): void => {
		if (textChars >= EVIDENCE_MAX_CHARS || value.length === 0) return;
		const kept = value.slice(0, EVIDENCE_MAX_CHARS - textChars);
		text.push(kept);
		textChars += kept.length;
	};
	const reset = (): void => {
		text = [];
		textChars = 0;
		segments = [];
		touched = new Set();
	};
	const observeTool = (input: MiddlewareHookInput): void => {
		const args = input.toolArgs;
		if (args === undefined) return;
		try {
			note(JSON.stringify(args));
		} catch {
			// An argument that cannot be serialized says nothing about memory.
		}
		const ok = input.metadata?.resultKind === "ok";
		if (
			input.toolName === ToolNames.Bash &&
			typeof args.command === "string" &&
			successfulShellReceipt(ok, input.toolResultDetails) &&
			segments.length < TURN_FACTS_MAX
		)
			segments.push(...commandSegments(args.command, root(), typeof args.cwd === "string" ? args.cwd : undefined));
		const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
		if (ok && path !== null && PATH_TOOLS.has(input.toolName ?? "") && touched.size < TURN_FACTS_MAX) {
			const relative = repositoryRelativePath(path, [root()]);
			if (relative !== null) touched.add(relative);
		}
	};
	return {
		id: MEMORY_RECALL_USE_REGISTRATION_ID,
		description: "record which carried memory records a turn actually used",
		hooks: ["turn_start", "after_tool", "turn_end"],
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			if (input.hook === "turn_start" && input.metadata?.requestContinuation !== true) reset();
			else if (input.hook === "after_tool") observeTool(input);
			return NO_EFFECTS;
		},
		async evaluateAsync(input: MiddlewareHookInput): Promise<ReadonlyArray<MiddlewareEffect>> {
			if (input.hook !== "turn_end") return NO_EFFECTS;
			const recalled = [...new Set(deps.takeRecalled())];
			note(input.text ?? "");
			const evidence: TurnUseEvidence = { text: text.join("\n"), segments, touched };
			reset();
			const stop = input.metadata?.stopReason;
			if (recalled.length === 0 || !deps.enabled() || stop === "aborted" || stop === "error") return NO_EFFECTS;
			try {
				const records = memoryRecordsById(readMemoryStoreSnapshot(deps.dataDir()).records);
				const checkout = root();
				const signals = new Map(
					recalled.map((id) => {
						const record = records.get(id);
						return [id, record === undefined ? null : detectMemoryUse(record, evidence, checkout)] as const;
					}),
				);
				const having = (...kinds: MemoryUseSignal[]) =>
					recalled.filter((id) => kinds.includes(signals.get(id) as MemoryUseSignal));
				const used = having("cited", "command");
				const exposed = having("exposed");
				deps.onTurn?.({ recalled, used, exposed });
				enqueueRecallUse(deps.stateDir(), {
					recalled,
					used,
					exposed,
					unscored: having("unscored"),
					at: new Date().toISOString(),
				});
			} catch {
				// The counts are advisory; a turn never fails on them.
			}
			return NO_EFFECTS;
		},
	};
}
