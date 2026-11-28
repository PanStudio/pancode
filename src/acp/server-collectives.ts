// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Scoped ACP methods for read-only collectives views (spec 8, 13 V3):
 * `_pancode/collectives/snapshot`, `_pancode/collectives/deltas`, `_pancode/collectives/follow`,
 * and the coalesced `_pancode/collectives/updated` wake notification.
 *
 * Audience scoping:
 * - `"gui"` (`clientInfo.name === "pancode-gui"`) gets the operator (`coord`) view with D16 rights.
 * - Any other ACP client (`"acp"`) gets a narrower read-only view: `rights` downgraded to read-only,
 *   fail-closed flow policy (`flowAdmits: () => false`), and coord-only governance entries, peer board
 *   entries, attempt previews/evidence, and internal damage paths redacted.
 *
 * Never imports `AgentLedger` or any ledger writer; depends only on V1's read-only view contract.
 */
import { isRecord } from "../core/type-guards.js";
import type { CollectiveView, LedgerReader, LedgerViewEntry } from "../domains/agentives/index.js";
import { AcpRequestError, acpErrorMessage } from "./errors.js";
import { boundedText, boundString } from "./server-bounds.js";
import { assertParamKeys } from "./server-guards.js";
import type { AcpServerScope } from "./server-scope.js";
import type {
	AcpCollectivesAudience,
	AcpCollectivesCursor,
	AcpCollectivesDeltaEntry,
	AcpCollectivesDeltas,
	AcpCollectivesFollowResult,
	AcpCollectivesRights,
	AcpCollectivesSnapshot,
	AcpScopedCollective,
} from "./types-collectives.js";
import {
	ACP_COLLECTIVES_DELTAS_METHOD,
	ACP_COLLECTIVES_FOLLOW_METHOD,
	ACP_COLLECTIVES_SNAPSHOT_METHOD,
	ACP_COLLECTIVES_UPDATE_NOTIFICATION,
} from "./types-collectives.js";

const ACP_COLLECTIVES_MIN_DELTA_BYTES = 1024;
const ACP_COLLECTIVES_MAX_DELTA_BYTES = 256 * 1024;

/** Structural match to `src/session-control/collectives-view.ts` so Stage 0 never imports the writer. */
export interface AcpCollectivesInheritedSpec {
	readonly ledger: string;
	readonly cutoffAt?: string;
	readonly cutoffSeq?: number;
	readonly parentTurnId?: string;
}

export interface AcpCollectivesViewScope {
	readonly ledger: string;
	readonly reader: LedgerReader;
	readonly inherited?: readonly AcpCollectivesInheritedSpec[];
}

export interface AcpCollectivesRunLifecycleSummary {
	readonly phase: string;
	readonly terminal?: boolean;
	readonly outcome?: string | null;
	readonly view?: string;
}

export interface AcpCollectivesScopedSource extends CollectiveView {
	readonly ledger: string;
	readonly rights: AcpCollectivesRights;
	readonly inheritedFrom?: string | AcpCollectivesInheritedSpec;
	readonly runLifecycles?: Readonly<Record<string, AcpCollectivesRunLifecycleSummary>>;
}

export interface AcpCollectivesSnapshotSource {
	readonly ledger: string;
	readonly cursor: AcpCollectivesCursor;
	readonly collectives: readonly AcpCollectivesScopedSource[];
	readonly damage?: Readonly<Record<string, string>>;
}

export type AcpCollectivesDeltasSource =
	| {
			readonly resync: false;
			readonly ledger: string;
			readonly cursor: AcpCollectivesCursor;
			readonly entries: readonly LedgerViewEntry[];
			readonly more: boolean;
	  }
	| {
			readonly resync: true;
			readonly ledger: string;
			readonly reason: string;
	  };

export interface AcpCollectivesSignal {
	readonly ledger: string;
	readonly seq: number;
}

export interface AcpCollectivesViewService {
	snapshot(scope: AcpCollectivesViewScope): AcpCollectivesSnapshotSource | Promise<AcpCollectivesSnapshotSource>;
	deltas(
		scope: AcpCollectivesViewScope,
		from: AcpCollectivesCursor,
		maxBytes?: number,
	): AcpCollectivesDeltasSource | Promise<AcpCollectivesDeltasSource>;
	subscribe(scope: AcpCollectivesViewScope, listener: (signal: AcpCollectivesSignal) => void): () => void;
	close?(): void;
}

export interface AcpCollectivesProvider {
	readonly service: AcpCollectivesViewService;
	resolveScope(sessionId: string, reader: LedgerReader): AcpCollectivesViewScope;
}

/** Structural entry kinds exposed to non-GUI external ACP clients; board & coord governance stay hidden. */
const ACP_CLIENT_DELTA_KINDS: ReadonlySet<string> = new Set([
	"collective.open",
	"graph.revise",
	"task.assign",
	"task.skip",
	"member.join",
	"attempt.end",
	"round.barrier",
	"stop",
	"collective.close",
	"collective.collect",
	"collective.told",
]);

function audienceForSurface(surface: "gui" | "acp"): AcpCollectivesAudience {
	return surface === "gui" ? "operator" : "acp-client";
}

function readerForAudience(audience: AcpCollectivesAudience): LedgerReader {
	// Operator (`gui`) sees the `coord` view; external ACP clients fail closed on flow restrictions.
	return audience === "operator" ? { role: "coord" } : { role: "coord", flowAdmits: () => false };
}

function parseNonNegInt(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new AcpRequestError(-32602, `${field} must be a non-negative integer`, { code: "invalid_params" });
	}
	return value;
}

function parseCursor(raw: unknown): AcpCollectivesCursor {
	if (!isRecord(raw)) {
		throw new AcpRequestError(-32602, "cursor must be an object", { code: "invalid_params" });
	}
	assertParamKeys(raw, new Set(["ledger", "epoch", "seq", "inherited"]));
	if (typeof raw.ledger !== "string" || raw.ledger.trim().length === 0 || raw.ledger.length > 256) {
		throw new AcpRequestError(-32602, "cursor.ledger must be a non-empty string", { code: "invalid_params" });
	}
	const epoch = parseNonNegInt(raw.epoch, "cursor.epoch");
	const seq = parseNonNegInt(raw.seq, "cursor.seq");
	let inherited: Record<string, { epoch: number; seq: number }> | undefined;
	if (raw.inherited !== undefined) {
		if (!isRecord(raw.inherited)) {
			throw new AcpRequestError(-32602, "cursor.inherited must be an object", { code: "invalid_params" });
		}
		inherited = {};
		const keys = Object.keys(raw.inherited);
		if (keys.length > 64) {
			throw new AcpRequestError(-32602, "cursor.inherited has too many entries", { code: "invalid_params" });
		}
		for (const key of keys) {
			const entry = raw.inherited[key];
			if (!isRecord(entry)) {
				throw new AcpRequestError(-32602, `cursor.inherited.${key} must be an object`, { code: "invalid_params" });
			}
			assertParamKeys(entry, new Set(["epoch", "seq"]));
			inherited[boundString(key, 256)] = {
				epoch: parseNonNegInt(entry.epoch, `cursor.inherited.${key}.epoch`),
				seq: parseNonNegInt(entry.seq, `cursor.inherited.${key}.seq`),
			};
		}
	}
	return {
		ledger: raw.ledger,
		epoch,
		seq,
		...(inherited !== undefined ? { inherited } : {}),
	};
}

function parseMaxBytes(raw: unknown): number | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
		throw new AcpRequestError(-32602, "maxBytes must be a positive integer", { code: "invalid_params" });
	}
	return Math.max(ACP_COLLECTIVES_MIN_DELTA_BYTES, Math.min(raw, ACP_COLLECTIVES_MAX_DELTA_BYTES));
}

function projectCursor(cursor: AcpCollectivesCursor): AcpCollectivesCursor {
	let inherited: Record<string, { epoch: number; seq: number }> | undefined;
	if (cursor.inherited !== undefined) {
		inherited = {};
		for (const [ledgerId, cur] of Object.entries(cursor.inherited)) {
			inherited[boundString(ledgerId, 256)] = { epoch: cur.epoch, seq: cur.seq };
		}
	}
	return {
		ledger: boundString(cursor.ledger, 256),
		epoch: cursor.epoch,
		seq: cursor.seq,
		...(inherited !== undefined ? { inherited } : {}),
	};
}

function projectAuthor(author: CollectiveView["stops"][number]["author"]) {
	return {
		principal: author.principal,
		...(author.member !== undefined ? { member: boundString(author.member, 256) } : {}),
		...(author.run !== undefined ? { run: boundString(author.run, 256) } : {}),
		...(author.node !== undefined ? { node: boundString(author.node, 256) } : {}),
	};
}

function projectCollective(item: AcpCollectivesScopedSource, audience: AcpCollectivesAudience): AcpScopedCollective {
	const operator = audience === "operator";
	const rights: AcpCollectivesRights = operator
		? { read: item.rights.read, collect: item.rights.collect, control: item.rights.control }
		: { read: true, collect: false, control: false };
	const runLifecycles =
		item.runLifecycles === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(item.runLifecycles).map(([runId, state]) => [
						boundString(runId, 256),
						{
							phase: boundString(state.phase, 64),
							terminal: state.terminal ?? (state.phase === "ended" || state.phase === "settled"),
							...(state.outcome !== undefined && state.outcome !== null ? { outcome: boundString(state.outcome, 64) } : {}),
						},
					]),
				);
	const inheritedLedger =
		item.inheritedFrom === undefined
			? undefined
			: typeof item.inheritedFrom === "string"
				? item.inheritedFrom
				: item.inheritedFrom.ledger;

	return {
		id: boundString(item.id, 256),
		ledger: boundString(item.ledger, 256),
		status: item.status,
		policy: {
			form: item.policy.form,
			audience: item.policy.audience,
			carry: item.policy.carry,
			failure: item.policy.failure,
			settle: item.policy.settle,
			limits: { workers: item.policy.limits.workers, writers: item.policy.limits.writers },
			origin: boundString(item.policy.origin, 1024),
			...(item.policy.plan !== undefined ? { plan: boundString(item.policy.plan, 256) } : {}),
			isolation: item.policy.isolation,
		},
		opened: boundString(item.opened, 256),
		tasks: item.tasks.slice(0, 256).map((task) => ({
			id: boundString(task.id, 256),
			rev: task.rev,
			def: {
				title: boundString(task.def.title, 1024),
				dependsOn: task.def.dependsOn.slice(0, 64).map((dep) => boundString(dep, 256)),
				writes: operator ? task.def.writes.slice(0, 32).map((path) => boundString(path, 1024)) : [],
				brief: boundString(task.def.brief, 256),
			},
			state: task.state,
			attempts: task.attempts.slice(0, 128).map((id) => boundString(id, 256)),
			...(task.skipped !== undefined ? { skipped: task.skipped } : {}),
		})),
		members: item.members.slice(0, 128).map((member) => ({
			id: boundString(member.id, 256),
			...(member.join !== undefined
				? {
						join: {
							agent: boundString(member.join.agent, 1024),
							role: boundString(member.join.role, 256),
							run: boundString(member.join.run, 256),
							node: boundString(member.join.node, 256),
							route: {
								connection: boundString(member.join.route.connection, 1024),
								model: boundString(member.join.route.model, 1024),
							},
							capabilities: { ...member.join.capabilities },
						},
					}
				: {}),
			attempts: member.attempts.slice(0, 128).map((id) => boundString(id, 256)),
			live: member.live,
		})),
		attempts: item.attempts.slice(0, 512).map((attempt) => ({
			id: boundString(attempt.id, 256),
			member: boundString(attempt.member, 256),
			...(attempt.task !== undefined ? { task: boundString(attempt.task, 256) } : {}),
			...(attempt.rev !== undefined ? { rev: attempt.rev } : {}),
			...(attempt.slot !== undefined ? { slot: attempt.slot } : {}),
			...(attempt.run !== undefined ? { run: boundString(attempt.run, 256) } : {}),
			joined: attempt.joined,
			...(attempt.end !== undefined
				? {
						end: {
							entry: boundString(attempt.end.entry, 256),
							...(attempt.end.run !== undefined ? { run: boundString(attempt.end.run, 256) } : {}),
							...(attempt.end.noRun !== undefined ? { noRun: attempt.end.noRun } : {}),
							outcome: boundString(attempt.end.outcome, 256),
							...(attempt.end.settlement !== undefined ? { settlement: boundString(attempt.end.settlement, 256) } : {}),
							...(operator && attempt.end.evidence !== undefined ? { evidence: boundedText(attempt.end.evidence, 1024) } : {}),
							...(operator && attempt.end.preview !== undefined ? { preview: boundedText(attempt.end.preview, 4096) } : {}),
						},
					}
				: {}),
		})),
		board: operator
			? {
					claims: item.board.claims.slice(0, 256).map((c) => ({
						id: boundString(c.id, 256),
						author: projectAuthor(c.author),
						at: boundString(c.at, 256),
						...(c.task !== undefined ? { task: boundString(c.task, 256) } : {}),
						scope: c.scope.slice(0, 16).map((s) => boundString(s, 1024)),
						intent: boundedText(c.intent, 1024),
						active: c.active,
						...(c.released !== undefined ? { released: boundString(c.released, 256) } : {}),
					})),
					findings: item.board.findings.slice(0, 256).map((f) => ({
						id: boundString(f.id, 256),
						author: projectAuthor(f.author),
						at: boundString(f.at, 256),
						...(f.task !== undefined ? { task: boundString(f.task, 256) } : {}),
						claim: boundedText(f.claim, 1024),
						...(f.path !== undefined ? { path: boundString(f.path, 1024) } : {}),
						...(f.line !== undefined ? { line: f.line } : {}),
					})),
					reviews: item.board.reviews.slice(0, 256).map((r) => ({
						id: boundString(r.id, 256),
						author: projectAuthor(r.author),
						at: boundString(r.at, 256),
						...(r.task !== undefined ? { task: boundString(r.task, 256) } : {}),
						target: boundString(r.target, 256),
						passed: r.passed,
						evidence: boundedText(r.evidence, 1024),
					})),
					messages: item.board.messages.slice(0, 256).map((m) => ({
						id: boundString(m.id, 256),
						author: projectAuthor(m.author),
						at: boundString(m.at, 256),
						...(m.task !== undefined ? { task: boundString(m.task, 256) } : {}),
						text: boundedText(m.text, 4096),
						...(m.to !== undefined ? { to: m.to.slice(0, 16).map((t) => boundString(t, 256)) } : {}),
						...(m.refs !== undefined ? { refs: m.refs.slice(0, 16).map((r) => boundString(r, 256)) } : {}),
					})),
					proposals: item.board.proposals.slice(0, 128).map((p) => ({
						id: boundString(p.id, 256),
						author: projectAuthor(p.author),
						at: boundString(p.at, 256),
						...(p.task !== undefined ? { task: boundString(p.task, 256) } : {}),
						tasks: p.tasks.slice(0, 16).map((t) => ({
							key: boundString(t.key, 256),
							title: boundString(t.title, 1024),
							dependsOn: t.dependsOn.slice(0, 16).map((d) => boundString(d, 256)),
							writes: t.writes.slice(0, 16).map((w) => boundString(w, 1024)),
						})),
					})),
				}
			: { claims: [], findings: [], reviews: [], messages: [], proposals: [] },
		round: item.round,
		barriers: item.barriers.slice(0, 128).map((b) => ({
			round: b.round,
			present: b.present.slice(0, 128).map((m) => boundString(m, 256)),
			missing: b.missing.slice(0, 128).map((m) => ({
				member: boundString(m.member, 256),
				reason: boundedText(m.reason, 1024),
			})),
		})),
		verdicts: operator
			? item.verdicts.slice(0, 128).map((v) => ({
					id: boundString(v.id, 256),
					...(v.task !== undefined ? { task: boundString(v.task, 256) } : {}),
					outcome: v.outcome,
					...(v.winner !== undefined ? { winner: boundString(v.winner, 256) } : {}),
					cycle: v.cycle,
					decision: boundedText(v.decision, 1024),
					packet: boundString(v.packet, 256),
					decisions: v.decisions.slice(0, 32).map((d) => ({ id: boundString(d.id, 256), act: d.act })),
				}))
			: [],
		directives: operator
			? item.directives.slice(0, 256).map((d) => ({
					id: boundString(d.id, 256),
					target: boundString(d.target, 256),
					sequence: d.sequence,
					bytes: d.bytes,
					hash: boundString(d.hash, 256),
					status: d.status,
					...(d.reason !== undefined ? { reason: boundedText(d.reason, 1024) } : {}),
				}))
			: [],
		grants: operator
			? item.grants.slice(0, 256).map((g) => ({
					entry: boundString(g.entry, 256),
					member: boundString(g.member, 256),
					request: boundString(g.request, 256),
					tool: boundString(g.tool, 256),
					actionClass: boundString(g.actionClass, 256),
					state: g.state,
				}))
			: [],
		stops: item.stops.slice(0, 128).map((s) => ({
			id: boundString(s.id, 256),
			author: projectAuthor(s.author),
			target: boundString(s.target, 256),
			reason: boundedText(s.reason, 1024),
		})),
		...(item.close !== undefined
			? { close: { outcome: item.close.outcome, manifest: boundString(item.close.manifest, 256) } }
			: {}),
		...(item.collectedBy !== undefined ? { collectedBy: boundString(item.collectedBy, 256) } : {}),
		told: item.told,
		rights,
		...(inheritedLedger !== undefined ? { inheritedFrom: boundString(inheritedLedger, 256) } : {}),
		...(runLifecycles !== undefined ? { runLifecycles } : {}),
	};
}

function projectSnapshot(
	source: AcpCollectivesSnapshotSource,
	audience: AcpCollectivesAudience,
): AcpCollectivesSnapshot {
	const damage =
		source.damage === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(source.damage).map(([ledgerId, reason]) => [
						boundString(ledgerId, 256),
						audience === "operator" ? boundedText(reason, 1024) : "ledger damaged",
					]),
				);
	return {
		ledger: boundString(source.ledger, 256),
		cursor: projectCursor(source.cursor),
		audience,
		collectives: source.collectives.slice(0, 128).map((item) => projectCollective(item, audience)),
		...(damage !== undefined && Object.keys(damage).length > 0 ? { damage } : {}),
	};
}

function projectDeltaEntry(
	entry: LedgerViewEntry,
	ledger: string,
	audience: AcpCollectivesAudience,
): AcpCollectivesDeltaEntry | null {
	const operator = audience === "operator";
	if (!operator) {
		if (entry.restricted === true) return null;
		if (!ACP_CLIENT_DELTA_KINDS.has(entry.body.kind)) return null;
	}
	// Defensively strip any sensitive/raw fields (`prev`, `flow`, directive text, grant args) and narrow for acp-client.
	const bodyRecord = entry.body as Record<string, unknown>;
	let safeBody: Record<string, unknown> & { kind: string };
	if (entry.body.kind === "attempt.end" && !operator) {
		const { preview: _p, evidence: _e, ...rest } = bodyRecord;
		safeBody = { ...rest, kind: "attempt.end" };
	} else if (entry.body.kind === "graph.revise" && !operator) {
		// Strip workspace write paths from graph revisions for external ACP clients.
		const add = Array.isArray(bodyRecord.add)
			? bodyRecord.add.map((item) =>
					isRecord(item) && isRecord(item.def) ? { ...item, def: { ...item.def, writes: [] } } : item,
				)
			: [];
		const revise = Array.isArray(bodyRecord.revise)
			? bodyRecord.revise.map((item) =>
					isRecord(item) && isRecord(item.def) ? { ...item, def: { ...item.def, writes: [] } } : item,
				)
			: [];
		safeBody = { ...bodyRecord, kind: "graph.revise", add, revise };
	} else if (entry.body.kind === "directive") {
		// Directives carry only metadata (target, sequence, bytes, hash), never directive text.
		safeBody = {
			kind: "directive",
			target: bodyRecord.target,
			sequence: bodyRecord.sequence,
			bytes: bodyRecord.bytes,
			hash: bodyRecord.hash,
		};
	} else if (entry.body.kind === "grant") {
		// Grants carry only metadata (member, request, tool, actionClass, state), never tool arguments.
		safeBody = {
			kind: "grant",
			member: bodyRecord.member,
			request: bodyRecord.request,
			tool: bodyRecord.tool,
			actionClass: bodyRecord.actionClass,
			state: bodyRecord.state,
		};
	} else {
		safeBody = { ...bodyRecord, kind: boundString(entry.body.kind, 256) };
	}

	return {
		v: entry.v,
		seq: entry.seq,
		id: boundString(entry.id, 256),
		at: boundString(entry.at, 256),
		ledger: boundString(ledger, 256),
		collective: boundString(entry.collective, 256),
		author: projectAuthor(entry.author),
		aud: boundString(entry.aud, 256),
		...(entry.task !== undefined ? { task: boundString(entry.task, 256) } : {}),
		...(entry.to !== undefined ? { to: entry.to.slice(0, 16).map((t) => boundString(t, 256)) } : {}),
		...(entry.refs !== undefined ? { refs: entry.refs.slice(0, 16).map((r) => boundString(r, 256)) } : {}),
		body: safeBody,
		...(operator && entry.restricted === true ? { restricted: true as const } : {}),
	};
}

function projectDeltas(source: AcpCollectivesDeltasSource, audience: AcpCollectivesAudience): AcpCollectivesDeltas {
	if (source.resync) {
		return {
			resync: true,
			ledger: boundString(source.ledger, 256),
			reason: boundedText(source.reason, 1024),
		};
	}
	const entries: AcpCollectivesDeltaEntry[] = [];
	for (const entry of source.entries) {
		if (entries.length >= 1024) break;
		const projected = projectDeltaEntry(entry, source.ledger, audience);
		if (projected !== null) entries.push(projected);
	}
	return {
		resync: false,
		ledger: boundString(source.ledger, 256),
		cursor: projectCursor(source.cursor),
		entries,
		more: source.more,
	};
}

export interface AcpServerCollectives {
	dispose(): void;
}

export function registerAcpServerCollectives(scope: AcpServerScope): AcpServerCollectives {
	const { options } = scope;
	const follows = new Map<string, () => void>();

	const stopFollow = (sessionId: string): void => {
		const off = follows.get(sessionId);
		if (off === undefined) return;
		follows.delete(sessionId);
		off();
	};

	const requireProvider = (): AcpCollectivesProvider => {
		if (options.collectives === undefined) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		return options.collectives;
	};

	options.transport.onRequest(ACP_COLLECTIVES_SNAPSHOT_METHOD, async (params): Promise<AcpCollectivesSnapshot> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId"]));
		const provider = requireProvider();
		const session = scope.guards.getSession(request);
		const audience = audienceForSurface(scope.handshake.clientSurface);
		const viewScope = provider.resolveScope(session.id, readerForAudience(audience));
		try {
			const snap = await provider.service.snapshot(viewScope);
			return projectSnapshot(snap, audience);
		} catch (error) {
			options.diagnostics?.(`collectives snapshot failed: ${acpErrorMessage(error)}`);
			throw new AcpRequestError(-32603, "collectives snapshot failed", { code: "internal_error" });
		}
	});

	options.transport.onRequest(ACP_COLLECTIVES_DELTAS_METHOD, async (params): Promise<AcpCollectivesDeltas> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "cursor", "maxBytes"]));
		const provider = requireProvider();
		const session = scope.guards.getSession(request);
		const cursor = parseCursor(request.cursor);
		const maxBytes = parseMaxBytes(request.maxBytes);
		const audience = audienceForSurface(scope.handshake.clientSurface);
		const viewScope = provider.resolveScope(session.id, readerForAudience(audience));
		try {
			const result = await provider.service.deltas(viewScope, cursor, maxBytes);
			return projectDeltas(result, audience);
		} catch (error) {
			options.diagnostics?.(`collectives deltas failed: ${acpErrorMessage(error)}`);
			throw new AcpRequestError(-32603, "collectives deltas failed", { code: "internal_error" });
		}
	});

	options.transport.onRequest(ACP_COLLECTIVES_FOLLOW_METHOD, async (params): Promise<AcpCollectivesFollowResult> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "follow"]));
		const provider = requireProvider();
		const session = scope.guards.getSession(request);
		if (request.follow !== undefined && typeof request.follow !== "boolean") {
			throw new AcpRequestError(-32602, "follow must be a boolean", { code: "invalid_params" });
		}
		const follow = request.follow ?? true;
		const audience = audienceForSurface(scope.handshake.clientSurface);
		const viewScope = provider.resolveScope(session.id, readerForAudience(audience));
		stopFollow(session.id);
		if (!follow) {
			return { sessionId: session.id, ledger: boundString(viewScope.ledger, 256), following: false };
		}
		const off = provider.service.subscribe(viewScope, (signal) => {
			if (!scope.handshake.initialized || !scope.sessions.has(session.id)) {
				stopFollow(session.id);
				return;
			}
			options.transport.notify(ACP_COLLECTIVES_UPDATE_NOTIFICATION, {
				sessionId: session.id,
				ledger: boundString(signal.ledger, 256),
				seq: signal.seq,
			});
		});
		follows.set(session.id, off);
		try {
			const snap = await provider.service.snapshot(viewScope);
			return {
				sessionId: session.id,
				ledger: boundString(snap.ledger, 256),
				following: true,
				cursor: projectCursor(snap.cursor),
			};
		} catch (error) {
			stopFollow(session.id);
			options.diagnostics?.(`collectives follow failed: ${acpErrorMessage(error)}`);
			throw new AcpRequestError(-32603, "collectives follow failed", { code: "internal_error" });
		}
	});

	return {
		dispose() {
			for (const off of follows.values()) off();
			follows.clear();
		},
	};
}
