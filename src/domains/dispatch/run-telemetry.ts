// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import { writeDiagnostic } from "../../core/diagnostics.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import {
	emptySandboxLaunchTally,
	type SandboxLaunchTally,
	tallySandboxLaunch,
} from "../../core/sandbox/launch-record.js";
import { StateFileLockTimeoutError, stateLockIsAbandoned } from "../../core/state-file-lock.js";
import type { RunOwnerTelemetryContext, TelemetryContext } from "../../core/telemetry/context.js";
import { isRunOwnerTelemetryContext } from "../../core/telemetry/context.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import type { EventPayload } from "../../core/telemetry/events.js";
import { readWorkerTelemetryFrame } from "../../core/telemetry/forwarder.js";
import { telemetryHub } from "../../core/telemetry/hub.js";
import type { StructuralRunFeedBody } from "../../core/telemetry/run-schemas.js";
import { RUN_FEED_EVENTS, RUN_FEED_OUTCOMES } from "../../core/telemetry/run-schemas.js";
import { pancodeStateDir } from "../../core/xdg.js";
import type { RunAssessmentContext } from "../evidence/assessment.js";
import type { CallJournal } from "../telemetry/call-journal.js";
import {
	type RepairSealedScopeResult,
	repairSealedScopeDescriptors,
	SealedScopeError,
	telemetryJournalPath,
} from "../telemetry/index.js";
import type { RunEventJournalBody } from "./run-event-journal.js";
import type { RunFeedPosition } from "./run-feed.js";
import type { RunSettlement } from "./run-settlement.js";
import { runSettledRecord } from "./run-settlement.js";

export interface RunTelemetryJournal {
	context: RunOwnerTelemetryContext;
	closed: boolean;
	/**
	 * False when the frame is refused. The journal records its own reason: an invalid frame leaves an invalid-record
	 * gap, a refused enqueue the writer's own writer-drop gap, and a closed journal can write nothing (#434).
	 */
	worker(frame: unknown): boolean;
	/** Host settlements for attempts the worker started and never settled (#434). */
	settleCalls(records: readonly TelemetryRecord<"call.settled">[]): void;
	linkSession(context: TelemetryContext): void;
	gap(reason: "invalid-record" | "writer-drop", count?: number): void;
	/**
	 * The run's one terminal accountability record, written beside its call facts once its result object is stored, so
	 * the seal covers both (#425, #434). Resolves once the record is durable; a close waits for it too.
	 */
	settle(settlement: RunSettlement): Promise<void>;
	/** The settlement this journal durably recorded, once its settle resolved; undefined before then. */
	landed(): RunSettlement | undefined;
	/** The run's sandbox launches as its forwarded `sandbox.launched` records tell them (sandbox P6). */
	sandboxLaunches(): SandboxLaunchTally;
	/** A channel failure the host saw, after exit included; a closed journal records nothing (#425). */
	channel(data: EventPayload<"worker.channel_failed">): void;
	/** `position` is where the run's feed.jsonl put this row: its seq, and any truncation marker it wrote (C-29). */
	feed(body: RunEventJournalBody, capBytes: number, position?: RunFeedPosition): void;
	flush(): Promise<void>;
	close(): Promise<void>;
}

/** Select structural fields; prose and free-text details stay in existing output artifacts (#434). */
function structuralFeed(body: RunEventJournalBody): StructuralRunFeedBody | null {
	const outcome = (value: string) => RUN_FEED_OUTCOMES.find((known) => known === value) ?? "unknown";
	switch (body.kind) {
		case "open":
			return { kind: body.kind, runId: body.runId, agentId: body.agentId };
		case "terminal":
			return { kind: body.kind, outcome: outcome(body.outcome) };
		case "result":
			return {
				kind: body.kind,
				outcome: outcome(body.outcome),
				exitCode: body.exitCode,
				...(body.attemptRunId !== undefined ? { attemptRunId: body.attemptRunId } : {}),
			};
		case "journal_truncated":
			return { kind: body.kind, reason: "per-run size cap", droppedFromSeq: body.droppedFromSeq };
		case "event":
			if (
				body.type === "text" ||
				body.type === "text_delta" ||
				body.type === "thinking_delta" ||
				body.type === "pancode_model_call"
			)
				return null;
			return {
				kind: body.kind,
				type: RUN_FEED_EVENTS.find((known) => known === body.type) ?? "unknown",
				...(body.tool !== undefined ? { tool: body.tool } : {}),
				...(body.callId !== undefined ? { callId: body.callId } : {}),
				...(body.outcome !== undefined ? { outcome: body.outcome } : {}),
				...(body.durationMs !== undefined ? { durationMs: body.durationMs } : {}),
			};
	}
}

const journals = new Map<string, RunTelemetryJournal>();

/** Display and call producers share the run's single writer (#434). */
export function runTelemetryJournal(runId: string): RunTelemetryJournal | undefined {
	return journals.get(runId);
}

const opening = new Map<string, Promise<RunTelemetryJournal>>();
/** Every attempt opens a journal before it spawns, so the package versions are read once per process (#434). */
let writerVersions: Promise<{ pancodeVersion: string; piVersion: string }> | undefined;

export function openRunTelemetry(context: RunOwnerTelemetryContext, directory: string): Promise<RunTelemetryJournal> {
	const pending = opening.get(context.runId);
	if (pending)
		return pending.then((journal) => {
			if (JSON.stringify(journal.context) !== JSON.stringify(context)) throw new Error("run telemetry owner changed");
			return journal;
		});
	const ready = openOwnedRunTelemetry(context, directory).finally(() => opening.delete(context.runId));
	opening.set(context.runId, ready);
	return ready;
}

/**
 * Journal the run.settled a run's host died before writing, from recovery's verdict, and seal the run. Only a journal
 * that exists is written, under the owner context its own run records carry, so its turn stops reading as running
 * (#425, #434). A run whose host died after run.settled but before its seal keeps that settlement and gets the seal.
 * Two starts at once both find the run; the one that comes second leaves the journal to the first.
 */
export function settleOrphanedRunJournal(directory: string, settlement: RunSettlement): Promise<void> {
	return completeRunJournal(directory, settlement, true);
}

/**
 * Seal a terminal run whose journal is not sealed. A journal holding run.settled keeps it: its host died between the
 * settlement and the seal. One without run.settled gets `settlement`, the correcting record the run's terminal row
 * states, so the journal no longer reads as a run that never ended; with none it is left alone. A fleet root never
 * settles, so its journal is sealed as it stands: the seal proves the command results in it and says nothing about how
 * the root ended. A journal whose writer another live process holds is left to that owner, which seals it itself (#434).
 */
export function sealTerminalRunJournal(directory: string, settlement: RunSettlement | null): Promise<void> {
	return completeRunJournal(directory, settlement, true);
}

/**
 * Idempotently repair a run journal's terminal seal on crash recovery (#41):
 *   - If `run.sealed` is already the terminal record in `journal.jsonl`, repairs missing
 *     `sealed.json` and/or `bundle.json` without appending a second `run.sealed` or overwriting conflicts.
 *   - If `run.settled` exists without a terminal `run.sealed`, seals the scope once.
 *   - If neither `run.settled` nor `run.sealed` exists, leaves the journal untouched (`not-sealed`).
 */
export async function repairRunJournalSeal(directory: string, ownerMayLive = false): Promise<RepairSealedScopeResult> {
	const repaired = await repairSealedScopeDescriptors(directory, { ownerMayLive });
	if (repaired.status !== "not-sealed") return repaired;
	await completeRunJournal(directory, null, ownerMayLive);
	return repairSealedScopeDescriptors(directory, { ownerMayLive });
}

async function completeRunJournal(
	directory: string,
	settlement: RunSettlement | null,
	ownerMayLive = false,
): Promise<void> {
	const { openCallJournal, readCallJournal } = await import("../telemetry/call-journal.js");
	const read = await readCallJournal(directory);
	const settledRecords = read.records.filter(({ record }) => record.k === "run.settled");
	if (settledRecords.length > 1) {
		throw new Error(`run journal holds ${settledRecords.length} run.settled records; refusing duplicate settlement`);
	}
	if (read.records.at(-1)?.record.k === "run.sealed") {
		const repaired = await repairSealedScopeDescriptors(directory, { ownerMayLive });
		if (repaired.status === "conflict") {
			throw new Error(`run journal seal conflict: ${repaired.reason}`);
		}
		if (repaired.status === "already-sealed" || repaired.status === "repaired" || repaired.status === "locked") {
			return;
		}
	}
	const contexts = read.records.map(({ record }) => record.ctx);
	const owner = contexts.find(isRunOwnerTelemetryContext);
	if (owner !== undefined && settledRecords.length === 0 && settlement === null) return;
	const context = owner ?? contexts.find(({ agent, runId }) => agent.role === "coordinator" && agent.id === runId);
	if (!context) return;
	// The run's owner is gone, so this one record gets a writer of its own rather than the run's owned journal.
	let writer: CallJournal;
	try {
		writer = await openCallJournal({ directory, context, writer: await pancodeWriterVersions(), keepSealed: true });
	} catch (error) {
		// Another start sealed the run since the read above.
		if (error instanceof SealedScopeError) return;
		const held =
			error instanceof StateFileLockTimeoutError && !stateLockIsAbandoned(`${telemetryJournalPath(directory)}.lock`);
		if (ownerMayLive && held) return;
		throw error;
	}
	// Read again under the lock: another start may have settled the run meanwhile, and a second run.settled is refused
	// by every later read.
	const { records } = await readCallJournal(directory);
	if (settlement && !records.some(({ record }) => record.k === "run.settled")) {
		try {
			const result = await writer.storeObject("run-result", settlement.result);
			const data = runSettledRecord(settlement, result);
			const before = writer.health();
			writer.enqueue({ kind: "run.settled", data, ctx: context, wallMs: Date.now(), mono: performance.now() });
			await writer.flush();
			const after = writer.health();
			if (after.writeErrors > before.writeErrors || after.invalid > before.invalid)
				throw new Error("run.settled was not persisted");
			telemetryHub().publish("run.settled", data, context);
		} catch (error) {
			// No result object, no settlement: the scope stays unsealed rather than citing content that is not on disk.
			await writer.close();
			throw error;
		}
	}
	// A host that died after run.settled left no assessment; recovery assesses what the journal holds (#434).
	if (owner !== undefined && !records.some(({ record }) => record.k === "evidence.assessed"))
		await journalAssessment(writer, directory, owner, settlement?.assessment ?? null);
	// The recovered terminal is the run's terminal, so it seals the run scope (#434).
	await sealAndClose(writer);
}

/**
 * Journal the run's assessment after its run.settled and before its seal, so the seal covers it (#434). Best effort:
 * a run whose assessment cannot be built or stored still seals, and readers see it as not assessed.
 */
async function journalAssessment(
	writer: CallJournal,
	directory: string,
	context: RunOwnerTelemetryContext,
	assessment: RunAssessmentContext | null,
): Promise<void> {
	try {
		await writer.flush();
		const [{ readCallJournal }, { gatherRunAssessment }] = await Promise.all([
			import("../telemetry/call-journal.js"),
			import("../evidence/index.js"),
		]);
		const records = (await readCallJournal(directory)).records.map(({ record }) => record);
		const assessed = await gatherRunAssessment(pancodeStateDir(), context.runId, records, assessment);
		if (assessed === null) return;
		const text = await writer.storeObject("evidence-findings", assessed.text);
		if (!telemetryHub().emit("evidence.assessed", { runId: context.runId, ...assessed.data, text }, context))
			throw new Error("assessment record refused");
		await writer.flush();
	} catch {
		writeDiagnostic("[pancode:telemetry] run assessment could not be journaled; the run seals without one\n");
	}
}

/** Seal a run scope at its terminal and close its writer; a seal that did not land rejects after the close (#434). */
async function sealAndClose(writer: CallJournal): Promise<void> {
	if (!(await writer.sealAndClose())) throw new Error("run telemetry seal did not land");
}

function pancodeWriterVersions(): Promise<{ pancodeVersion: string; piVersion: string }> {
	writerVersions ??= import("node:fs/promises").then(async ({ readFile }) => {
		const pkg = JSON.parse(await readFile(join(resolvePackageRoot(), "package.json"), "utf8")) as {
			version: string;
			dependencies: Record<string, string>;
		};
		return { pancodeVersion: pkg.version, piVersion: pkg.dependencies["@earendil-works/pi-ai"] ?? "unknown" };
	});
	return writerVersions;
}

export interface FleetRootTelemetry {
	readonly context: TelemetryContext;
	flush(): Promise<void>;
	close(): Promise<void>;
}

const fleetRoots = new Map<string, TelemetryContext>();

/**
 * The fleet root's own run journal, open while its loop runs. Gate decisions, code steps and the routing of every
 * step land here, since the root is the run that asked for them (#434).
 */
export async function openFleetRootTelemetry(
	rootId: string,
	sessionId: string | null,
	directory: string,
): Promise<FleetRootTelemetry> {
	if (fleetRoots.has(rootId)) throw new Error(`fleet root ${rootId} already owns its journal`);
	const { openCallJournal } = await import("../telemetry/call-journal.js");
	// The fleet root is the coordinator driving its steps; its own records act for it (#434).
	const agent = { role: "coordinator", id: rootId } as const;
	const context: TelemetryContext =
		sessionId === null ? { sessionId: null, runId: rootId, agent } : { sessionId, runId: rootId, agent };
	const writer = await openCallJournal({ directory, context, writer: await pancodeWriterVersions() });
	fleetRoots.set(rootId, context);
	let closing: Promise<void> | undefined;
	return {
		context,
		async flush() {
			await writer.flush();
			const health = writer.health();
			if (health.writeErrors > 0 || health.invalid > 0 || health.dropped > 0 || health.filtered > 0)
				throw new Error(`fleet root ${rootId} telemetry journal did not persist its accountability records`);
		},
		close() {
			if (closing) return closing;
			fleetRoots.delete(rootId);
			// The root's loop ending is its terminal, so it seals the root's run scope (#434).
			// A seal that did not land is reported and rejects the close; the caller decides what that fails (#434).
			closing = sealAndClose(writer).catch((error: unknown) => {
				writeDiagnostic("[pancode:telemetry] fleet root journal close failed; recorded coverage may be incomplete\n");
				throw error;
			});
			return closing;
		},
	};
}

/** The open fleet root that owns an assignment, so a step's routing lands in the root that asked for it (#434). */
export function fleetRootTelemetryContext(rootId: string | undefined): TelemetryContext | undefined {
	return rootId === undefined ? undefined : fleetRoots.get(rootId);
}

/** Only dispatch opens owners. Viewers and the display registry never acquire a second writer (#434). */
async function openOwnedRunTelemetry(
	context: RunOwnerTelemetryContext,
	directory: string,
): Promise<RunTelemetryJournal> {
	const existing = journals.get(context.runId);
	if (existing) {
		if (JSON.stringify(existing.context) !== JSON.stringify(context) || existing.closed)
			throw new Error("run telemetry owner changed or closed");
		return existing;
	}
	const { openCallJournal, readCallJournal } = await import("../telemetry/call-journal.js");
	const versions = await pancodeWriterVersions();
	const previous = await readCallJournal(directory);
	let seq = previous.records.reduce(
		(max, { record }) => (record.k === "run.feed_appended" ? Math.max(max, record.data.seq) : max),
		0,
	);
	const writer: CallJournal = await openCallJournal({
		directory,
		context,
		writer: versions,
	});
	let closing: Promise<void> | undefined;
	let parent: TelemetryContext | undefined;
	const references = new Set<string>();
	let feedClosed = previous.records.some(
		({ record }) => record.k === "run.feed_appended" && record.data.body.kind === "terminal",
	);
	let feedBytes = previous.records.reduce(
		(bytes, { record }) => (record.k === "run.feed_appended" ? bytes + Buffer.byteLength(JSON.stringify(record)) : bytes),
		0,
	);
	let dropping = previous.records.some(
		({ record }) => record.k === "run.feed_appended" && record.data.body.kind === "journal_truncated",
	);
	let reported = false;
	let settled = previous.records.some(({ record }) => record.k === "run.settled");
	let settling: Promise<void> = Promise.resolve();
	let durableSettle: Promise<void> = Promise.resolve();
	let landedSettlement: RunSettlement | undefined;
	const launches = emptySandboxLaunchTally();
	for (const { record } of previous.records)
		if (record.k === "sandbox.launched") tallySandboxLaunch(launches, record.data);
	const reportHealth = () => {
		const health = writer.health();
		if (!reported && (health.writeErrors > 0 || health.dropped > 0 || health.invalid > 0)) {
			reported = true;
			writeDiagnostic("[pancode:telemetry] run journal coverage is incomplete\n");
		}
	};
	const journal: RunTelemetryJournal = {
		context,
		closed: false,
		linkSession(owner) {
			if (owner.sessionId === null || owner.sessionId !== context.sessionId || owner.runId !== undefined)
				throw new Error("run call reference requires its parent session owner");
			parent = owner;
		},
		worker(frame) {
			if (journal.closed) return false;
			const record = readWorkerTelemetryFrame(frame, context);
			if (record === null) {
				journal.gap("invalid-record");
				return false;
			}
			if (!writer.enqueue(record)) return false;
			if (record.kind === "sandbox.launched") tallySandboxLaunch(launches, record.data);
			if (parent && (record.kind === "call.started" || record.kind === "call.settled")) {
				const callId = record.data.callId;
				if (!references.has(callId) && telemetryHub().emit("call.linked", { runId: context.runId, callId }, parent))
					references.add(callId);
			}
			if (
				parent &&
				record.kind === "run.usage_reported" &&
				!references.has(context.runId) &&
				telemetryHub().emit("run.linked", { runId: context.runId }, parent)
			)
				references.add(context.runId);
			return true;
		},
		sandboxLaunches: () => ({ ...launches }),
		settleCalls(records) {
			if (journal.closed) return;
			for (const record of records)
				writer.enqueue({
					kind: record.k,
					data: record.data,
					ctx: record.ctx,
					wallMs: Date.parse(record.t),
					mono: record.mono,
					recordId: record.id,
				});
		},
		gap(reason, count = 1) {
			if (journal.closed) return;
			writer.enqueue({
				kind: "journal.gap",
				data: { sink: "worker-ndjson", reason, count },
				ctx: context,
				wallMs: Date.now(),
				mono: performance.now(),
			});
		},
		settle(settlement) {
			if (journal.closed) return Promise.reject(new Error("run telemetry journal is closed"));
			if (settled) return durableSettle;
			settled = true;
			const wallMs = Date.now();
			const mono = performance.now();
			const before = writer.health();
			// The caller publishes the run as finished only once this resolves, so every way the record can fail to
			// land rejects: a stored result object, the enqueue, and the write itself (#434).
			const durable = (async () => {
				const result = await writer.storeObject("run-result", settlement.result);
				const data = runSettledRecord(settlement, result);
				if (!writer.enqueue({ kind: "run.settled", data, ctx: context, wallMs, mono }))
					throw new Error("run.settled could not be enqueued");
				await writer.flush();
				const after = writer.health();
				if (after.writeErrors > before.writeErrors || after.invalid > before.invalid)
					throw new Error("run.settled was not persisted");
				landedSettlement = settlement;
				// In-process listeners hear the run end from the record on disk, before its live terminal event (#434).
				telemetryHub().publish("run.settled", data, context);
				// The assessment is best-effort: a run whose assessment fails still seals, without one.
				await journalAssessment(writer, directory, context, settlement.assessment ?? null);
			})().catch((error: unknown) => {
				// A settlement that did not land leaves the scope unsealed; a later settle may try again.
				if (landedSettlement === undefined) settled = false;
				writeDiagnostic("[pancode:telemetry] run settlement could not be persisted; the run stays unsealed\n");
				throw error;
			});
			// Flush and close wait for the attempt whatever its result; only settling callers see the failure.
			durableSettle = durable;
			settling = durable.catch(() => undefined);
			return durable;
		},
		landed() {
			return landedSettlement;
		},
		channel(data) {
			if (journal.closed) return;
			writer.enqueue({ kind: "worker.channel_failed", data, ctx: context, wallMs: Date.now(), mono: performance.now() });
		},
		feed(body, capBytes, position) {
			if (journal.closed || feedClosed) return;
			const append = (rowSeq: number, structural: StructuralRunFeedBody): void => {
				// A conservative bound keeps serialization off the producer stack (#434).
				feedBytes +=
					256 +
					Object.values(structural).reduce<number>(
						(sum, value) => sum + (typeof value === "string" ? Buffer.byteLength(value) * 6 : 16),
						0,
					);
				seq = Math.max(seq, rowSeq);
				writer.enqueue({
					kind: "run.feed_appended",
					data: { seq: rowSeq, body: structural },
					ctx: context,
					wallMs: Date.now(),
					mono: performance.now(),
				});
			};
			const truncated = (rowSeq: number): void => {
				if (dropping) return;
				dropping = true;
				append(rowSeq, { kind: "journal_truncated", reason: "per-run size cap", droppedFromSeq: rowSeq });
			};
			// The feed file truncated during this append: the journal mirrors its marker and drops what it drops (C-29).
			if (position?.truncatedSeq !== undefined) truncated(position.truncatedSeq);
			const structural = structuralFeed(body);
			if (structural === null) return;
			// One row, one seq in both stores; a row the feed file did not write takes the journal's next (C-29).
			const rowSeq = position?.seq !== undefined && position.seq > seq ? position.seq : seq + 1;
			if (body.kind === "event" && (dropping || feedBytes >= capBytes)) {
				truncated(rowSeq);
				return;
			}
			append(rowSeq, structural);
			if (body.kind === "terminal") feedClosed = true;
		},
		async flush() {
			await settling;
			await writer.flush();
			reportHealth();
		},
		close() {
			if (closing) return closing;
			journal.closed = true;
			// A run seals once at its terminal; a writer that closes before run.settled leaves the scope unsealed (#434).
			const diagnose = () =>
				writeDiagnostic("[pancode:telemetry] run journal close failed; recorded coverage may be incomplete\n");
			closing = settling.then(() =>
				settled
					? sealAndClose(writer).then(reportHealth, (error: unknown) => {
							reportHealth();
							diagnose();
							// The terminal seal's failure reaches the run's closer instead of passing as success (#434).
							throw error;
						})
					: writer.close().then(reportHealth, () => {
							// An unsettled run has no terminal to seal; a failed close stays a diagnostic.
							reportHealth();
							diagnose();
						}),
			);
			return closing;
		},
	};
	journals.set(context.runId, journal);
	// Closed tombstones suppress late display events (#434).
	for (const [id, owned] of journals) {
		if (journals.size <= 256) break;
		if (owned.closed) journals.delete(id);
	}
	return journal;
}
