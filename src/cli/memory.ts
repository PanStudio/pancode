// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile, stat } from "node:fs/promises";
import { pancodeDataDir, pancodeStateDir } from "../core/xdg.js";
import { claimSealReader, claimsProjectRoot, readClaims } from "../domains/claims/index.js";
import { inspectRunFlowProvenance } from "../domains/evidence/index.js";
import {
	approveMemoryRecord,
	type ClearedMemoryRegressions,
	canonicalMemoryRepositoryIdentity,
	checkoutWithholding,
	clearScratchpadEntries,
	consolidateMemory,
	exportScratchpadEntries,
	type ForgetOutcome,
	type ForgetRequest,
	forgetMemory,
	listScratchpadEntries,
	loadMemoryStore,
	type MemoryConsolidation,
	type MemoryDecision,
	type MemoryRecord,
	type MemoryScopeSelection,
	memoryAgentIdentity,
	memoryRuntimeIdentity,
	memoryStatus,
	memoryStorePath,
	OPERATOR_SECRET_REFUSAL,
	OPERATOR_STATEMENT_MAX_CHARS,
	operatorStatementHoldsSecret,
	parseTaskMemoryHandoffSnapshot,
	proposeMemoryFromClaim,
	proposeMemoryFromEvidence,
	proposeMemoryPromotion,
	type ReviewedTaskMemoryHandoffSnapshot,
	readClearedMemoryRegressions,
	readMemoryDecisions,
	rejectMemoryRecord,
	type ScratchpadClearResult,
	type ScratchpadEntry,
	type TaskMemoryHandoffEntry,
	undoForget,
} from "../domains/memory/index.js";
import { memoryRevision } from "../domains/memory/promotion.js";
import { projectDeclaresFlowRules } from "../domains/safety/flow-policy-snapshot.js";
import { FLOW_RESTRICTION_ENTRY_TYPE } from "../domains/session/listing-scan.js";
import { openSession } from "../engine/session.js";
import { printError, printNote, printOk } from "./argv.js";
import { type FlagDeclarations, parseCommandFlags } from "./lib/flags.js";
import { leafUsage } from "./lib/help.js";
import { leaves as memoryLeaves } from "./specs/memory.js";

const HELP = `pancode ${leafUsage(memoryLeaves, "memory list")}
pancode memory propose --from-evidence <runId> [scope options]
pancode memory propose --from-claim <claim-id-prefix>
pancode ${leafUsage(memoryLeaves, "memory promote")}
pancode ${leafUsage(memoryLeaves, "memory approve")}
pancode ${leafUsage(memoryLeaves, "memory reject")}
pancode ${leafUsage(memoryLeaves, "memory forget")}
pancode ${leafUsage(memoryLeaves, "memory undo")}
pancode ${leafUsage(memoryLeaves, "memory log")}
pancode ${leafUsage(memoryLeaves, "memory consolidate")}
pancode ${leafUsage(memoryLeaves, "memory scratchpad list")}
pancode ${leafUsage(memoryLeaves, "memory scratchpad export")}
pancode ${leafUsage(memoryLeaves, "memory scratchpad clear")}

Manage scoped, approved, evidence-linked local memory records.

Scope options:
  --scope repo --repository <canonical-absolute-path>
  --scope global --acknowledge-global
  --scope runtime --runtime <source-runtime-id>
  --scope agent --agent <source-agent-id>

Omit scope options from propose to preserve evidence-inferred scope. Promotion
always requires an explicit scope and creates unapproved records for review.

--from-claim proposes an unapproved repo record resting on one claim of the
project at the current directory (see pancode claims). If a later claim
with the same pinned conditions disagrees, the record gets a regression and
leaves the prompt until approved again.

list --approved-by keeps the approved records one approver let into the prompt:
guardian for lessons the memory gate approved automatically on execution
evidence, operator for the ones a person approved (a record approved before
approvals were stamped counts as the operator's, as the prompt reads it).
The text listing notes on stderr how many records wait for review. Both listings
note on stderr how many records the store set aside as invalid; --json also
lists them under "invalid" with their issues. Listing never moves them.

forget removes, schedules expiry for (--after 7d or bare days), or distills
(--into "<text>") one or more memory records with an audit entry in the
decisions journal. Default drops stay undoable for 30 days via memory undo;
--purge erases the record immediately with no undo.

log prints the append-only decisions journal (drops, expiries, merges,
distillations, approvals, rejections, undos).

consolidate runs the model-free hygiene pass over records for this checkout
(merging equal claims, demoting dead lessons, expiring stale undecided notes,
dropping evidence-free automatic notes). Operator decisions are never changed.
--distill also requests distillation proposals for review.

scratchpad manages the Panos-owned working scratchpad for the current confirmed
Git repository (separate from durable operator memory). list shows active
entries, export writes a safe JSON snapshot to stdout, and clear removes one
entry (--id or --key) or resets this repository's store (--yes).
`;

const SCRATCHPAD_HELP = `pancode ${leafUsage(memoryLeaves, "memory scratchpad list")}
pancode ${leafUsage(memoryLeaves, "memory scratchpad export")}
pancode ${leafUsage(memoryLeaves, "memory scratchpad clear")}

Manage the Panos-owned working scratchpad for the current confirmed Git repository.

list prints active scratchpad entries for this repository (--json for JSON).
export writes a safe JSON snapshot of active entries to stdout.
clear removes one entry (--id <id> or --key <key>) or resets this repository's
scratchpad store (--yes), including recovering from a corrupt store file.
`;

type MemoryCommand = "list" | "propose" | "promote" | "approve" | "reject" | "forget" | "undo" | "log" | "consolidate";
type MemoryApprover = "operator" | "guardian";

interface ParsedMemoryArgs {
	command?: MemoryCommand;
	evidenceId?: string;
	claimId?: string;
	handoffPath?: string;
	entryIds: string[];
	memoryId?: string;
	memoryIds: string[];
	decisionId?: string;
	scope?: "repo" | "global" | "runtime" | "agent";
	repositoryPath?: string;
	acknowledgeGlobal: boolean;
	runtimeId?: string;
	agentId?: string;
	purge: boolean;
	after?: string;
	into?: string;
	reason?: string;
	distill: boolean;
	json: boolean;
	help: boolean;
	approvedBy?: MemoryApprover;
}

const MAX_AFTER_DAYS = 3650;
const AFTER_UNITS_MS: Record<string, number> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 7 * 86_400_000,
};

/** Parse `--after` durations: `7d`, `24h`, `2w`, `30m`, or a positive integer number of days (`7`). */
function parseAfterDurationMs(raw: string): number | null {
	const match = /^\s*(\d+)\s*([mhdw])?\s*$/iu.exec(raw);
	if (match === null) return null;
	const amount = Number.parseInt(match[1] ?? "", 10);
	const unit = (match[2] ?? "d").toLowerCase();
	const unitMs = AFTER_UNITS_MS[unit];
	if (!Number.isSafeInteger(amount) || amount < 1 || unitMs === undefined) return null;
	const ms = amount * unitMs;
	if (!Number.isFinite(ms) || ms > MAX_AFTER_DAYS * 86_400_000) return null;
	return ms;
}

const SCOPE_FLAGS = {
	scope: { kind: "value" },
	repository: { kind: "value" },
	"acknowledge-global": { kind: "boolean" },
	runtime: { kind: "value" },
	agent: { kind: "value" },
} as const satisfies FlagDeclarations;

const MEMORY_FLAGS = {
	list: {
		help: { kind: "boolean", short: "h" },
		json: { kind: "boolean" },
		"approved-by": { kind: "value" },
	},
	propose: {
		help: { kind: "boolean", short: "h" },
		"from-evidence": { kind: "value" },
		"from-claim": { kind: "value" },
		...SCOPE_FLAGS,
	},
	promote: {
		help: { kind: "boolean", short: "h" },
		"from-handoff": { kind: "value" },
		entry: { kind: "value", repeatable: true },
		...SCOPE_FLAGS,
	},
	approve: { help: { kind: "boolean", short: "h" } },
	reject: { help: { kind: "boolean", short: "h" } },
	forget: {
		help: { kind: "boolean", short: "h" },
		purge: { kind: "boolean" },
		after: { kind: "value" },
		into: { kind: "value" },
		reason: { kind: "value" },
		json: { kind: "boolean" },
	},
	undo: { help: { kind: "boolean", short: "h" }, json: { kind: "boolean" } },
	log: { help: { kind: "boolean", short: "h" }, json: { kind: "boolean" } },
	consolidate: {
		help: { kind: "boolean", short: "h" },
		distill: { kind: "boolean" },
		json: { kind: "boolean" },
	},
} as const satisfies Record<MemoryCommand, FlagDeclarations>;

function isMemoryCommand(value: string): value is MemoryCommand {
	return Object.hasOwn(MEMORY_FLAGS, value);
}

function parseMemoryArgs(args: ReadonlyArray<string>): ParsedMemoryArgs {
	const parsed: ParsedMemoryArgs = {
		entryIds: [],
		memoryIds: [],
		acknowledgeGlobal: false,
		purge: false,
		distill: false,
		json: false,
		help: false,
	};
	const first = args[0];
	if (first === undefined) {
		throw new Error(
			"memory requires list, propose, promote, approve, reject, forget, undo, log, consolidate, or scratchpad",
		);
	}
	if (first === "--help" || first === "-h") {
		parsed.help = true;
		return parsed;
	}
	if (!isMemoryCommand(first)) {
		throw new Error(`unknown memory command: ${first}`);
	}
	parsed.command = first;
	const result = parseCommandFlags(args.slice(1), MEMORY_FLAGS[first]);
	if (!result.ok) throw new Error(result.message);
	const flags = result.flags as Record<string, string | boolean | string[] | undefined>;
	if (flags.help === true) {
		parsed.help = true;
		return parsed;
	}
	parsed.json = flags.json === true;
	parsed.acknowledgeGlobal = flags["acknowledge-global"] === true;
	parsed.purge = flags.purge === true;
	parsed.distill = flags.distill === true;
	if (typeof flags["from-evidence"] === "string") parsed.evidenceId = flags["from-evidence"];
	if (typeof flags["from-claim"] === "string") parsed.claimId = flags["from-claim"];
	if (typeof flags["from-handoff"] === "string") parsed.handoffPath = flags["from-handoff"];
	if (Array.isArray(flags.entry)) parsed.entryIds = [...flags.entry];
	if (typeof flags.scope === "string") {
		if (flags.scope !== "repo" && flags.scope !== "global" && flags.scope !== "runtime" && flags.scope !== "agent") {
			throw new Error("--scope requires repo, global, runtime, or agent");
		}
		parsed.scope = flags.scope;
	}
	if (typeof flags.repository === "string") parsed.repositoryPath = flags.repository;
	if (typeof flags.runtime === "string") parsed.runtimeId = flags.runtime;
	if (typeof flags.agent === "string") parsed.agentId = flags.agent;
	if (typeof flags.after === "string") parsed.after = flags.after;
	if (typeof flags.into === "string") parsed.into = flags.into;
	if (typeof flags.reason === "string") parsed.reason = flags.reason;
	if (typeof flags["approved-by"] === "string") {
		if (flags["approved-by"] !== "operator" && flags["approved-by"] !== "guardian") {
			throw new Error("--approved-by requires operator or guardian");
		}
		parsed.approvedBy = flags["approved-by"];
	}
	const { positional } = result;
	if (first === "approve" || first === "reject") {
		if (positional.length > 1) throw new Error(`unexpected memory ${first} argument: ${positional[1]}`);
		if (positional[0] !== undefined) parsed.memoryId = positional[0];
	} else if (first === "forget") {
		parsed.memoryIds = [...positional];
	} else if (first === "undo") {
		if (positional.length > 1) throw new Error(`unexpected memory undo argument: ${positional[1]}`);
		if (positional[0] !== undefined) parsed.decisionId = positional[0];
	} else if (positional.length > 0) {
		throw new Error(`unexpected memory argument: ${positional[0]}`);
	}
	if (parsed.command === "propose" && (parsed.evidenceId === undefined) === (parsed.claimId === undefined)) {
		throw new Error("propose requires one of --from-evidence <runId> or --from-claim <claim-id-prefix>");
	}
	if (parsed.claimId !== undefined && parsed.scope !== undefined) {
		throw new Error("--from-claim takes no scope options; the record is scoped to the claim's repository");
	}
	if (parsed.command === "promote" && parsed.handoffPath === undefined) {
		throw new Error("promote requires --from-handoff <path>");
	}
	if ((parsed.command === "approve" || parsed.command === "reject") && parsed.memoryId === undefined) {
		throw new Error(`${parsed.command} requires a memory id`);
	}
	if (parsed.command === "forget") {
		if (parsed.memoryIds.length === 0) throw new Error("forget requires at least one memory id");
		if (parsed.after !== undefined && parsed.into !== undefined) {
			throw new Error("forget cannot combine --after and --into");
		}
		if (parsed.purge && (parsed.after !== undefined || parsed.into !== undefined)) {
			throw new Error("--purge is valid only when dropping records directly");
		}
	}
	if (parsed.command === "undo" && parsed.decisionId === undefined) {
		throw new Error("undo requires a decision id");
	}
	if (parsed.command === "promote" && parsed.scope === undefined) {
		throw new Error("promote requires --scope <repo|global|runtime|agent>");
	}
	validateScopeArguments(parsed);
	return parsed;
}

function validateScopeArguments(parsed: ParsedMemoryArgs): void {
	const hasIdentityOption =
		parsed.repositoryPath !== undefined ||
		parsed.acknowledgeGlobal ||
		parsed.runtimeId !== undefined ||
		parsed.agentId !== undefined;
	if (parsed.scope === undefined) {
		if (hasIdentityOption) throw new Error("scope identity options require --scope");
		return;
	}
	if (parsed.scope === "repo") {
		if (parsed.repositoryPath === undefined)
			throw new Error("repo scope requires --repository <canonical-absolute-path>");
		if (parsed.acknowledgeGlobal || parsed.runtimeId !== undefined || parsed.agentId !== undefined) {
			throw new Error("repo scope accepts only --repository");
		}
		return;
	}
	if (parsed.scope === "global") {
		if (!parsed.acknowledgeGlobal) throw new Error("global scope requires --acknowledge-global");
		if (parsed.repositoryPath !== undefined || parsed.runtimeId !== undefined || parsed.agentId !== undefined) {
			throw new Error("global scope accepts only --acknowledge-global");
		}
		return;
	}
	if (parsed.scope === "runtime") {
		if (parsed.runtimeId === undefined) throw new Error("runtime scope requires --runtime <source-runtime-id>");
		if (parsed.repositoryPath !== undefined || parsed.acknowledgeGlobal || parsed.agentId !== undefined) {
			throw new Error("runtime scope accepts only --runtime");
		}
		return;
	}
	if (parsed.agentId === undefined) throw new Error("agent scope requires --agent <source-agent-id>");
	if (parsed.repositoryPath !== undefined || parsed.acknowledgeGlobal || parsed.runtimeId !== undefined) {
		throw new Error("agent scope accepts only --agent");
	}
}

export async function runMemoryCommand(args: ReadonlyArray<string>): Promise<number> {
	if (args[0] === "scratchpad") {
		return await runMemoryScratchpadCommand(args.slice(1));
	}
	let parsed: ParsedMemoryArgs;
	try {
		parsed = parseMemoryArgs(args);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		// Usage that accompanies an error goes to stderr with it; see the same
		// note in evidence.ts.
		process.stderr.write(HELP);
		return 2;
	}
	if (parsed.help) {
		process.stdout.write(HELP);
		return 0;
	}

	const dataDir = pancodeDataDir();
	try {
		if (parsed.command === "list") {
			const { records: stored, invalid } = await loadMemoryStore(dataDir);
			const { approvedBy } = parsed;
			const records = approvedBy === undefined ? stored : stored.filter((record) => memoryApprover(record) === approvedBy);
			const cleared = readClearedMemoryRegressions(dataDir);
			// An approved lesson whose cited command or span this checkout no longer holds is withheld from its prompts.
			const withheld = checkoutWithholding(process.cwd());
			// Records the validator set aside are absent from the listing; say so rather than look like data loss.
			if (invalid.length > 0)
				printNote(
					`${invalid.length} memory record${invalid.length === 1 ? "" : "s"} set aside as invalid: ${memoryStorePath(dataDir)}: ${invalid[0]?.issues[0] ?? "invalid record"}`,
				);
			if (parsed.json)
				process.stdout.write(
					`${JSON.stringify({ records: records.map((record) => publicMemoryRecord(record, cleared, withheld(record))), invalid })}\n`,
				);
			else {
				const pending = stored.filter((record) => memoryStatus(record) === "proposed").length;
				if (pending > 0)
					printNote(
						`${pending} memory record${pending === 1 ? "" : "s"} pending review; pancode memory approve <id> or reject <id>`,
					);
				renderMemoryList(records, cleared, withheld);
			}
			return 0;
		}
		if (parsed.command === "propose" && parsed.claimId !== undefined)
			return await proposeFromClaim(dataDir, parsed.claimId);
		if (parsed.command === "propose") {
			const evidenceId = parsed.evidenceId;
			if (evidenceId === undefined) {
				printError("propose requires --from-evidence <runId>");
				return 2;
			}
			// The ledger row words and scopes the lesson; the run's sealed evidence carries its claims (#434).
			const { openRunRegistry } = await import("../domains/dispatch/state.js");
			const row = openRunRegistry().get(evidenceId);
			const selection = scopeSelection(parsed);
			const flowRefusal = await evidenceFlowRefusal(
				evidenceId,
				selection?.scope === "repo" ? selection.repository.key : (row?.cwd ?? process.cwd()),
			);
			if (flowRefusal !== null) {
				printError(`${flowRefusal}; nothing was proposed`);
				return 1;
			}
			const result = await proposeMemoryFromEvidence(
				dataDir,
				pancodeStateDir(),
				evidenceId,
				{ task: row?.task ?? null, cwd: row?.cwd ?? null },
				selection,
			);
			renderProposal(result.record, result.created);
			return 0;
		}
		if (parsed.command === "promote") {
			const handoffPath = parsed.handoffPath;
			const selection = scopeSelection(parsed);
			if (handoffPath === undefined || selection === undefined) {
				printError("promote requires a handoff and explicit scope");
				return 2;
			}
			const snapshot = await readReviewedHandoff(handoffPath);
			const flowRefusal = promotionFlowRefusal(
				snapshot.source.sessionId,
				selection.scope === "repo" ? selection.repository.key : process.cwd(),
			);
			if (flowRefusal !== null) {
				printError(`${flowRefusal}; nothing was promoted`);
				return 1;
			}
			const entries = selectHandoffEntries(snapshot, parsed.entryIds);
			for (const entry of entries) {
				const result = await proposeMemoryPromotion(
					dataDir,
					{
						kind: "handoff-snapshot",
						sessionId: snapshot.source.sessionId,
						evidenceRefs: snapshot.source.evidenceRefs,
						runtimeIds: snapshot.source.runtimeIds,
						agentIds: snapshot.source.agentIds,
						entry: handoffTaskEntry(entry),
						redaction: {
							replacementCount: snapshot.redaction.replacementCount,
							sourceFields: snapshot.redaction.sourceFields,
						},
					},
					selection,
				);
				renderProposal(result.record, result.created);
			}
			return 0;
		}
		if (parsed.command === "approve") {
			const memoryId = parsed.memoryId;
			if (memoryId === undefined) {
				printError("approve requires a memory id");
				return 2;
			}
			const record = await approveMemoryRecord(dataDir, memoryId);
			printOk(`approved ${record.id}`);
			return 0;
		}
		if (parsed.command === "reject") {
			const memoryId = parsed.memoryId;
			if (memoryId === undefined) {
				printError("reject requires a memory id");
				return 2;
			}
			const record = await rejectMemoryRecord(dataDir, memoryId);
			const decisionId = readMemoryDecisions(dataDir, { recordId: record.id, op: "reject" }).at(-1)?.id;
			printOk(
				decisionId
					? `rejected ${record.id} (decision ${decisionId}; undo: pancode memory undo ${decisionId})`
					: `rejected ${record.id}`,
			);
			return 0;
		}
		if (parsed.command === "forget") {
			return await runMemoryForget(dataDir, parsed);
		}
		if (parsed.command === "undo") {
			const decisionId = parsed.decisionId;
			if (decisionId === undefined) {
				printError("undo requires a decision id");
				return 2;
			}
			const outcome = await undoForget(dataDir, decisionId, { actor: "operator", sessionId: null, surface: "cli" });
			if (parsed.json) process.stdout.write(`${JSON.stringify(outcome)}\n`);
			else renderUndoOutcome(decisionId, outcome);
			const restoredCount = (outcome.restored?.length ?? 0) + (outcome.updated?.length ?? 0);
			return restoredCount === 0 && outcome.refused.length > 0 ? 1 : 0;
		}
		if (parsed.command === "log") {
			const decisions = readMemoryDecisions(dataDir);
			if (parsed.json) process.stdout.write(`${JSON.stringify({ decisions })}\n`);
			else renderDecisionLog(decisions);
			return 0;
		}
		if (parsed.command === "consolidate") {
			const result = await consolidateMemory(dataDir, { cwd: process.cwd() });
			const waiting = parsed.distill
				? (await loadMemoryStore(dataDir)).records.filter(
						(record) => !record.approved && (record.supersedes?.length ?? 0) > 0,
					).length
				: 0;
			if (parsed.json) {
				process.stdout.write(
					`${JSON.stringify(parsed.distill ? { ...result, distillRequested: true, waitingProposals: waiting } : result)}\n`,
				);
			} else {
				renderConsolidation(result);
				if (parsed.distill) {
					printNote(
						waiting > 0
							? `${waiting} distillation proposal${waiting === 1 ? "" : "s"} waiting for review; run pancode memory list or open /memory`
							: "distillation proposals are generated when the background memory route runs at idle",
					);
				}
			}
			return 0;
		}
		printError("memory requires list, propose, promote, approve, reject, forget, undo, log, consolidate, or scratchpad");
		return 2;
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

type ScratchpadCommand = "list" | "export" | "clear";

interface ParsedScratchpadArgs {
	command?: ScratchpadCommand;
	id?: string;
	key?: string;
	yes: boolean;
	json: boolean;
	help: boolean;
}

const SCRATCHPAD_FLAGS = {
	list: {
		help: { kind: "boolean", short: "h" },
		json: { kind: "boolean" },
	},
	export: {
		help: { kind: "boolean", short: "h" },
	},
	clear: {
		help: { kind: "boolean", short: "h" },
		id: { kind: "value" },
		key: { kind: "value" },
		yes: { kind: "boolean" },
		json: { kind: "boolean" },
	},
} as const satisfies Record<ScratchpadCommand, FlagDeclarations>;

function isScratchpadCommand(value: string): value is ScratchpadCommand {
	return Object.hasOwn(SCRATCHPAD_FLAGS, value);
}

function parseScratchpadArgs(args: ReadonlyArray<string>): ParsedScratchpadArgs {
	const parsed: ParsedScratchpadArgs = {
		yes: false,
		json: false,
		help: false,
	};
	const first = args[0];
	if (first === undefined) {
		throw new Error("memory scratchpad requires list, export, or clear");
	}
	if (first === "--help" || first === "-h") {
		parsed.help = true;
		return parsed;
	}
	if (!isScratchpadCommand(first)) {
		throw new Error(`unknown memory scratchpad command: ${first}`);
	}
	parsed.command = first;
	const result = parseCommandFlags(args.slice(1), SCRATCHPAD_FLAGS[first]);
	if (!result.ok) throw new Error(result.message);
	const flags = result.flags as Record<string, string | boolean | string[] | undefined>;
	if (flags.help === true) {
		parsed.help = true;
		return parsed;
	}
	if (result.positional.length > 0) {
		throw new Error(`unexpected memory scratchpad ${first} argument: ${result.positional[0]}`);
	}
	parsed.json = flags.json === true;
	parsed.yes = flags.yes === true;
	if (typeof flags.id === "string") parsed.id = flags.id;
	if (typeof flags.key === "string") parsed.key = flags.key;
	if (parsed.command === "clear") {
		if (parsed.id !== undefined && parsed.key !== undefined) {
			throw new Error("scratchpad clear cannot combine --id and --key");
		}
		if (parsed.id === undefined && parsed.key === undefined && !parsed.yes) {
			throw new Error("whole-repository scratchpad clear requires --yes (or specify --id <id> or --key <key>)");
		}
	}
	return parsed;
}

async function runMemoryScratchpadCommand(args: ReadonlyArray<string>): Promise<number> {
	let parsed: ParsedScratchpadArgs;
	try {
		parsed = parseScratchpadArgs(args);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		process.stderr.write(SCRATCHPAD_HELP);
		return 2;
	}
	if (parsed.help) {
		process.stdout.write(SCRATCHPAD_HELP);
		return 0;
	}

	try {
		if (parsed.command === "list") {
			const result = listScratchpadEntries(process.cwd());
			if (parsed.json) {
				process.stdout.write(
					`${JSON.stringify({ repository: result.repository, path: result.path, entries: result.entries }, null, 2)}\n`,
				);
			} else {
				renderScratchpadList(result.entries);
			}
			return 0;
		}
		if (parsed.command === "export") {
			const result = exportScratchpadEntries(process.cwd());
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			return 0;
		}
		if (parsed.command === "clear") {
			const result = await clearScratchpadEntries(process.cwd(), {
				...(parsed.id !== undefined ? { id: parsed.id } : {}),
				...(parsed.key !== undefined ? { key: parsed.key } : {}),
				...(parsed.yes ? { confirm: true } : {}),
			});
			if (parsed.json) {
				process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			} else {
				renderScratchpadClear(parsed, result);
			}
			return 0;
		}
		printError("memory scratchpad requires list, export, or clear");
		return 2;
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

function renderScratchpadList(entries: ReadonlyArray<ScratchpadEntry>): void {
	if (entries.length === 0) {
		process.stdout.write("No active scratchpad entries for this repository.\n");
		return;
	}
	process.stdout.write(`${entries.length} active scratchpad entr${entries.length === 1 ? "y" : "ies"}\n\n`);
	for (const entry of entries) {
		process.stdout.write(`${entry.id}  key=${entry.key}\n`);
		process.stdout.write(`  updatedAt: ${entry.updatedAt}\n`);
		process.stdout.write(`  expiresAt: ${entry.expiresAt}\n`);
		process.stdout.write(`  text: ${entry.text}\n`);
	}
}

function renderScratchpadClear(parsed: ParsedScratchpadArgs, result: ScratchpadClearResult): void {
	if (result.wasCorrupt) {
		printOk(`cleared corrupt scratchpad store at ${result.path}`);
		return;
	}
	if (result.cleared && result.entry !== undefined) {
		printOk(`cleared scratchpad entry ${result.entry.id} (${result.entry.key})`);
		return;
	}
	if (result.cleared) {
		printOk(
			`cleared ${result.removedCount} scratchpad entr${result.removedCount === 1 ? "y" : "ies"} for ${result.repository.root}`,
		);
		return;
	}
	if (parsed.id !== undefined) {
		process.stdout.write(`No active scratchpad entry matched id ${parsed.id}.\n`);
		return;
	}
	if (parsed.key !== undefined) {
		process.stdout.write(`No active scratchpad entry matched key ${parsed.key}.\n`);
		return;
	}
	process.stdout.write(`No scratchpad store file existed for ${result.repository.root}.\n`);
}

function renderConsolidation(result: MemoryConsolidation): void {
	process.stdout.write(
		`memory consolidate: scanned ${result.scanned}, merged ${result.merged}, demoted ${result.demoted}, withheld ${result.withheld}, dropped ${result.dropped}${result.changed ? "" : "; nothing changed"}\n`,
	);
	for (const item of result.items) {
		const detail =
			item.action === "merged"
				? ` into ${item.into ?? "?"}`
				: item.action === "withheld"
					? `: ${item.reason ?? ""}; its operator approval stands`
					: item.reason === undefined
						? ""
						: `: ${item.reason}`;
		process.stdout.write(`  ${item.action} ${item.id}${detail}\n`);
	}
}

function scopeSelection(parsed: ParsedMemoryArgs): MemoryScopeSelection | undefined {
	if (parsed.scope === undefined) return undefined;
	if (parsed.scope === "repo") {
		const repositoryPath = parsed.repositoryPath;
		if (repositoryPath === undefined) throw new Error("repo scope requires --repository");
		const repository = canonicalMemoryRepositoryIdentity(repositoryPath);
		if (repository === null || repository.key !== repositoryPath) {
			throw new Error("--repository must be an existing canonical absolute repository path");
		}
		return { scope: "repo", repository };
	}
	if (parsed.scope === "global") {
		if (!parsed.acknowledgeGlobal) throw new Error("global scope requires --acknowledge-global");
		return { scope: "global", acknowledgeGlobal: true };
	}
	if (parsed.scope === "runtime") {
		if (parsed.runtimeId === undefined) throw new Error("runtime scope requires --runtime");
		return { scope: "runtime", runtime: memoryRuntimeIdentity(parsed.runtimeId) };
	}
	if (parsed.agentId === undefined) throw new Error("agent scope requires --agent");
	return { scope: "agent", agent: memoryAgentIdentity(parsed.agentId) };
}

/**
 * A record has no flow label and reaches every later route, so a restricted source promotes nothing. The same answer as
 * `/memory seed`: any workspace's session is found by id, and under source rules a source that cannot be read is refused.
 */
function promotionFlowRefusal(sessionId: string, cwd: string): string | null {
	let turns: ReadonlyArray<unknown>;
	try {
		turns = openSession(sessionId).turns();
	} catch (error) {
		if (!projectDeclaresFlowRules(cwd)) return null;
		const why = error instanceof Error ? error.message : String(error);
		return `the information-flow provenance of source session ${sessionId} cannot be read (${why}), and this project declares source rules`;
	}
	const restricted = turns.some((raw) => {
		const entry = raw as { kind?: unknown; customType?: unknown } | null;
		return entry?.kind === "custom" && entry.customType === FLOW_RESTRICTION_ENTRY_TYPE;
	});
	return restricted ? `session ${sessionId} carries an information-flow restriction` : null;
}

/**
 * A lesson from evidence words the run's task and findings, and a record has no flow label. The run's settled record holds
 * what the run carried, and its dispatching session answers as a promotion's source does.
 */
/**
 * Propose a record resting on one claim (#406). The claim's own source decides the flow check, as for any proposal:
 * a host-verified claim is checked through its run, a verify claim through its session.
 */
async function proposeFromClaim(dataDir: string, prefix: string): Promise<number> {
	if (!/^[0-9a-f]{4,64}$/u.test(prefix)) {
		printError("--from-claim needs an id prefix of at least 4 hex characters");
		return 2;
	}
	const project = claimsProjectRoot(process.cwd());
	const read = readClaims(project);
	const matches = read.records.filter((claim) => claim.id.startsWith(prefix));
	const [claim] = matches;
	// An imported claim is another project's lead, inferred here (#406): it never backs a lesson in this project.
	if (
		claim === undefined &&
		read.imports.some((record) => record.claim.id.startsWith(prefix) || record.id.startsWith(prefix))
	) {
		printError(
			`claim '${prefix}' was imported from another project and is inferred here; only a claim this project's own checks recorded can back a memory. Run the check here first.`,
		);
		return 1;
	}
	if (claim === undefined || matches.length > 1) {
		printError(
			claim === undefined
				? `no claim in ${project} has an id starting '${prefix}'`
				: `'${prefix}' matches ${matches.length} claims; give more of the id`,
		);
		return 1;
	}
	// A host-verification claim its cited run's seal does not hold is a log line, not evidence (D3-4).
	const seal = claimSealReader()(claim);
	if (seal.state === "unverified") {
		printError(`claim ${claim.id.slice(0, 12)} is unverified: ${seal.reason}; nothing was proposed`);
		return 1;
	}
	const source = claim.source;
	const flowRefusal =
		source.channel === "host-verification"
			? await evidenceFlowRefusal(source.runId, project)
			: source.sessionId === null
				? null
				: promotionFlowRefusal(source.sessionId, project);
	if (flowRefusal !== null) {
		printError(`${flowRefusal}; nothing was proposed`);
		return 1;
	}
	const result = await proposeMemoryFromClaim(dataDir, {
		claimId: claim.id,
		text: claim.text,
		check: claim.keys.check,
		project,
		at: claim.at,
	});
	renderProposal(result.record, result.created);
	return 0;
}

async function evidenceFlowRefusal(runId: string, cwd: string): Promise<string | null> {
	const flow = await inspectRunFlowProvenance(pancodeStateDir(), runId);
	if (flow.restricted) return `run ${runId} carries an information-flow restriction`;
	if (!flow.known && projectDeclaresFlowRules(cwd))
		return `the information-flow provenance of run ${runId} cannot be read, and this project declares source rules`;
	return flow.sessionId === null ? null : promotionFlowRefusal(flow.sessionId, cwd);
}

async function readReviewedHandoff(path: string): Promise<ReviewedTaskMemoryHandoffSnapshot> {
	const info = await stat(path);
	if (!info.isFile()) throw new Error(`task-memory handoff is not a file: ${path}`);
	if (info.size > 1_000_000) throw new Error(`task-memory handoff exceeds 1000000 bytes: ${path}`);
	const snapshot = parseTaskMemoryHandoffSnapshot(await readFile(path, "utf8"));
	if (snapshot === null) throw new Error(`task-memory handoff is invalid: ${path}`);
	return snapshot;
}

interface SelectedHandoffEntry {
	kind: "knowledge" | "procedural";
	entry: TaskMemoryHandoffEntry;
}

function selectHandoffEntries(
	snapshot: ReviewedTaskMemoryHandoffSnapshot,
	entryIds: ReadonlyArray<string>,
): SelectedHandoffEntry[] {
	const entries: SelectedHandoffEntry[] = [
		...snapshot.knowledge.map((entry) => ({ kind: "knowledge" as const, entry })),
		...snapshot.procedural.map((entry) => ({ kind: "procedural" as const, entry })),
	];
	if (entries.length === 0) throw new Error("task-memory handoff contains no promotable entries");
	if (entryIds.length === 0) return entries;
	const requested = new Set(entryIds);
	const selected = entries.filter(({ entry }) => requested.has(entry.id));
	const missing = [...requested].filter((id) => !selected.some(({ entry }) => entry.id === id));
	if (missing.length > 0) throw new Error(`task-memory handoff entry not found: ${missing.join(", ")}`);
	return selected;
}

function handoffTaskEntry(selected: SelectedHandoffEntry): {
	id: string;
	kind: "knowledge" | "procedural";
	content: string;
	createdAt: string;
	lastTouchedAt: string;
	injectionCount: number;
} {
	const createdAt = selected.entry.createdAt;
	const lastTouchedAt = selected.entry.lastTouchedAt;
	if (createdAt === undefined || lastTouchedAt === undefined) {
		throw new Error(`task-memory handoff entry lacks timestamps: ${selected.entry.id}`);
	}
	return {
		id: selected.entry.id,
		kind: selected.kind,
		content: selected.entry.content,
		createdAt,
		lastTouchedAt,
		injectionCount: selected.entry.injectionCount,
	};
}

function renderProposal(record: MemoryRecord, created: boolean): void {
	process.stdout.write(`memory: ${record.id}\n`);
	process.stdout.write(`status: ${created ? "proposed" : memoryStatus(record)}\n`);
	process.stdout.write(`scope: ${record.scope}\n`);
	if (record.repository !== undefined) process.stdout.write(`repository: ${record.repository.key}\n`);
	if (record.runtime !== undefined) process.stdout.write(`runtime: ${record.runtime.key}\n`);
	if (record.agent !== undefined) process.stdout.write(`agent: ${record.agent.key}\n`);
	process.stdout.write(`key: ${record.key}\n`);
	process.stdout.write(`evidence: ${record.evidenceRefs.join(", ")}\n`);
	process.stdout.write(`confidence: ${record.confidence.toFixed(2)}\n`);
	process.stdout.write(`lesson: ${record.lesson}\n`);
	if (record.provenance !== undefined) {
		process.stdout.write(`source: ${record.provenance.sourceKind}\n`);
		if (record.provenance.sourceSessionId !== undefined) {
			process.stdout.write(`source-session: ${record.provenance.sourceSessionId}\n`);
		}
		if (record.provenance.sourceEntryId !== undefined) {
			process.stdout.write(`source-entry: ${record.provenance.sourceEntryId}\n`);
		}
		if (record.provenance.redaction !== undefined) {
			process.stdout.write(
				`redaction: ${record.provenance.redaction.replacementCount} replacement${record.provenance.redaction.replacementCount === 1 ? "" : "s"}; fields=${record.provenance.redaction.sourceFields.join(",") || "none"}\n`,
			);
		}
	}
	process.stdout.write(`review: pancode memory approve ${record.id}\n`);
}

/**
 * Who let an approved record into the prompt; null for one that is not approved. A record approved before approvals
 * were stamped was reviewed by a person, the reading `projectKeptLesson` gives it.
 */
function memoryApprover(record: MemoryRecord): MemoryApprover | null {
	if (!record.approved) return null;
	return record.approval?.by ?? "operator";
}

async function runMemoryForget(dataDir: string, parsed: ParsedMemoryArgs): Promise<number> {
	let mode: ForgetRequest["mode"] = "drop";
	let expiresAt: string | undefined;
	let into: ForgetRequest["into"] | undefined;
	let defaultReason = parsed.purge ? "operator forgot with --purge" : "operator forgot";

	if (parsed.after !== undefined) {
		const ms = parseAfterDurationMs(parsed.after);
		if (ms === null) {
			printError(`invalid --after duration "${parsed.after}"; use e.g. 7d, 24h, 2w, or a positive number of days`);
			return 2;
		}
		mode = "expire";
		expiresAt = new Date(Date.now() + ms).toISOString();
		defaultReason = `operator set expiry (--after ${parsed.after})`;
	} else if (parsed.into !== undefined) {
		const lesson = parsed.into.trim();
		if (lesson.length === 0) {
			printError("--into requires non-empty text");
			return 2;
		}
		if (operatorStatementHoldsSecret(lesson)) {
			printError(OPERATOR_SECRET_REFUSAL);
			return 1;
		}
		if (lesson.length > OPERATOR_STATEMENT_MAX_CHARS) {
			printError(`--into text exceeds ${OPERATOR_STATEMENT_MAX_CHARS} characters (${lesson.length})`);
			return 2;
		}
		mode = "consolidate";
		into = { lesson, distilledBy: "operator" };
		defaultReason = "operator distilled records";
	}

	const ids = [...new Set(parsed.memoryIds)];
	const { records } = await loadMemoryStore(dataDir);
	const byId = new Map(records.map((record) => [record.id, record]));
	const expect: Record<string, string> = {};
	for (const id of ids) {
		const found = byId.get(id);
		if (found !== undefined) expect[id] = memoryRevision(found);
	}

	const outcome = await forgetMemory(dataDir, {
		ids,
		mode,
		by: { actor: "operator", sessionId: null, surface: "cli" },
		reason: parsed.reason ?? defaultReason,
		...(parsed.purge ? { purge: true } : {}),
		...(expiresAt !== undefined ? { expiresAt } : {}),
		...(into !== undefined ? { into } : {}),
		...(Object.keys(expect).length > 0 ? { expect } : {}),
	});

	if (parsed.json) {
		process.stdout.write(`${JSON.stringify(outcome)}\n`);
	} else {
		renderForgetOutcome(mode, parsed.purge, expiresAt, outcome);
	}
	const changed = outcome.dropped.length > 0 || (outcome.updated?.length ?? 0) > 0 || outcome.created !== undefined;
	return !changed && outcome.refused.length > 0 ? 1 : 0;
}

function renderForgetOutcome(
	mode: ForgetRequest["mode"],
	purge: boolean,
	expiresAt: string | undefined,
	outcome: ForgetOutcome,
): void {
	if (mode === "expire") {
		const updated = outcome.updated ?? [];
		if (updated.length > 0) {
			printOk(
				`scheduled expiry at ${expiresAt ?? "now"} for ${updated.join(", ")}${outcome.decisionId ? ` (decision ${outcome.decisionId})` : ""}`,
			);
		}
	} else if (mode === "consolidate") {
		if (outcome.created !== undefined) {
			printOk(
				`distilled ${outcome.dropped.length} record${outcome.dropped.length === 1 ? "" : "s"} into ${outcome.created.id}${outcome.decisionId ? ` (decision ${outcome.decisionId}; undo: pancode memory undo ${outcome.decisionId})` : ""}`,
			);
		}
	} else if (outcome.dropped.length > 0) {
		const suffix = purge
			? " (purged; cannot be undone)"
			: outcome.decisionId
				? ` (decision ${outcome.decisionId}; undo: pancode memory undo ${outcome.decisionId})`
				: "";
		printOk(`forgot ${outcome.dropped.join(", ")}${suffix}`);
	}
	for (const refusal of outcome.refused) {
		printError(`refused ${refusal.id}: ${refusal.why}`);
	}
}

function renderUndoOutcome(decisionId: string, outcome: ForgetOutcome): void {
	const restored = outcome.restored ?? [];
	const updated = outcome.updated ?? [];
	const total = restored.length + updated.length;
	if (total > 0) {
		const parts: string[] = [];
		if (restored.length > 0) parts.push(`restored ${restored.join(", ")}`);
		if (updated.length > 0) parts.push(`updated ${updated.join(", ")}`);
		if (outcome.dropped.length > 0) parts.push(`removed ${outcome.dropped.join(", ")}`);
		printOk(`undid ${decisionId}: ${parts.join("; ")}`);
	}
	for (const refusal of outcome.refused) {
		printError(`undo ${refusal.id}: ${refusal.why}`);
	}
}

function renderDecisionLog(decisions: ReadonlyArray<MemoryDecision>): void {
	process.stdout.write(`${decisions.length} memory decision${decisions.length === 1 ? "" : "s"}\n`);
	if (decisions.length === 0) return;
	process.stdout.write("\n");
	for (const decision of [...decisions].reverse()) {
		const ids = decision.items.map((item) => item.id).join(", ");
		const tags = [
			decision.purged ? "purged" : null,
			decision.into ? `into=${decision.into}` : null,
			decision.undoes ? `undoes=${decision.undoes}` : null,
		]
			.filter((tag) => tag !== null)
			.join(" ");
		process.stdout.write(
			`${decision.id.padEnd(21)}${decision.op.padEnd(10)}${decision.at}  ${decision.by.actor}/${decision.by.surface}${tags ? `  ${tags}` : ""}\n`,
		);
		if (ids.length > 0) process.stdout.write(`  records: ${ids}\n`);
		if (decision.reason.length > 0) process.stdout.write(`  reason: ${decision.reason}\n`);
		if (decision.clearedRegressions && decision.clearedRegressions.length > 0) {
			for (const regression of decision.clearedRegressions) {
				process.stdout.write(`  cleared regression: ${regression}\n`);
			}
		}
	}
}

/**
 * The fields a reviewer decides on, for `memory list --json`; absent optionals stay absent. Open regressions say why a
 * record is out of the prompt, and the regressions an operator re-approval cleared stay listed (#406), so a reader of
 * the JSON sees a record was once contradicted just as the text listing shows it.
 */
function publicMemoryRecord(
	record: MemoryRecord,
	cleared: ReadonlyArray<ClearedMemoryRegressions>,
	withheld: string | null,
) {
	const clearings = cleared.filter((entry) => entry.id === record.id);
	return {
		id: record.id,
		scope: record.scope,
		key: record.key,
		lesson: record.lesson,
		appliesWhen: record.appliesWhen,
		avoidWhen: record.avoidWhen,
		confidence: record.confidence,
		evidenceRefs: record.evidenceRefs,
		createdAt: record.createdAt,
		approved: record.approved,
		...(record.approved && record.approval !== undefined ? { approval: { ...record.approval } } : {}),
		...(withheld !== null ? { withheld } : {}),
		...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
		...(record.repository !== undefined ? { repository: record.repository } : {}),
		...(record.claim !== undefined ? { claim: record.claim } : {}),
		...(record.supersedes !== undefined && record.supersedes.length > 0
			? { supersedes: record.supersedes.map((item) => ({ ...item })) }
			: {}),
		...(record.provenance?.distilledFrom !== undefined && record.provenance.distilledFrom.length > 0
			? {
					distilledFrom: record.provenance.distilledFrom.map((item) => ({ ...item })),
					...(record.provenance.distilledBy !== undefined ? { distilledBy: record.provenance.distilledBy } : {}),
				}
			: {}),
		...(record.revisions !== undefined ? { revisions: record.revisions.map((item) => ({ ...item })) } : {}),
		...(record.deliveredCount !== undefined && record.deliveredCount > 0
			? { deliveredCount: record.deliveredCount }
			: {}),
		...(record.lastDeliveredAt !== undefined ? { lastDeliveredAt: record.lastDeliveredAt } : {}),
		...(record.regressions !== undefined && record.regressions.length > 0
			? { regressions: [...record.regressions] }
			: {}),
		...(clearings.length > 0
			? {
					regressionsCleared: clearings.map((entry) => ({
						at: entry.at,
						by: entry.by,
						regressions: [...entry.regressions],
					})),
				}
			: {}),
	};
}

function renderMemoryList(
	records: ReadonlyArray<MemoryRecord>,
	cleared: ReadonlyArray<ClearedMemoryRegressions>,
	withheld: (record: MemoryRecord) => string | null,
): void {
	process.stdout.write(`${records.length} memory record${records.length === 1 ? "" : "s"}\n`);
	if (records.length === 0) return;
	process.stdout.write("\n");
	for (const record of records) {
		process.stdout.write(
			[
				record.id.padEnd(21),
				(withheld(record) === null ? memoryStatus(record) : "withheld").padEnd(10),
				record.scope.padEnd(13),
				`confidence=${record.confidence.toFixed(2)}`.padEnd(16),
				`evidence=${record.evidenceRefs.join(",")}`,
			].join(""),
		);
		process.stdout.write("\n");
		process.stdout.write(`  key: ${record.key}\n`);
		process.stdout.write(`  lesson: ${record.lesson}\n`);
		if (!record.approved && record.supersedes !== undefined && record.supersedes.length > 0) {
			process.stdout.write(
				`  proposal: replaces ${record.supersedes.length} record${record.supersedes.length === 1 ? "" : "s"} (${record.supersedes.map((item) => item.id).join(", ")})\n`,
			);
		}
		if (record.expiresAt !== undefined) process.stdout.write(`  expires: ${record.expiresAt}\n`);
		if (record.approved && record.approval !== undefined)
			process.stdout.write(`  approved by ${record.approval.by} at ${record.approval.at}\n`);
		const reason = withheld(record);
		if (reason !== null) process.stdout.write(`  withheld from prompts in this checkout: ${reason}\n`);
		// A record with a regression is out of the prompt and recall; say why, since approve clears it.
		for (const regression of record.regressions ?? []) process.stdout.write(`  regression: ${regression}\n`);
		// Re-approval clears regressions from the record; the clearing is kept so the history stays visible.
		for (const entry of cleared.filter((item) => item.id === record.id))
			for (const regression of entry.regressions)
				process.stdout.write(`  cleared by operator approval ${entry.at}: ${regression}\n`);
	}
}
