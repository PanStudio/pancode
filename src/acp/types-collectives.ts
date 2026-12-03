// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * ACP wire schemas for read-only collectives views (spec 8, 13 V3).
 *
 * Pure schema leaf: imports zero Node builtins and never touches the ledger writer so both the ACP server and the
 * GUI contracts / browser bundle can share one exact wire contract.
 */
import type { Static } from "typebox";
import { Type } from "typebox";
import {
	ACP_COLLECTIVES_DELTAS_METHOD,
	ACP_COLLECTIVES_FOLLOW_METHOD,
	ACP_COLLECTIVES_META_KEY,
	ACP_COLLECTIVES_SNAPSHOT_METHOD,
	ACP_COLLECTIVES_UPDATE_NOTIFICATION,
	closed,
	wireMethod,
} from "./types.js";

export {
	ACP_COLLECTIVES_DELTAS_METHOD,
	ACP_COLLECTIVES_FOLLOW_METHOD,
	ACP_COLLECTIVES_META_KEY,
	ACP_COLLECTIVES_SNAPSHOT_METHOD,
	ACP_COLLECTIVES_UPDATE_NOTIFICATION,
};

const shortStr = Type.String({ maxLength: 256 });
const medStr = Type.String({ maxLength: 1024 });
const longStr = Type.String({ maxLength: 4096 });
const nonNegInt = Type.Integer({ minimum: 0 });
const posInt = Type.Integer({ minimum: 1 });

export const AcpCollectivesAudience = Type.Union([Type.Literal("operator"), Type.Literal("acp-client")]);
export type AcpCollectivesAudience = Static<typeof AcpCollectivesAudience>;

export const AcpCollectivesCapability = Type.Object(
	{
		version: Type.Literal(1),
		snapshot: wireMethod,
		deltas: wireMethod,
		follow: wireMethod,
		notification: wireMethod,
	},
	closed,
);
export type AcpCollectivesCapability = Static<typeof AcpCollectivesCapability>;

export const AcpCollectivesRights = Type.Object(
	{
		read: Type.Boolean(),
		collect: Type.Boolean(),
		control: Type.Boolean(),
	},
	closed,
);
export type AcpCollectivesRights = Static<typeof AcpCollectivesRights>;

const AcpLedgerCursor = Type.Object(
	{
		epoch: nonNegInt,
		seq: nonNegInt,
	},
	closed,
);

export const AcpCollectivesCursor = Type.Object(
	{
		ledger: shortStr,
		epoch: nonNegInt,
		seq: nonNegInt,
		inherited: Type.Optional(Type.Record(shortStr, AcpLedgerCursor)),
	},
	closed,
);
export type AcpCollectivesCursor = Static<typeof AcpCollectivesCursor>;

const AcpLedgerAuthor = Type.Object(
	{
		principal: Type.Union([
			Type.Literal("host"),
			Type.Literal("main"),
			Type.Literal("operator"),
			Type.Literal("member"),
			Type.Literal("acp-client"),
		]),
		member: Type.Optional(shortStr),
		run: Type.Optional(shortStr),
		node: Type.Optional(shortStr),
	},
	closed,
);

const AcpCollectiveSettle = Type.Union([
	Type.Object({ kind: Type.Literal("all") }, closed),
	Type.Object({ kind: Type.Literal("gate"), cycles: posInt }, closed),
	Type.Object(
		{
			kind: Type.Literal("winner"),
			confirm: Type.Union([Type.Literal("operator"), Type.Literal("policy")]),
			/** Absent means the judge selects, which is today's default contest policy. */
			select: Type.Optional(Type.Literal("score")),
		},
		closed,
	),
	Type.Object(
		{
			kind: Type.Literal("synthesis"),
			synthesis: Type.Union([Type.Literal("none"), Type.Literal("vote"), Type.Literal("judge")]),
		},
		closed,
	),
]);

const AcpCollectivePolicy = Type.Object(
	{
		form: Type.Union([Type.Literal("peers"), Type.Literal("competitors"), Type.Literal("serialized")]),
		audience: Type.Union([Type.Literal("all"), Type.Literal("slot"), Type.Literal("round")]),
		carry: Type.Union([Type.Literal("none"), Type.Literal("output")]),
		failure: Type.Union([Type.Literal("continue"), Type.Literal("stop"), Type.Literal("halt-on-quality")]),
		settle: AcpCollectiveSettle,
		limits: Type.Object({ workers: posInt, writers: nonNegInt }, closed),
		origin: medStr,
		plan: Type.Optional(shortStr),
		isolation: Type.Union([Type.Literal("enforced"), Type.Literal("unenforced")]),
	},
	closed,
);

const AcpTaskDef = Type.Object(
	{
		title: medStr,
		dependsOn: Type.Array(shortStr, { maxItems: 64 }),
		writes: Type.Array(medStr, { maxItems: 32 }),
		brief: shortStr,
	},
	closed,
);

const AcpTaskView = Type.Object(
	{
		id: shortStr,
		rev: posInt,
		def: AcpTaskDef,
		state: Type.Union([
			Type.Literal("pending"),
			Type.Literal("ready"),
			Type.Literal("assigned"),
			Type.Literal("running"),
			Type.Literal("done"),
			Type.Literal("failed"),
			Type.Literal("cancelled"),
			Type.Literal("skipped"),
			Type.Literal("superseded"),
		]),
		attempts: Type.Array(shortStr, { maxItems: 128 }),
		skipped: Type.Optional(
			Type.Union([Type.Literal("unneeded"), Type.Literal("upstream-failed"), Type.Literal("upstream-cancelled")]),
		),
	},
	closed,
);

const AcpMemberCapabilities = Type.Object(
	{
		hostFacts: Type.Boolean(),
		readBoard: Type.Boolean(),
		propose: Type.Boolean(),
		peerData: Type.Boolean(),
		directive: Type.Boolean(),
		abort: Type.Boolean(),
	},
	closed,
);

const AcpMemberJoin = Type.Object(
	{
		agent: medStr,
		role: shortStr,
		run: shortStr,
		node: shortStr,
		route: Type.Object({ connection: medStr, model: medStr }, closed),
		capabilities: AcpMemberCapabilities,
	},
	closed,
);

const AcpMemberView = Type.Object(
	{
		id: shortStr,
		join: Type.Optional(AcpMemberJoin),
		attempts: Type.Array(shortStr, { maxItems: 128 }),
		live: Type.Boolean(),
	},
	closed,
);

const AcpAttemptEnd = Type.Object(
	{
		entry: shortStr,
		run: Type.Optional(shortStr),
		noRun: Type.Optional(
			Type.Union([
				Type.Literal("cancelled-before-spawn"),
				Type.Literal("queue-timeout"),
				Type.Literal("retry-suppressed"),
			]),
		),
		outcome: shortStr,
		settlement: Type.Optional(shortStr),
		evidence: Type.Optional(medStr),
		preview: Type.Optional(longStr),
	},
	closed,
);

const AcpAttemptView = Type.Object(
	{
		id: shortStr,
		member: shortStr,
		task: Type.Optional(shortStr),
		rev: Type.Optional(posInt),
		slot: Type.Optional(posInt),
		run: Type.Optional(shortStr),
		joined: Type.Boolean(),
		end: Type.Optional(AcpAttemptEnd),
	},
	closed,
);

const postedFields = {
	id: shortStr,
	author: AcpLedgerAuthor,
	at: shortStr,
	task: Type.Optional(shortStr),
};

const AcpClaimView = Type.Object(
	{
		...postedFields,
		scope: Type.Array(medStr, { maxItems: 16 }),
		intent: medStr,
		active: Type.Boolean(),
		released: Type.Optional(shortStr),
	},
	closed,
);

const AcpFindingView = Type.Object(
	{
		...postedFields,
		claim: medStr,
		path: Type.Optional(medStr),
		line: Type.Optional(posInt),
	},
	closed,
);

const AcpReviewView = Type.Object(
	{
		...postedFields,
		target: shortStr,
		passed: Type.Boolean(),
		evidence: medStr,
	},
	closed,
);

const AcpMessageView = Type.Object(
	{
		...postedFields,
		text: longStr,
		to: Type.Optional(Type.Array(shortStr, { maxItems: 16 })),
		refs: Type.Optional(Type.Array(shortStr, { maxItems: 16 })),
	},
	closed,
);

const AcpGraphProposalView = Type.Object(
	{
		...postedFields,
		tasks: Type.Array(
			Type.Object(
				{
					key: shortStr,
					title: medStr,
					dependsOn: Type.Array(shortStr, { maxItems: 16 }),
					writes: Type.Array(medStr, { maxItems: 16 }),
				},
				closed,
			),
			{ maxItems: 16 },
		),
	},
	closed,
);

const AcpCollectiveBoard = Type.Object(
	{
		claims: Type.Array(AcpClaimView, { maxItems: 256 }),
		findings: Type.Array(AcpFindingView, { maxItems: 256 }),
		reviews: Type.Array(AcpReviewView, { maxItems: 256 }),
		messages: Type.Array(AcpMessageView, { maxItems: 256 }),
		proposals: Type.Array(AcpGraphProposalView, { maxItems: 128 }),
	},
	closed,
);

const AcpBarrierView = Type.Object(
	{
		round: posInt,
		present: Type.Array(shortStr, { maxItems: 128 }),
		missing: Type.Array(Type.Object({ member: shortStr, reason: medStr }, closed), { maxItems: 128 }),
	},
	closed,
);

const AcpVerdictView = Type.Object(
	{
		id: shortStr,
		task: Type.Optional(shortStr),
		outcome: Type.Union([
			Type.Literal("passed"),
			Type.Literal("failed"),
			Type.Literal("exhausted"),
			Type.Literal("winner"),
			Type.Literal("no-winner"),
		]),
		winner: Type.Optional(shortStr),
		cycle: posInt,
		decision: medStr,
		packet: shortStr,
		decisions: Type.Array(
			Type.Object({ id: shortStr, act: Type.Union([Type.Literal("confirm"), Type.Literal("apply")]) }, closed),
			{ maxItems: 32 },
		),
	},
	closed,
);

const AcpDirectiveView = Type.Object(
	{
		id: shortStr,
		target: shortStr,
		sequence: posInt,
		bytes: nonNegInt,
		hash: shortStr,
		status: Type.Union([Type.Literal("recorded"), Type.Literal("applied"), Type.Literal("rejected")]),
		reason: Type.Optional(medStr),
	},
	closed,
);

const AcpGrantView = Type.Object(
	{
		entry: shortStr,
		member: shortStr,
		request: shortStr,
		tool: shortStr,
		actionClass: shortStr,
		state: Type.Union([
			Type.Literal("pending"),
			Type.Literal("authorized"),
			Type.Literal("denied"),
			Type.Literal("expired"),
			Type.Literal("revoked"),
			Type.Literal("completed"),
			Type.Literal("failed"),
		]),
	},
	closed,
);

const AcpStopView = Type.Object(
	{
		id: shortStr,
		author: AcpLedgerAuthor,
		target: shortStr,
		reason: medStr,
	},
	closed,
);

const AcpCollectiveClose = Type.Object(
	{
		outcome: Type.Union([
			Type.Literal("succeeded"),
			Type.Literal("failed"),
			Type.Literal("canceled"),
			Type.Literal("partial"),
		]),
		manifest: shortStr,
	},
	closed,
);

const AcpRunLifecycleSummary = Type.Object(
	{
		phase: shortStr,
		terminal: Type.Boolean(),
		outcome: Type.Optional(shortStr),
	},
	closed,
);

export const AcpScopedCollective = Type.Object(
	{
		id: shortStr,
		ledger: shortStr,
		status: Type.Union([
			Type.Literal("open"),
			Type.Literal("settling"),
			Type.Literal("closed"),
			Type.Literal("collected"),
			Type.Literal("told"),
		]),
		policy: AcpCollectivePolicy,
		opened: shortStr,
		tasks: Type.Array(AcpTaskView, { maxItems: 256 }),
		members: Type.Array(AcpMemberView, { maxItems: 128 }),
		attempts: Type.Array(AcpAttemptView, { maxItems: 512 }),
		board: AcpCollectiveBoard,
		round: posInt,
		barriers: Type.Array(AcpBarrierView, { maxItems: 128 }),
		verdicts: Type.Array(AcpVerdictView, { maxItems: 128 }),
		directives: Type.Array(AcpDirectiveView, { maxItems: 256 }),
		grants: Type.Array(AcpGrantView, { maxItems: 256 }),
		stops: Type.Array(AcpStopView, { maxItems: 128 }),
		close: Type.Optional(AcpCollectiveClose),
		collectedBy: Type.Optional(shortStr),
		told: Type.Boolean(),
		rights: AcpCollectivesRights,
		inheritedFrom: Type.Optional(shortStr),
		runLifecycles: Type.Optional(Type.Record(shortStr, AcpRunLifecycleSummary)),
	},
	closed,
);
export type AcpScopedCollective = Static<typeof AcpScopedCollective>;

export const AcpCollectivesSnapshot = Type.Object(
	{
		ledger: shortStr,
		cursor: AcpCollectivesCursor,
		audience: AcpCollectivesAudience,
		collectives: Type.Array(AcpScopedCollective, { maxItems: 128 }),
		damage: Type.Optional(Type.Record(shortStr, medStr)),
	},
	closed,
);
export type AcpCollectivesSnapshot = Static<typeof AcpCollectivesSnapshot>;

/** One view entry returned by `_pancode/collectives/deltas` (never carries `prev` or `flow`). */
export const AcpCollectivesDeltaEntry = Type.Object(
	{
		v: posInt,
		seq: posInt,
		id: shortStr,
		at: shortStr,
		ledger: shortStr,
		collective: shortStr,
		author: AcpLedgerAuthor,
		aud: shortStr,
		task: Type.Optional(shortStr),
		to: Type.Optional(Type.Array(shortStr, { maxItems: 16 })),
		refs: Type.Optional(Type.Array(shortStr, { maxItems: 16 })),
		body: Type.Object({ kind: shortStr }, { additionalProperties: true }),
		restricted: Type.Optional(Type.Literal(true)),
	},
	closed,
);
export type AcpCollectivesDeltaEntry = Static<typeof AcpCollectivesDeltaEntry>;

export const AcpCollectivesDeltas = Type.Union([
	Type.Object(
		{
			resync: Type.Literal(false),
			ledger: shortStr,
			cursor: AcpCollectivesCursor,
			entries: Type.Array(AcpCollectivesDeltaEntry, { maxItems: 1024 }),
			more: Type.Boolean(),
		},
		closed,
	),
	Type.Object(
		{
			resync: Type.Literal(true),
			ledger: shortStr,
			reason: medStr,
		},
		closed,
	),
]);
export type AcpCollectivesDeltas = Static<typeof AcpCollectivesDeltas>;

export const AcpCollectivesFollowResult = Type.Object(
	{
		sessionId: shortStr,
		ledger: shortStr,
		following: Type.Boolean(),
		cursor: Type.Optional(AcpCollectivesCursor),
	},
	closed,
);
export type AcpCollectivesFollowResult = Static<typeof AcpCollectivesFollowResult>;

export const AcpCollectivesUpdateNotification = Type.Object(
	{
		sessionId: shortStr,
		ledger: shortStr,
		seq: nonNegInt,
	},
	closed,
);
export type AcpCollectivesUpdateNotification = Static<typeof AcpCollectivesUpdateNotification>;
