// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { performance } from "node:perf_hooks";
import { canonicalJson } from "../core/canonical-json.js";
import { sha256Hex } from "../core/hash.js";
import { isRecord } from "../core/type-guards.js";
import { DELIVERY_ID_RE } from "../lib/worker-wire/delivery-codec.js";
import {
	parseLedgerDeltaFrame,
	parseWorkerHookResult,
	WORKER_PERMISSION_HOLD_LIMIT_MS,
	WORKER_PERMISSION_HOLD_VERSION,
	WORKER_STDIN_FRAME_MAX_BYTES,
	type WorkerHookResultFrame,
	type WorkerLedgerPage,
	withinFrameBudget,
} from "../lib/worker-wire/protocol.js";
import { parseWorkerSpec, type WorkerSpec } from "../lib/worker-wire/spec-contract.js";

export interface WorkerAdmissionResult {
	now?: () => number;
	attempt: number;
}

export interface AwaitAdmissionOptions {
	requireClock?: boolean;
	expectedDeliveryId?: string;
}

interface WorkerStdinDemux {
	feed(chunk: string): void;
	eof(): void;
	/** Reopen post-spec line delivery after stdin EOF so a detached worker's inbox tail can feed control frames. */
	reopen(): void;
	readSpec(): Promise<WorkerSpec>;
	/**
	 * Register the handler for post-spec steer lines
	 * (`{"type":"steer","text":"...","sequence":1}`). The sequence is assigned by
	 * the parent and is what lets `pancode_steer_received` acknowledge one exact
	 * receipt entry, so a line without a positive integer sequence is dropped
	 * rather than delivered unattributed. Steers that arrive before registration
	 * are buffered in order and flushed to the handler. Single handler; a second
	 * registration replaces the first.
	 */
	onSteer(handler: (steer: WorkerSteerMessage) => void): void;
	/**
	 * Register the handler for post-spec permission-decision lines
	 * (`{"type":"permission_decision","requestId":"...","decision":"approve"|"deny"}`).
	 * Decisions that arrive before registration are buffered in order and
	 * flushed. Single handler; a second registration replaces the first.
	 */
	onPermissionDecision(handler: (decision: WorkerPermissionDecision) => void): void;
	/**
	 * Register the handler for agent-ledger pages
	 * (`{"type":"ledger_delta","view":...,"cursor":N,"entries":[...],"flows":{...},"acks":[...]}`).
	 * The orchestrator pages the snapshot of the view on subscription, which can
	 * land before the runtime wires its handler, so pages that arrive early are
	 * buffered in order and flushed. Single handler; a second registration
	 * replaces the first.
	 */
	onLedgerDelta(handler: (page: WorkerLedgerPage) => void): void;
	/**
	 * Register the handler for extension hook answers
	 * (`{"type":"hook_result","requestId":"...","effects":[...]}`). An answer
	 * only follows a request the run sent after this was registered, so an
	 * answer with no handler is dropped and counted.
	 */
	onHookResult(handler: (result: WorkerHookResultFrame) => void): void;
	/**
	 * Register the handler for hold renewals
	 * (`{"type":"permission_hold","version":1,"requestId":"...","holdMs":N}`).
	 * A hold only follows an ask the run opened after this was registered, so a
	 * hold with no handler, another version, or a wait past the hold limit is
	 * dropped and counted.
	 */
	onPermissionHold(handler: (hold: WorkerPermissionHold) => void): void;
	/**
	 * Resolve once the orchestrator's `admit` frame (`{"type":"admit","specDigest":"..."}`)
	 * names `expectedDigest` (and for SSH deliveries, matching `deliveryId` and
	 * non-negative integer `attempt`). Rejects on a different or missing digest,
	 * mismatched delivery identity, channel closing first, or timeout.
	 */
	awaitAdmission(
		expectedDigest: string,
		timeoutMs: number,
		options?: boolean | AwaitAdmissionOptions,
	): Promise<WorkerAdmissionResult>;
	/** Post-spec lines that were malformed, unhandled, duplicate-admit, or oversized. */
	droppedLineCount(): number;
	/**
	 * Register the handler for the control channel closing after the spec was
	 * received (parent exit, SSH channel drop). Fires at most once; if the
	 * channel already closed the handler is invoked immediately. The pre-spec
	 * close case stays a readSpec() rejection, not a channel-close event.
	 */
	onChannelClose(handler: () => void): void;
}

/**
 * What a live grant decision names (Phase D). The worker checks every field
 * against its single parked call before it consumes the decision.
 */
export interface WorkerDecisionBinding {
	attemptToken: string;
	attempt: number;
	argDigest: string;
	issuer: "main" | "operator";
	/** The host's run id for audit; the worker cannot check it. */
	runId?: string;
	/** Host broker request id, for the worker's own resolution events. */
	grantId?: string;
	/** Why the host decided, bounded; a denial quotes it to the worker model. */
	reason?: string;
}

interface WorkerPermissionDecision {
	requestId: string;
	decision: "approve" | "deny";
	binding?: WorkerDecisionBinding;
	/**
	 * The parent's window for this ask ran out. Only a denial can carry it, and
	 * the worker then applies its fallback exactly as its own timer would.
	 */
	cause?: "timeout";
}

/** The parent answers the named ask within `holdMs` from now. */
interface WorkerPermissionHold {
	requestId: string;
	holdMs: number;
}

function parsePermissionHold(value: Record<string, unknown>): WorkerPermissionHold | null {
	if (value.version !== WORKER_PERMISSION_HOLD_VERSION) return null;
	if (typeof value.requestId !== "string" || value.requestId.length === 0) return null;
	const holdMs = value.holdMs;
	if (!Number.isSafeInteger(holdMs) || Number(holdMs) <= 0 || Number(holdMs) > WORKER_PERMISSION_HOLD_LIMIT_MS) {
		return null;
	}
	return { requestId: value.requestId, holdMs: Number(holdMs) };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function parseDecisionBinding(value: unknown): WorkerDecisionBinding | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.attemptToken !== "string" || record.attemptToken.length === 0) return null;
	if (!Number.isSafeInteger(record.attempt)) return null;
	if (typeof record.argDigest !== "string" || !SHA256_HEX.test(record.argDigest)) return null;
	if (record.issuer !== "main" && record.issuer !== "operator") return null;
	return {
		attemptToken: record.attemptToken,
		attempt: Number(record.attempt),
		argDigest: record.argDigest,
		issuer: record.issuer,
		...(typeof record.runId === "string" ? { runId: record.runId } : {}),
		...(typeof record.grantId === "string" ? { grantId: record.grantId } : {}),
		...(typeof record.reason === "string" && record.reason.length > 0 ? { reason: record.reason.slice(0, 300) } : {}),
	};
}

interface WorkerSteerMessage {
	text: string;
	/** Parent-assigned receipt-provenance sequence for exact acknowledgement. */
	sequence: number;
}

/**
 * Preserve stdin order while a runtime accepts guidance asynchronously.
 * `pancode_steer_received` echoes the parent-assigned sequence, so an
 * acknowledgement closes out one exact receipt entry; a refusal names the same
 * sequence, so the host records that directive as rejected. Ordering still matters
 * for the runtime itself: a later steer must never reach it ahead of an earlier
 * pending one, or the guidance arrives out of the order the operator sent it.
 */
export function createOrderedSteerHandler(
	deliver: (text: string) => boolean | Promise<boolean>,
	onAccepted: (steer: WorkerSteerMessage) => void,
	onRejected: (reason: string, steer: WorkerSteerMessage) => void,
): (steer: WorkerSteerMessage) => Promise<void> {
	let tail = Promise.resolve();
	return (steer: WorkerSteerMessage): Promise<void> => {
		tail = tail.then(async () => {
			let rejection: string | null = null;
			try {
				if (await deliver(steer.text)) onAccepted(steer);
				else rejection = "runtime does not accept live guidance";
			} catch (error) {
				rejection = error instanceof Error ? error.message : String(error);
			}
			if (rejection !== null) {
				try {
					onRejected(rejection, steer);
				} catch {
					// Diagnostics cannot be allowed to poison subsequent delivery.
				}
			}
		});
		return tail;
	};
}

function createBufferedChannel<T>() {
	let handler: ((value: T) => void) | null = null;
	const pending: T[] = [];
	return {
		deliver(value: T): void {
			if (handler) handler(value);
			else pending.push(value);
		},
		on(next: (value: T) => void): void {
			handler = next;
			while (pending.length > 0) {
				const item = pending.shift();
				if (item !== undefined) next(item);
			}
		},
	};
}

export function createWorkerStdinDemux(): WorkerStdinDemux {
	let buffer = "";
	let specResolve: ((spec: WorkerSpec) => void) | null = null;
	let specReject: ((err: Error) => void) | null = null;
	let specValue: WorkerSpec | null = null;
	let specError: Error | null = null;
	let specReceived = false;
	let closed = false;
	const steers = createBufferedChannel<WorkerSteerMessage>();
	const permissionDecisions = createBufferedChannel<WorkerPermissionDecision>();
	const ledgerDeltas = createBufferedChannel<WorkerLedgerPage>();
	let hookResultHandler: ((result: WorkerHookResultFrame) => void) | null = null;
	let holdHandler: ((hold: WorkerPermissionHold) => void) | null = null;
	let droppedLines = 0;
	let channelCloseHandler: (() => void) | null = null;
	let channelCloseDelivered = false;
	let channelClosedAfterSpec = false;
	const DEDUP_MAX_ENTRIES = 4096;
	const seenSteers = new Map<number, string>();
	const seenPermissionDecisions = new Map<string, string>();
	const seenHookResults = new Map<string, string>();
	const seenLedgerDigests = new Set<string>();
	const rememberMap = <K>(map: Map<K, string>, key: K, fingerprint: string): "new" | "duplicate" | "conflict" => {
		const existing = map.get(key);
		if (existing !== undefined) return existing === fingerprint ? "duplicate" : "conflict";
		if (map.size >= DEDUP_MAX_ENTRIES) {
			const oldest = map.keys().next().value;
			if (oldest !== undefined) map.delete(oldest);
		}
		map.set(key, fingerprint);
		return "new";
	};
	const ADMIT_ALLOWED_KEYS = new Set(["type", "specDigest", "now", "deliveryId", "attempt"]);
	type AdmitArrival = {
		digest: string | null;
		now: number | null | undefined;
		deliveryId: string | null | undefined;
		attempt: number | null | undefined;
		unknownKey: boolean;
		at: number;
	};
	let admitted: AdmitArrival | undefined;
	let admitWaiter: ((result: AdmitArrival | Error) => void) | null = null;

	function deliverChannelClose(): void {
		if (channelCloseDelivered || channelCloseHandler === null) return;
		channelCloseDelivered = true;
		channelCloseHandler();
	}

	function resolveSpec(spec: WorkerSpec): void {
		specValue = spec;
		specResolve?.(spec);
	}

	function rejectSpec(err: Error): void {
		specError = err;
		specReject?.(err);
	}

	function processPostSpecLine(line: string): void {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			droppedLines += 1;
			return;
		}
		if (!isRecord(value)) {
			droppedLines += 1;
			return;
		}
		if (
			value.type === "steer" &&
			typeof value.text === "string" &&
			value.text.trim().length > 0 &&
			Number.isSafeInteger(value.sequence) &&
			Number(value.sequence) > 0
		) {
			const sequence = value.sequence as number;
			const status = rememberMap(seenSteers, sequence, value.text);
			if (status === "conflict") {
				droppedLines += 1;
				return;
			}
			if (status === "duplicate") return;
			steers.deliver({
				text: value.text,
				sequence,
			});
			return;
		}
		if (
			value.type === "permission_decision" &&
			typeof value.requestId === "string" &&
			value.requestId.length > 0 &&
			(value.decision === "approve" || value.decision === "deny")
		) {
			// A malformed binding is delivered as no binding, which a grant-bound
			// park treats as a mismatch and denies.
			const binding = parseDecisionBinding(value.binding);
			const decision = value.decision;
			const timedOut = decision === "deny" && value.cause === "timeout";
			const delivered: WorkerPermissionDecision = {
				requestId: value.requestId,
				decision,
				...(binding !== null ? { binding } : {}),
				...(timedOut ? { cause: "timeout" as const } : {}),
			};
			const status = rememberMap(seenPermissionDecisions, value.requestId, canonicalJson(delivered));
			if (status === "conflict") {
				droppedLines += 1;
				return;
			}
			if (status === "duplicate") return;
			permissionDecisions.deliver(delivered);
			return;
		}
		if (value.type === "ledger_delta") {
			const page = parseLedgerDeltaFrame(value);
			if (page === null) {
				droppedLines += 1;
				return;
			}
			const digest = sha256Hex(
				canonicalJson({
					view: page.view,
					cursor: page.cursor,
					entries: page.entries,
					acks: page.acks,
					deliver: page.deliver ?? [],
				}),
			);
			if (seenLedgerDigests.has(digest)) return;
			if (seenLedgerDigests.size >= DEDUP_MAX_ENTRIES) {
				const oldest = seenLedgerDigests.values().next().value;
				if (oldest !== undefined) seenLedgerDigests.delete(oldest);
			}
			seenLedgerDigests.add(digest);
			ledgerDeltas.deliver(page);
			return;
		}
		if (value.type === "hook_result") {
			const result = parseWorkerHookResult(value);
			if (result === null || hookResultHandler === null) {
				droppedLines += 1;
				return;
			}
			const status = rememberMap(seenHookResults, result.requestId, canonicalJson(result.effects));
			if (status === "conflict") {
				droppedLines += 1;
				return;
			}
			if (status === "duplicate") return;
			hookResultHandler(result);
			return;
		}
		if (value.type === "permission_hold") {
			const hold = parsePermissionHold(value);
			if (hold === null || holdHandler === null) {
				droppedLines += 1;
				return;
			}
			holdHandler(hold);
			return;
		}
		if (value.type === "admit") {
			// Only the first verdict counts; a repeat cannot revoke or re-grant it.
			if (admitted !== undefined) {
				droppedLines += 1;
				return;
			}
			const unknownKey = Object.keys(value).some((key) => !ADMIT_ALLOWED_KEYS.has(key));
			const digest = typeof value.specDigest === "string" && SHA256_HEX.test(value.specDigest) ? value.specDigest : null;
			const now =
				value.now === undefined
					? undefined
					: typeof value.now === "number" && Number.isFinite(value.now) && value.now > 0
						? value.now
						: null;
			const deliveryId =
				value.deliveryId === undefined
					? undefined
					: typeof value.deliveryId === "string" && DELIVERY_ID_RE.test(value.deliveryId)
						? value.deliveryId
						: null;
			const attempt =
				value.attempt === undefined
					? undefined
					: typeof value.attempt === "number" && Number.isSafeInteger(value.attempt) && value.attempt >= 0
						? value.attempt
						: null;
			admitted = { digest, now, deliveryId, attempt, unknownKey, at: performance.now() };
			admitWaiter?.(admitted);
			return;
		}
		droppedLines += 1;
	}

	function processLine(line: string): void {
		if (line.length === 0) return;
		// The byte ceiling is checked before JSON.parse so an oversized or
		// adversarial line costs a length comparison, not a parse and an
		// allocation proportional to its size.
		if (!withinFrameBudget(line, WORKER_STDIN_FRAME_MAX_BYTES)) {
			if (!specReceived) {
				specReceived = true;
				rejectSpec(new Error(`WorkerSpec line exceeds the ${WORKER_STDIN_FRAME_MAX_BYTES} byte stdin frame limit`));
				return;
			}
			droppedLines += 1;
			return;
		}
		if (!specReceived) {
			specReceived = true;
			try {
				resolveSpec(parseWorkerSpec(JSON.parse(line)));
			} catch (err) {
				rejectSpec(err instanceof Error ? err : new Error(String(err)));
			}
			return;
		}
		processPostSpecLine(line);
	}

	/**
	 * Discard an unterminated run that already exceeds the frame ceiling. A peer
	 * that never sends a newline cannot grow this buffer without bound; the
	 * oversized remainder is dropped up to the next newline.
	 */
	let discardingOversizedLine = false;

	return {
		feed(chunk: string): void {
			if (closed) return;
			buffer += chunk;
			let idx = buffer.indexOf("\n");
			while (idx >= 0) {
				const line = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 1);
				if (discardingOversizedLine) {
					discardingOversizedLine = false;
					droppedLines += 1;
				} else {
					processLine(line);
				}
				idx = buffer.indexOf("\n");
			}
			if (!withinFrameBudget(buffer, WORKER_STDIN_FRAME_MAX_BYTES)) {
				if (!specReceived) {
					specReceived = true;
					rejectSpec(new Error(`WorkerSpec line exceeds the ${WORKER_STDIN_FRAME_MAX_BYTES} byte stdin frame limit`));
				}
				buffer = "";
				discardingOversizedLine = true;
			}
		},
		eof(): void {
			if (closed) return;
			closed = true;
			if (buffer.length > 0) {
				processLine(buffer);
				buffer = "";
			}
			if (!specReceived) {
				rejectSpec(new Error("worker stdin closed before spec received"));
				return;
			}
			channelClosedAfterSpec = true;
			admitWaiter?.(new Error("the control channel closed before the orchestrator admitted this worker"));
			deliverChannelClose();
		},
		reopen(): void {
			if (!specReceived) return;
			closed = false;
			buffer = "";
			discardingOversizedLine = false;
		},
		readSpec(): Promise<WorkerSpec> {
			if (specValue) return Promise.resolve(specValue);
			if (specError) return Promise.reject(specError);
			return new Promise((resolve, reject) => {
				specResolve = resolve;
				specReject = reject;
			});
		},
		onSteer: steers.on,
		onPermissionDecision: permissionDecisions.on,
		onHookResult(handler: (result: WorkerHookResultFrame) => void): void {
			hookResultHandler = handler;
		},
		onPermissionHold(handler: (hold: WorkerPermissionHold) => void): void {
			holdHandler = handler;
		},
		onLedgerDelta: ledgerDeltas.on,
		async awaitAdmission(
			expectedDigest: string,
			timeoutMs: number,
			options: boolean | AwaitAdmissionOptions = false,
		): Promise<WorkerAdmissionResult> {
			if (admitWaiter !== null) throw new Error("admission is already being awaited");
			const expectedDeliveryId = typeof options === "object" ? options.expectedDeliveryId : undefined;
			const requireClock =
				typeof options === "boolean" ? options : (options.requireClock ?? expectedDeliveryId !== undefined);
			let frame = admitted;
			if (frame === undefined) {
				if (closed) throw new Error("the control channel closed before the orchestrator admitted this worker");
				frame = await new Promise<AdmitArrival>((resolve, reject) => {
					const settle = (result: AdmitArrival | Error): void => {
						if (admitWaiter !== settle) return;
						admitWaiter = null;
						clearTimeout(timer);
						if (result instanceof Error) reject(result);
						else resolve(result);
					};
					const timer = setTimeout(
						() => settle(new Error(`no admit frame arrived within ${timeoutMs} ms of the announce`)),
						timeoutMs,
					);
					admitWaiter = settle;
				});
			}
			if (frame.unknownKey) throw new Error("the admit frame carried an unknown field");
			if (frame.digest === null) throw new Error("the admit frame carried no spec digest");
			if (frame.digest !== expectedDigest) {
				throw new Error(
					`the admit frame names spec digest ${frame.digest.slice(0, 12)}, but this worker attested ${expectedDigest.slice(0, 12)}`,
				);
			}
			if (frame.now === null || (requireClock && frame.now === undefined)) {
				throw new Error("the admit frame carried no usable parent clock");
			}
			if (expectedDeliveryId !== undefined) {
				if (frame.deliveryId === null || frame.deliveryId === undefined) {
					throw new Error("the admit frame carried no valid deliveryId for SSH delivery");
				}
				if (frame.deliveryId !== expectedDeliveryId) {
					throw new Error("the admit frame deliveryId does not match WorkerSpec.detach.deliveryId");
				}
				if (frame.attempt === null || frame.attempt === undefined) {
					throw new Error("the admit frame carried no valid attempt index for SSH delivery");
				}
			} else {
				if (frame.deliveryId !== undefined) {
					throw new Error("local admit frame must not carry an SSH deliveryId");
				}
				if (frame.attempt === null) {
					throw new Error("the admit frame carried an invalid attempt index");
				}
			}
			const { now, at } = frame;
			return {
				...(now !== undefined ? { now: () => now + (performance.now() - at) } : {}),
				attempt: frame.attempt ?? 0,
			};
		},
		droppedLineCount(): number {
			return droppedLines;
		},
		onChannelClose(handler: () => void): void {
			channelCloseHandler = handler;
			if (channelClosedAfterSpec) deliverChannelClose();
		},
	};
}
