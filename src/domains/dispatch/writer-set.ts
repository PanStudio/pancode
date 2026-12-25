// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One writer set per checkout (DESIGN 4.5, fleet M8).
 *
 * A checkout has one writer set at a time. Members of a set have disjoint write roots or their own worktrees; one
 * dispatch call's requests and their retries form one set. A second set, from another dispatch call in this process
 * or from any other process (a second TUI, `pancode run`, a fleet), queues behind the live one and joins when it
 * empties, or gives up when its run's deadline passes. Nothing is refused for being busy.
 *
 * Across processes the set is one record under the state root, named by the canonical checkout, holding the pid,
 * birth token and lease stamps of the process that owns the set. A record whose owner is gone (dead pid, reused pid, a
 * zombie, or another host whose lease lapsed under the lease clock rule in `lease-clock.ts`) is taken over. A record
 * this build
 * cannot read fails the join closed. A fleet run holds the record for its whole run; its own steps are writers of
 * this process and never wait on it, and only another fleet does.
 *
 * Replaces the parallel-writer conflict, the checkout writer lease and the fleet workspace lock.
 */

import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PANCODE_ARTIFACT_DIR } from "../../core/artifact-paths.js";
import { sha256Hex } from "../../core/hash.js";
import { makeDirectory } from "../../core/make-directory.js";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import {
	BIRTH_TOKEN_SOURCE_AVAILABLE,
	processAlive,
	processBirthToken,
	processIsZombie,
} from "../../core/process-identity.js";
import { safeResourceWrite, safeResourceWriteAsync } from "../../core/safe-resource-write.js";
import {
	tryWithStateFileLockSync,
	withStateFileLockSection,
	withStateFileLockSync,
} from "../../core/state-file-lock.js";
import { isStorePath, storeGrantBoundaries } from "../../core/store-paths.js";
import { pancodeStateDir } from "../../core/xdg.js";
import type { ResultContract } from "../agents/result-contract-types.js";
import type { AgentSpec } from "../agents/spec.js";
import { admissionDiagnostic } from "./admission-diagnostic.js";
import type { DispatchRequest } from "./contract.js";
import { dispatchResultContract } from "./execution-role.js";
import { withDispatchIntentWriteRoots } from "./intent.js";
import { isSelectableArchitectPlan } from "./intent-compatibility.js";
import { isLeaseInstant, LEASE_HEARTBEAT_MS, leaseLapsed, leaseRenewal } from "./lease-clock.js";
import { isReadOnlyReviewRecipe } from "./obligation.js";

// ---------------------------------------------------------------------------------------------------------------------
// Write roots

/** A request's declared write roots, canonical and resolved against its cwd; empty when it declared none. */
export function canonicalWriteRoots(request: Pick<DispatchRequest, "cwd" | "intent">): string[] {
	return (request.intent?.writeRoots ?? []).map((root) =>
		canonicalizeExistingPath(resolve(request.cwd ?? process.cwd(), root)),
	);
}

/**
 * True when a root on one side contains, or is contained by, a root on the other.
 * Store directories never overlap: a put is atomic and its record write-once,
 * so two writers granted one tag both land (M-31, D-MCP 4.6).
 */
function writeRootsOverlap(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
	const l = left.filter((root) => !isStorePath(root));
	const r = right.filter((root) => !isStorePath(root));
	return l.some((a) => r.some((b) => isSameOrDescendant(b, a) || isSameOrDescendant(a, b)));
}

/**
 * A warning naming every pair of tasks in one parallel call whose declared
 * write roots overlap (equal, or one inside the other), or null when none do.
 * Admission still starts them; each task worktree merges back on its own, so
 * overlapping roots can collide at merge time.
 */
export function overlappingWriteRootsWarning(
	requests: ReadonlyArray<Pick<DispatchRequest, "agentId" | "cwd" | "intent">>,
	positions?: ReadonlyArray<number>,
): string | null {
	const roots = requests.map((request) => canonicalWriteRoots(request).filter((root) => !isStorePath(root)));
	const label = (index: number) => `task ${positions?.[index] ?? index + 1} (${requests[index]?.agentId})`;
	const lines: string[] = [];
	for (let i = 0; i < requests.length; i++)
		for (let j = i + 1; j < requests.length; j++) {
			const left = roots[i] ?? [];
			const right = roots[j] ?? [];
			const shared = left.flatMap((a) =>
				right.filter((b) => writeRootsOverlap([a], [b])).map((b) => (a === b ? a : `${a} ~ ${b}`)),
			);
			if (shared.length > 0) lines.push(`${label(i)} and ${label(j)}: ${shared.join(", ")}`);
		}
	if (lines.length === 0) return null;
	const list = lines.map((line) => `- ${line}`).join("\n");
	return `warning: parallel tasks declare overlapping intent.write_roots; their changes may conflict:\n${list}`;
}

function isWriter(request: DispatchRequest, specsById: ReadonlyMap<string, AgentSpec>): boolean {
	if (request.worktree === true || request.readOnly === true) return false;
	const spec = specsById.get(request.agentId);
	if (spec?.capabilityClass === "read-only") return false;
	if (isReadOnlyReviewRecipe(spec) && canonicalWriteRoots(request).length === 0) return false;
	return true;
}

/**
 * Admit a parallel batch that `writerSetConflict` refuses only because
 * writers holding a store grant declared no write roots. Store writes are not
 * workspace writes, so each such writer is confined to its granted store
 * directories, which never overlap. Requests are rewritten in place only when
 * that clears the conflict; otherwise nothing changes and the original refusal
 * stands. Returns true when the batch was confined.
 */
export function confineGrantOnlyWriters(requests: DispatchRequest[], specs: ReadonlyArray<AgentSpec>): boolean {
	const specsById = new Map(specs.map((spec) => [spec.id, spec]));
	const confined = requests.map((request): DispatchRequest => {
		const tags = request.storeTags ?? [];
		if (!isWriter(request, specsById) || tags.length === 0 || canonicalWriteRoots(request).length > 0) return request;
		const roots = storeGrantBoundaries(request.cwd ?? process.cwd(), tags);
		return { ...request, intent: withDispatchIntentWriteRoots(request.intent, roots) };
	});
	if (confined.every((request, index) => request === requests[index])) return false;
	if (writerSetConflict(confined, specs) !== null) return false;
	for (const [index, request] of confined.entries()) requests[index] = request;
	return true;
}

function describeWriterRole(agentId: string, specsById: ReadonlyMap<string, AgentSpec>): string {
	const cls = specsById.get(agentId)?.capabilityClass;
	if (cls === "verification") return `${agentId} (verification: checks may write build or test output in the workspace)`;
	return `${agentId} (${cls ?? "writer"})`;
}

function requiredContractPath(contract: ResultContract | undefined): string | null {
	if (contract === undefined) return null;
	if (contract.kind !== "architect-plan" && contract.kind !== "artifact-report") return null;
	const trimmed = contract.path?.trim() ?? "";
	return trimmed.length > 0 ? trimmed : null;
}

interface WriterConflictMeta {
	request: DispatchRequest;
	roots: string[];
	contractPath: string | null;
	canonicalContractPath: string | null;
	selectable: boolean;
}

/**
 * The members one dispatch call puts in its writer set must have disjoint declared write roots or their own
 * worktrees; null when they do. This is the one writer refusal left: a set that can never be valid.
 */
export function writerSetConflict(
	requests: ReadonlyArray<DispatchRequest>,
	specs: ReadonlyArray<AgentSpec>,
): string | null {
	const specsById = new Map(specs.map((spec) => [spec.id, spec]));
	const readOnlyIds = specs
		.filter((spec) => spec.capabilityClass === "read-only" && spec.audience !== "internal")
		.map((spec) => spec.id);
	const inspection =
		readOnlyIds.length > 0
			? `For inspection or review, dispatch read-only recipes instead: ${readOnlyIds.join(", ")}.`
			: "For inspection, choose read-only recipes from dispatch(list: true).";
	const writers = requests.filter((request) => isWriter(request, specsById));
	const writerMeta: WriterConflictMeta[] = [];
	for (const request of writers) {
		const spec = specsById.get(request.agentId);
		let contract: ResultContract | undefined;
		try {
			contract = dispatchResultContract(request, spec);
		} catch (error) {
			return admissionDiagnostic(error instanceof Error ? error.message : String(error));
		}
		const contractPath = requiredContractPath(contract);
		const canonicalContractPath =
			contractPath === null ? null : canonicalizeExistingPath(resolve(request.cwd ?? process.cwd(), contractPath));
		writerMeta.push({
			request,
			roots: canonicalWriteRoots(request),
			contractPath,
			canonicalContractPath,
			selectable: isSelectableArchitectPlan(request, spec),
		});
	}
	let firstGenericConflict: string | null = null;
	for (let i = 0; i < writerMeta.length; i++) {
		const left = writerMeta[i];
		if (left === undefined) continue;
		for (let j = i + 1; j < writerMeta.length; j++) {
			const right = writerMeta[j];
			if (right === undefined) continue;
			if (
				left.canonicalContractPath !== null &&
				right.canonicalContractPath !== null &&
				left.canonicalContractPath === right.canonicalContractPath
			) {
				const leftId = left.request.agentId || "worker";
				const rightId = right.request.agentId || "worker";
				const sharedDisplay =
					left.contractPath !== null && left.contractPath === right.contractPath
						? left.contractPath
						: left.canonicalContractPath;
				if (!left.selectable && !right.selectable) {
					return admissionDiagnostic(
						`writer_set_conflict: ${leftId} and ${rightId} both require ${sharedDisplay}. Changing intent.write_roots cannot move this file. Serialize them attached with writers: 1 (later writes may overwrite earlier ones), or run separate worktree: true tasks where supported (ordinary Git parallel tasks, not dependency waves); each run must still cover ${sharedDisplay}.`,
					);
				}
				const selectableAdvice =
					left.selectable && right.selectable
						? `Move the selectable architect plans to separate destinations by declaring disjoint intent.write_roots under ${PANCODE_ARTIFACT_DIR}/ (for example ["${PANCODE_ARTIFACT_DIR}/a"] and ["${PANCODE_ARTIFACT_DIR}/b"], each writing its own PLAN.md), and remove or update any shared intent.expected_outputs to match.`
						: `Move the selectable architect plan to another destination under ${PANCODE_ARTIFACT_DIR}/ with disjoint intent.write_roots (for example ["${PANCODE_ARTIFACT_DIR}/a"], writing its own PLAN.md) so it does not collide with ${sharedDisplay}, and remove or update any shared intent.expected_outputs to match.`;
				return admissionDiagnostic(
					`writer_set_conflict: ${leftId} and ${rightId} both require ${sharedDisplay}. ${selectableAdvice} Alternatively, serialize writers attached with writers: 1 or use worktree: true where supported (ordinary Git parallel tasks, not dependency waves).`,
				);
			}
			if (
				firstGenericConflict === null &&
				(!left.roots.length || !right.roots.length || writeRootsOverlap(left.roots, right.roots))
			) {
				const leftId = left.request.agentId || "worker";
				const rightId = right.request.agentId || "worker";
				firstGenericConflict = `writer_set_conflict: ${leftId} and ${rightId} have overlapping or undeclared write roots (${describeWriterRole(leftId, specsById)}; ${describeWriterRole(rightId, specsById)}), and members of one writer set need disjoint roots or their own worktrees. ${inspection} For authorized writes, use worktree: true, declare disjoint intent.write_roots, or serialize writers with writers: 1. Declared write roots withhold bash and verify from a writer unless a bwrap sandbox confines its writes; worktree: true keeps both.`;
			}
		}
	}
	return firstGenericConflict;
}

// ---------------------------------------------------------------------------------------------------------------------
// The checkout's writer set

interface WriterSetRecord {
	version: 2;
	checkout: string;
	host: string;
	pid: number;
	processBirthToken: string;
	acquiredAt: string;
	/** The owner's last renewal and how long it holds, by the owner's wall clock (`lease-clock.ts`). */
	heartbeatAt: string;
	expiresAt: string;
}

/** How often a queued join looks again when nothing in this process woke it first. */
const WRITER_SET_POLL_MS = 1_000;

/** One member of this process's writer set. */
interface WriterSetMember {
	/** Requests of one dispatch call, and their retries, share a group and never wait on each other. */
	group: string;
	/** Canonical declared write roots; null when the request declared none. */
	roots: ReadonlyArray<string> | null;
	/** A worktree run edits its own checkout, so it never shares the source checkout's set. */
	isolated: boolean;
	agentId: string;
	runId?: string;
	/**
	 * A fleet run holds the checkout's record for its whole run. Its own steps are writers of this process, so it
	 * waits only on another fleet, never on a writer here.
	 */
	fleet?: true;
	/** Its roots grew after its assignment (`group`) joined, so it waits as its own group and takes that membership over. */
	widened?: true;
}

export interface WriterSetLease {
	checkout: string;
	path: string;
	/** Name the run that holds this membership once dispatch has assigned its id. */
	bindRun(runId: string): void;
	release(): void;
}

interface WriterSetProbe {
	birthToken(pid: number): string | null;
	tokenProvesDeath?: boolean;
	alive?(pid: number): boolean;
	/** True when the pid exited but was not reaped, so it holds nothing despite answering signals. */
	zombie?(pid: number): boolean;
	/** This host's name; defaults to os.hostname(). */
	host?: string;
}

/** A join that waited for the checkout's writer set until its run's deadline passed or its caller stopped it. */
export class WriterSetBusyError extends Error {
	readonly checkout: string;
	constructor(message: string, checkout: string) {
		super(message);
		this.name = "WriterSetBusyError";
		this.checkout = checkout;
	}
}

const held = new Map<
	string,
	{ count: number; path: string; members: Set<WriterSetMember>; stopHeartbeat: () => void }
>();
/** Joins of this process waiting on a set; each release wakes them to look again. */
const waiters = new Set<() => void>();
let exitHooksInstalled = false;

function wakeWaiters(): void {
	for (const wake of [...waiters]) wake();
}

/** The checkout as the record names it; callers pass the checkout root (the git top level where there is one). */
function canonicalCheckout(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function writerSetPath(checkout: string): string {
	const key = sha256Hex(checkout);
	return join(pancodeStateDir(), "checkout-writer-leases", `${key}.json`);
}

function validRecord(value: unknown): value is WriterSetRecord {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Partial<WriterSetRecord>;
	return (
		record.version === 2 &&
		typeof record.checkout === "string" &&
		typeof record.host === "string" &&
		Number.isSafeInteger(record.pid) &&
		(record.pid ?? 0) > 0 &&
		typeof record.processBirthToken === "string" &&
		isLeaseInstant(record.acquiredAt) &&
		isLeaseInstant(record.heartbeatAt) &&
		isLeaseInstant(record.expiresAt)
	);
}

function readRecord(path: string): WriterSetRecord | null {
	if (!existsSync(path)) return null;
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!validRecord(value)) throw new Error("invalid schema");
		return value;
	} catch (error) {
		// Only the owner writes its record, without fsync: a power cut that lost the text ended the owner too (#112).
		if (error instanceof SyntaxError) return null;
		throw new Error(
			`writer set record is unreadable at ${path}: ${error instanceof Error ? error.message : String(error)}; remove it once no PanCode process writes in that checkout`,
		);
	}
}

function ownerAlive(record: WriterSetRecord, probe: WriterSetProbe, nowMs: number): boolean {
	// Another host's pid cannot be probed from here: its owner stays live until its lease lapses (#439).
	if (record.host !== (probe.host ?? hostname())) return !leaseLapsed(record.expiresAt, nowMs, true);
	if (probe.zombie?.(record.pid) === true) return false;
	const current = probe.birthToken(record.pid);
	// A different birth token is a different process on a reused pid.
	if (current === null || current !== record.processBirthToken) return false;
	// Where the token cannot tell a reused pid from the owner, only a live pid with an unlapsed lease holds.
	if (probe.tokenProvesDeath === false)
		return (probe.alive?.(record.pid) ?? false) && !leaseLapsed(record.expiresAt, nowMs, false);
	return true;
}

const defaultProbe: WriterSetProbe = {
	birthToken: processBirthToken,
	tokenProvesDeath: BIRTH_TOKEN_SOURCE_AVAILABLE,
	alive: processAlive,
	zombie: processIsZombie,
};

/** Renew the record while this process owns it; a contended beat is skipped and the next lands inside the TTL. */
function startHeartbeat(path: string, checkout: string, pid: number, token: string): () => void {
	const timer = setInterval(() => {
		try {
			tryWithStateFileLockSync(path, () => {
				const record = readRecord(path);
				if (record?.checkout !== checkout || record.pid !== pid || record.processBirthToken !== token) return;
				if (record.host !== hostname()) return;
				safeResourceWrite(path, JSON.stringify({ ...record, ...leaseRenewal(Date.now()) }, null, 2), {
					durable: false,
				});
			});
		} catch {
			// A failed beat is retried on the next tick; only a long run of them lets the record lapse.
		}
	}, LEASE_HEARTBEAT_MS);
	timer.unref();
	return () => clearInterval(timer);
}

function releaseAllOnExit(): void {
	for (const [checkout, entry] of held) {
		entry.stopHeartbeat();
		try {
			withStateFileLockSync(entry.path, () => {
				const record = readRecord(entry.path);
				if (record?.checkout === checkout && record.pid === process.pid) unlinkSync(entry.path);
			});
		} catch {
			// Process exit is best effort. A stale record is taken over by the next join.
		}
	}
	held.clear();
}

function installExitHooks(): void {
	if (exitHooksInstalled) return;
	exitHooksInstalled = true;
	process.once("exit", releaseAllOnExit);
}

function membersConflict(existing: WriterSetMember, incoming: WriterSetMember): boolean {
	if (existing.group === incoming.group) return false;
	if (existing.fleet === true || incoming.fleet === true) return existing.fleet === true && incoming.fleet === true;
	if (existing.isolated || incoming.isolated) return false;
	return existing.roots === null || incoming.roots === null || writeRootsOverlap(existing.roots, incoming.roots);
}

function describeMember(member: WriterSetMember): string {
	const roots = member.roots === null ? "undeclared roots" : `roots ${member.roots.join(", ")}`;
	return member.fleet === true
		? `fleet ${member.runId ?? member.group}`
		: `run ${member.runId ?? "unknown"} (${member.agentId}, ${roots})`;
}

function releaseRecord(path: string, checkout: string, pid: number, token: string): void {
	withStateFileLockSync(path, () => {
		const record = readRecord(path);
		if (record?.checkout === checkout && record.pid === pid && record.processBirthToken === token) unlinkSync(path);
	});
}

function releaseMembership(checkout: string): void {
	const entry = held.get(checkout);
	if (entry === undefined) return;
	entry.count -= 1;
	if (entry.count > 0) return;
	held.delete(checkout);
	entry.stopHeartbeat();
	const token = processBirthToken(process.pid);
	try {
		if (token !== null) releaseRecord(entry.path, checkout, process.pid, token);
	} finally {
		wakeWaiters();
	}
}

interface JoinInput {
	checkout: string;
	member?: WriterSetMember;
	pid?: number;
	processBirthToken?: string;
	probe?: WriterSetProbe;
}

type JoinAttempt = { lease: WriterSetLease } | { waitingOn: string };

async function tryJoin(input: JoinInput, checkout: string, path: string, signal?: AbortSignal): Promise<JoinAttempt> {
	const member = input.member === undefined ? undefined : { ...input.member };
	// The record is exclusive, so a run that writes nothing never takes it (#420).
	if (member === undefined) return { lease: { checkout, path, bindRun: () => {}, release: () => {} } };
	const bindRun = (runId: string): void => {
		member.runId = runId;
	};
	const makeLease = (onRelease: () => void): JoinAttempt => {
		let released = false;
		return {
			lease: {
				checkout,
				path,
				bindRun,
				release: () => {
					if (released) return;
					released = true;
					onRelease();
				},
			},
		};
	};
	const ownerPid = input.pid ?? process.pid;
	const localOwner = ownerPid === process.pid;
	const token = input.processBirthToken ?? processBirthToken(ownerPid);
	if (token === null) throw new Error("dispatch: cannot establish the writer set owner's process birth token");
	const readRaw = (): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);
	const conflict = Symbol("writer-set snapshot changed");
	for (let attempt = 0; attempt < 32; attempt += 1) {
		const local = held.get(checkout);
		if (local !== undefined && localOwner) {
			// The attempt that asked is over. Its assignment gives its roots up while the wider ones wait, or two siblings
			// that asked for each other's roots would wait on each other, and holds the wider ones until it ends.
			const own = member.widened ? [...local.members].find((entry) => entry.runId === member.group) : undefined;
			if (own !== undefined) own.roots = [];
			for (const existing of local.members)
				if (membersConflict(existing, member)) return { waitingOn: `${describeMember(existing)} in this process` };
			if (own !== undefined) {
				own.group = member.group;
				own.roots = member.roots;
			}
			local.members.add(member);
			local.count += 1;
			return makeLease(() => {
				local.members.delete(member);
				releaseMembership(checkout);
			});
		}
		await makeDirectory(dirname(path));
		let stopHeartbeat: (() => void) | undefined;
		let entry: { count: number; path: string; members: Set<WriterSetMember>; stopHeartbeat: () => void } | undefined;
		try {
			const lockOptions = signal !== undefined ? { signal } : undefined;
			const prepared = await withStateFileLockSection(
				path,
				(): { waitingOn: string } | { before: string | null; contents: string } => {
					if (localOwner && held.has(checkout)) throw conflict;
					const nowMs = Date.now();
					const before = readRaw();
					const existing = readRecord(path);
					if (existing !== null && ownerAlive(existing, input.probe ?? defaultProbe, nowMs)) {
						const where = existing.host !== hostname() ? ` on host ${existing.host}` : "";
						return { waitingOn: `the writer set of pid ${existing.pid}${where}` };
					}
					const renewal = leaseRenewal(nowMs);
					const record: WriterSetRecord = {
						version: 2,
						checkout,
						host: hostname(),
						pid: ownerPid,
						processBirthToken: token,
						acquiredAt: renewal.heartbeatAt,
						...renewal,
					};
					return { before, contents: JSON.stringify(record, null, 2) };
				},
				lockOptions,
			);
			if ("waitingOn" in prepared) return prepared;
			await safeResourceWriteAsync(path, prepared.contents, {
				durable: false,
				withRename: (commit) =>
					withStateFileLockSection(
						path,
						() => {
							if ((localOwner && held.has(checkout)) || readRaw() !== prepared.before) throw conflict;
							commit();
							stopHeartbeat = startHeartbeat(path, checkout, ownerPid, token);
							if (localOwner) {
								entry = { count: 1, path, members: new Set<WriterSetMember>([member]), stopHeartbeat };
								held.set(checkout, entry);
								installExitHooks();
							}
						},
						lockOptions,
					),
			});
		} catch (error) {
			if (error === conflict) continue;
			throw error;
		}
		return makeLease(() => {
			entry?.members.delete(member);
			if (localOwner) releaseMembership(checkout);
			else {
				stopHeartbeat?.();
				releaseRecord(path, checkout, ownerPid, token);
			}
		});
	}
	throw new Error(`writer set join failed after 32 concurrent snapshot changes at ${checkout}`);
}

/**
 * Join the checkout's writer set. A member that would overlap a live set waits for it to empty, waking on every
 * release in this process and polling the record for other processes, until `deadlineAt` (a wall-clock instant, the
 * run's sealed deadline) passes or `signal` aborts; then it throws `WriterSetBusyError`. The wait itself is a span in
 * this process, so it runs on the monotonic clock from the deadline's distance at entry. `onQueued` is told once what
 * the join waits on.
 */
export async function joinWriterSet(
	input: JoinInput & {
		deadlineAt?: number;
		signal?: AbortSignal;
		pollMs?: number;
		onQueued?: (waitingOn: string) => void;
	},
): Promise<WriterSetLease> {
	const checkout = canonicalCheckout(input.checkout);
	const path = writerSetPath(checkout);
	const startedAt = performance.now();
	const deadline =
		input.deadlineAt === undefined ? Number.POSITIVE_INFINITY : startedAt + (input.deadlineAt - Date.now());
	let queued = false;
	for (;;) {
		input.signal?.throwIfAborted();
		const attempt = await tryJoin(input, checkout, path, input.signal);
		if ("lease" in attempt) {
			if (input.signal?.aborted) {
				attempt.lease.release();
				input.signal.throwIfAborted();
			}
			return attempt.lease;
		}
		const agent = input.member?.agentId ?? "writer";
		if (!queued) {
			queued = true;
			input.onQueued?.(attempt.waitingOn);
		}
		input.signal?.throwIfAborted();
		const remaining = deadline - performance.now();
		if (remaining <= 0) {
			throw new WriterSetBusyError(
				`writer_set_busy: ${agent} waited ${Math.round((performance.now() - startedAt) / 1000)} s for ${attempt.waitingOn} to finish writing in ${checkout}, and its run's deadline passed first. Wait for that work to settle, declare disjoint intent.write_roots, or use worktree: true.`,
				checkout,
			);
		}
		await new Promise<void>((resolveWait) => {
			const done = (): void => {
				clearTimeout(timer);
				waiters.delete(done);
				input.signal?.removeEventListener("abort", done);
				resolveWait();
			};
			const timer = setTimeout(done, Math.min(remaining, input.pollMs ?? WRITER_SET_POLL_MS));
			waiters.add(done);
			input.signal?.addEventListener("abort", done, { once: true });
			if (input.signal?.aborted) done();
		});
	}
}
