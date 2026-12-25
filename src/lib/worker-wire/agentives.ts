// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent ledger's entry shapes. They live on the wire layer because the worker mirror parses the entries it is
 * sent and refuses a bad proposal before it leaves the worker, and `src/worker` may not value-import a domain. The
 * host kernel (`src/domains/agentives`) validates with the same schemas, so a worker-local refusal and the host's
 * read the same.
 *
 * A proposer supplies the collective, refs, task, addressees and a body of a proposed kind. Every other field of an
 * entry is stamped by the host. Out-of-bounds input is refused, never truncated.
 */
import type { Static, TSchema } from "typebox";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { checkRecordSchema } from "../../core/telemetry/record-check.js";
import { RUN_OUTCOMES } from "../../core/telemetry/run-vocabulary.js";

/** One encoded entry line, framing included. */
export const LEDGER_ENTRY_MAX_BYTES = 8192;
/** Discretionary posts one attempt may land (D9). Not configurable. */
export const LEDGER_POSTS_PER_ATTEMPT = 20;
/**
 * Maximum candidate scores attached to one contest verdict entry: above today's
 * 4-candidate cap while keeping a verdict entry under the 8,192-byte entry cap.
 */
export const LEDGER_VERDICT_MAX_SCORES = 8;

const COLLECTIVE_ID = "^c[1-9][0-9]*$";
const SEAT_ID = "^m[1-9][0-9]*$";
const TASK_ID = "^t[1-9][0-9]*$";
/** `e<seq>`: short enough that a weak model can retype it from a board. */
const ENTRY_ID = "^e[1-9][0-9]*$";
const DIGEST = "^[0-9a-f]{64}$";
const GIT_HASH = "^[0-9a-f]{40}(?:[0-9a-f]{24})?$";
const PATCH_ID = "^(?:|[0-9a-f]{40}(?:[0-9a-f]{24})?)$";
const HUNK_DIGEST = "^[0-9a-f]{16,64}$";

/** Max hunk digests stored on one submission entry, keeping lines well under `LEDGER_ENTRY_MAX_BYTES`. */
export const SUBMISSION_MAX_HUNKS = 64;

const CollectiveId = Type.String({ pattern: COLLECTIVE_ID });
const SeatId = Type.String({ pattern: SEAT_ID });
const TaskId = Type.String({ pattern: TASK_ID });
const EntryId = Type.String({ pattern: ENTRY_ID });
const Digest = Type.String({ pattern: DIGEST });
const GitHash = Type.String({ pattern: GIT_HASH });
const PatchId = Type.String({ pattern: PATCH_ID });
const HunkDigest = Type.String({ pattern: HUNK_DIGEST });
const Text = (max: number) => Type.String({ minLength: 1, maxLength: max });
const Count = (minimum: number) => Type.Integer({ minimum });
const Strict = { additionalProperties: false } as const;

/** Who may read an entry: `coord` (host, operator, main), `all` members, one seat, or one seat until a round barrier. */
const Audience = Type.String({ pattern: "^(coord|all|slot:m[1-9][0-9]*|round:[1-9][0-9]*:m[1-9][0-9]*)$" });
export type LedgerAudience = "coord" | "all" | `slot:${string}` | `round:${number}:${string}`;

const LEDGER_PRINCIPALS = ["host", "main", "operator", "member", "acp-client"] as const;

const Author = Type.Object(
	{
		principal: Type.Enum(LEDGER_PRINCIPALS),
		member: Type.Optional(SeatId),
		run: Type.Optional(Text(128)),
		host: Type.Optional(Text(128)),
	},
	Strict,
);
export type LedgerAuthor = Static<typeof Author>;

const Body = <K extends string, P extends Record<string, TSchema>>(kind: K, properties: P) =>
	Type.Object({ kind: Type.Literal(kind), ...properties }, Strict);

const Paths = Type.Array(Text(200), { maxItems: 8 });

/** Proposed by members and main, as coordination data. None changes what any agent is asked to do. */
const PROPOSED_BODIES = {
	claim: Body("claim", { scope: Type.Array(Text(200), { minItems: 1, maxItems: 8 }), intent: Text(200) }),
	/** Cites the claim it releases in `refs`. */
	release: Body("release", {}),
	message: Body("message", { text: Text(1000) }),
	finding: Body("finding", { claim: Text(400), path: Type.Optional(Text(400)), line: Type.Optional(Count(1)) }),
	/** Cites the entry it reviews in `refs`. */
	review: Body("review", { passed: Type.Boolean(), evidence: Text(400) }),
	/** Inert until main or the operator submits it as a graph edit. `dependsOn` names keys in the proposal or task ids. */
	"graph.propose": Body("graph.propose", {
		tasks: Type.Array(
			Type.Object(
				{ key: Text(32), title: Text(200), dependsOn: Type.Array(Text(32), { maxItems: 8 }), writes: Paths },
				Strict,
			),
			{ minItems: 1, maxItems: 8 },
		),
	}),
	/** Request a host-stamped mid-run submission from this member's worktree; optionally cites earlier submissions. */
	submit: Body("submit", {
		builtOn: Type.Optional(Type.Array(EntryId, { minItems: 1, maxItems: 8 })),
	}),
};

const TaskDef = Type.Object(
	{ title: Text(200), dependsOn: Type.Array(TaskId, { maxItems: 32 }), writes: Paths, brief: Digest },
	Strict,
);
const Settle = Type.Union([
	Type.Object({ kind: Type.Literal("all") }, Strict),
	Type.Object({ kind: Type.Literal("gate"), cycles: Count(1) }, Strict),
	Type.Object(
		{
			kind: Type.Literal("winner"),
			confirm: Type.Union([Type.Literal("operator"), Type.Literal("policy")]),
			/** Absent means the judge selects, which is today's default contest policy. */
			select: Type.Optional(Type.Literal("score")),
		},
		Strict,
	),
	Type.Object(
		{
			kind: Type.Literal("synthesis"),
			synthesis: Type.Union([Type.Literal("none"), Type.Literal("vote"), Type.Literal("judge")]),
		},
		Strict,
	),
]);

const COLLECTIVE_FORMS = ["peers", "competitors", "serialized"] as const;
const AUDIENCE_POLICIES = ["all", "slot", "round"] as const;
export type AudiencePolicy = (typeof AUDIENCE_POLICIES)[number];
const ATTEMPT_OUTCOMES = [...RUN_OUTCOMES, "abandoned"] as const;
const GRANT_STATES = ["pending", "authorized", "denied", "expired", "revoked", "completed", "failed"] as const;
const VERDICT_OUTCOMES = ["passed", "failed", "exhausted", "winner", "no-winner"] as const;

/** Characters of task text a contest's settings entry holds; the host refuses a longer task by its encoded bytes. */
export const CONTEST_TASK_MAX_BYTES = 6000;
/** Characters of the operator's hint a resume of a climb may carry. */
export const CONTEST_HINT_MAX_CHARS = 1000;
const CONTEST_STOPS = ["finished", "canceled", "deadline", "cost-cap", "noisy-measure", "failed"] as const;

/** The process that runs a contest; `birthToken` tells it from a later process with the same pid. */
const ContestOwner = Type.Object(
	{ host: Text(256), pid: Count(1), birthToken: Type.Union([Text(200), Type.Null()]) },
	Strict,
);
const ContestLimits = {
	deadlineAt: Type.Optional(Count(1)),
	costCapUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
};
/** A measured improvement as a fraction of the base, positive is better, with its 95% bootstrap interval. */
const Gain = Type.Object({ median: Type.Number(), low: Type.Number(), high: Type.Number() }, Strict);
const contestBody = <A extends string, P extends Record<string, TSchema>>(act: A, properties: P) =>
	Body("contest", { act: Type.Literal(act), ...properties });

/**
 * One contest's own facts, beside the collectives its rounds open: its settings, who runs it, what each round kept, the
 * operator's vote and why it stopped. Coordinator-only, because the settings name every coder's route.
 */
const ContestBody = Type.Union([
	contestBody("open", {
		form: Type.Enum(["arena", "climb"] as const),
		task: Text(CONTEST_TASK_MAX_BYTES),
		agent: Text(200),
		root: Text(1000),
		routes: Type.Array(Text(400), { minItems: 1, maxItems: 4 }),
		/** `none` picks no winner: the rounds are there to compare how the coders did. */
		pick: Type.Enum(["judge", "score", "vote", "none"] as const),
		judge: Type.Optional(Text(400)),
		gates: Type.Array(Text(256), { maxItems: 8 }),
		score: Type.Optional(
			Type.Object({ check: Text(256), metric: Text(200), direction: Type.Enum(["min", "max"] as const) }, Strict),
		),
		/** A second check that prints the score's metric, measured only when a climb stops. No coder is told of it. */
		holdout: Type.Optional(Text(256)),
		/** Measured pairs per comparison of a climb, and the smallest median gain it keeps, as a fraction. */
		trials: Type.Optional(Count(1)),
		minGain: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
		/**
		 * What one of a round's two coders does without, and when the other one has it: `always` in its prompt, once it
		 * reads a file under `paths` (absent when they do not fit), or as a skill it may load.
		 */
		without: Type.Optional(
			Type.Object(
				{
					unit: Text(400),
					given: Type.Enum(["always", "on-read", "offered"] as const),
					paths: Type.Optional(Type.Array(Text(256), { maxItems: 64 })),
				},
				Strict,
			),
		),
		/** Digest of the gates, the score and the held-out check as the catalog declared them, so a resume runs no others. */
		checks: Digest,
		writes: Paths,
		rounds: Count(1),
		start: GitHash,
		owner: ContestOwner,
		...ContestLimits,
	}),
	contestBody("resume", {
		owner: ContestOwner,
		...ContestLimits,
		/** What the operator tells the coders of a climb's later rounds. It stands until another resume names a new one. */
		hint: Type.Optional(Text(CONTEST_HINT_MAX_CHARS)),
	}),
	/** A finished round. `kept` is the commit it added to the results; absent when it kept none or awaits a vote. */
	contestBody("round", {
		round: Count(1),
		kept: Type.Optional(Type.Object({ member: SeatId, commit: GitHash, gain: Type.Optional(Gain) }, Strict)),
		detail: Text(400),
		spentUsd: Type.Number({ minimum: 0 }),
	}),
	/** The operator's blind vote on a round; no `member` means a tie when `tie` says so, and none of them otherwise. */
	contestBody("vote", {
		round: Count(1),
		member: Type.Optional(SeatId),
		commit: Type.Optional(GitHash),
		tie: Type.Optional(Type.Literal(true)),
	}),
	contestBody("stop", {
		reason: Type.Enum(CONTEST_STOPS),
		detail: Type.Optional(Text(400)),
		spentUsd: Type.Number({ minimum: 0 }),
		/** A climb's result measured against its first commit. */
		gain: Type.Optional(Gain),
		/** The same by the held-out check, or why it was not measured. */
		holdout: Type.Optional(Type.Union([Gain, Text(400)])),
	}),
]);

/** Appended by the host only; each records what its named authority decided (spec 2.3). */
const HOST_BODIES = {
	"collective.open": Body("collective.open", {
		form: Type.Enum(COLLECTIVE_FORMS),
		audience: Type.Enum(AUDIENCE_POLICIES),
		carry: Type.Enum(["none", "output"] as const),
		failure: Type.Enum(["continue", "stop", "halt-on-quality"] as const),
		settle: Settle,
		limits: Type.Object(
			{
				workers: Count(1),
				writers: Count(0),
				deadlineAt: Type.Optional(Count(1)),
				tokens: Type.Optional(Count(1)),
				runs: Type.Optional(Count(1)),
			},
			Strict,
		),
		origin: Text(200),
		plan: Type.Optional(Digest),
		isolation: Type.Enum(["enforced", "unenforced"] as const),
		/** The fleet root the collective runs, so a root id resolves to it in any ledger. */
		root: Type.Optional(Text(128)),
		/** The root a resumed run continues, and each step it replayed with that step's terminal run. */
		resumes: Type.Optional(
			Type.Object(
				{
					root: Text(128),
					replayed: Type.Array(Type.Object({ step: Text(128), run: Text(128) }, Strict), { maxItems: 256 }),
				},
				Strict,
			),
		),
	}),
	"graph.revise": Body("graph.revise", {
		add: Type.Array(Type.Object({ task: TaskId, def: TaskDef }, Strict), { maxItems: 64 }),
		revise: Type.Array(
			Type.Object(
				{ task: TaskId, base: Count(1), def: TaskDef, onRunning: Type.Enum(["refuse", "restart"] as const) },
				Strict,
			),
			{ maxItems: 64 },
		),
		cancel: Type.Array(TaskId, { maxItems: 64 }),
		rewire: Type.Array(
			Type.Object({ task: TaskId, base: Count(1), dependsOn: Type.Array(TaskId, { maxItems: 32 }) }, Strict),
			{ maxItems: 64 },
		),
		approval: Type.Optional(Text(200)),
		plan: Type.Optional(Digest),
	}),
	"task.assign": Body("task.assign", { member: SeatId, attempt: Text(128), slot: Type.Optional(Count(1)) }),
	"task.skip": Body("task.skip", { reason: Type.Enum(["unneeded", "upstream-failed", "upstream-cancelled"] as const) }),
	"member.join": Body("member.join", {
		member: SeatId,
		attempt: Text(128),
		/** The id the attempt was queued under before its run existed. */
		alias: Type.Optional(Text(128)),
		agent: Text(200),
		role: Text(64),
		run: Text(128),
		host: Text(128),
		route: Type.Object({ connection: Text(200), model: Text(200) }, Strict),
		capabilities: Type.Object(
			{
				hostFacts: Type.Boolean(),
				readBoard: Type.Boolean(),
				propose: Type.Boolean(),
				peerData: Type.Boolean(),
				directive: Type.Boolean(),
				abort: Type.Boolean(),
			},
			Strict,
		),
		/** True when this member runs in its own isolated task or compete worktree. */
		worktree: Type.Optional(Type.Boolean()),
	}),
	"attempt.end": Body("attempt.end", {
		member: SeatId,
		attempt: Text(128),
		run: Type.Optional(Text(128)),
		noRun: Type.Optional(Type.Enum(["cancelled-before-spawn", "queue-timeout", "retry-suppressed"] as const)),
		outcome: Type.Enum(ATTEMPT_OUTCOMES),
		settlement: Type.Optional(Digest),
		/** A code step's command record in place of a settlement: the `code_step.settled` for `run` in run journal `journal`, whose report digest is `digest`. */
		command: Type.Optional(Type.Object({ journal: Text(128), digest: Digest }, Strict)),
		evidence: Type.Optional(Text(400)),
		preview: Type.Optional(Text(1000)),
		/** Last ledger cursor this member acknowledged via `ledger_cursor` before settling; absent without a paged link. */
		seen: Type.Optional(Count(0)),
	}),
	"round.barrier": Body("round.barrier", {
		round: Count(1),
		present: Type.Array(SeatId, { maxItems: 64 }),
		missing: Type.Array(Type.Object({ member: SeatId, reason: Text(200) }, Strict), { maxItems: 64 }),
	}),
	verdict: Body("verdict", {
		outcome: Type.Enum(VERDICT_OUTCOMES),
		winner: Type.Optional(SeatId),
		/** 1-based member ordinal within the winning team slot when a compete candidate is a team of k > 1. */
		winnerMember: Type.Optional(Count(1)),
		cycle: Count(1),
		decision: Text(200),
		packet: Digest,
		scores: Type.Optional(
			Type.Array(
				Type.Object(
					{
						member: SeatId,
						/** 1-based member ordinal within the team slot when a compete candidate is a team of k > 1. */
						teamMember: Type.Optional(Count(1)),
						check: Text(256),
						metric: Text(200),
						value: Type.Number(),
						receipt: Digest,
					},
					Strict,
				),
				{ maxItems: LEDGER_VERDICT_MAX_SCORES },
			),
		),
	}),
	/** Cites its verdict in `refs`. */
	decision: Body("decision", { act: Type.Enum(["confirm", "apply"] as const) }),
	directive: Body("directive", { target: SeatId, sequence: Count(1), bytes: Count(0), hash: Digest }),
	/** Cites its directive in `refs`. */
	"directive.ack": Body("directive.ack", {
		target: SeatId,
		status: Type.Enum(["applied", "rejected"] as const),
		reason: Type.Optional(Text(400)),
	}),
	grant: Body("grant", {
		member: SeatId,
		request: Text(128),
		tool: Text(128),
		actionClass: Text(64),
		state: Type.Enum(GRANT_STATES),
	}),
	/** A request: only `attempt.end` proves a process ended. The target is one seat or the whole collective. */
	stop: Body("stop", {
		target: Type.Union([SeatId, CollectiveId]),
		reason: Text(400),
		limit: Type.Optional(Type.Enum(["deadline", "tokens", "runs"] as const)),
	}),
	"collective.close": Body("collective.close", {
		outcome: Type.Enum(["succeeded", "failed", "canceled", "partial"] as const),
		manifest: Digest,
		/** Why the outcome is not the one the attempts imply, such as an owner that died before its verdict. */
		reason: Type.Optional(Text(400)),
		/** Spend recorded against the collective's envelope limits, and which limit ended it if any. */
		envelope: Type.Optional(
			Type.Object(
				{
					spend: Type.Object(
						{
							elapsedMs: Type.Optional(Count(0)),
							tokens: Type.Optional(Count(0)),
							runs: Type.Optional(Count(0)),
							seatCreditsNanoAiu: Type.Optional(Count(0)),
						},
						Strict,
					),
					endedBy: Type.Optional(Type.Enum(["deadline", "tokens", "runs"] as const)),
				},
				Strict,
			),
		),
	}),
	"collective.detach": Body("collective.detach", {
		batchId: Type.Optional(Text(128)),
		session: Type.Optional(Text(128)),
		cwd: Type.Optional(Text(400)),
		runs: Type.Optional(
			Type.Array(Type.Object({ runId: Text(128), assignmentId: Text(128), agentId: Text(200) }, Strict), { maxItems: 64 }),
		),
	}),
	"collective.collect": Body("collective.collect", { session: Text(128), pending: Type.Optional(Type.Literal(true)) }),
	"collective.told": Body("collective.told", {}),
	/** Host-stamped worktree artifact submitted for a member, with git digests for pure replay classification. */
	submission: Body("submission", {
		member: SeatId,
		commit: GitHash,
		tree: GitHash,
		base: GitHash,
		run: Text(128),
		/** Exposure entry id: `attempt.end` for settlement submissions, or the member's `submit` entry for mid-run ones. */
		end: EntryId,
		/** Present and true when emitted mid-run in answer to a member's `submit` proposal. */
		midRun: Type.Optional(Type.Boolean()),
		/** How `commit` is retained: pinned by its preserved task branch (settlement) or unreferenced for git's prune window (mid-run). */
		retention: Type.Optional(Type.Enum(["branch", "unreferenced"] as const)),
		seen: Type.Optional(Count(0)),
		patch: PatchId,
		hunks: Type.Array(HunkDigest, { maxItems: SUBMISSION_MAX_HUNKS }),
		check: Type.Optional(
			Type.Object(
				{
					id: Text(128),
					status: Type.Enum(["passed", "failed", "skipped"] as const),
					metric: Type.Optional(Text(200)),
					direction: Type.Optional(Type.Enum(["min", "max"] as const)),
					value: Type.Optional(Type.Number()),
					receipt: Type.Optional(Digest),
				},
				Strict,
			),
		),
		builtOn: Type.Optional(Type.Array(EntryId, { minItems: 1, maxItems: 8 })),
	}),
	contest: ContestBody,
};

type BodiesOf<M extends Record<string, TSchema>> = { [K in keyof M]: Static<M[K]> }[keyof M];
export type ProposedBody = BodiesOf<typeof PROPOSED_BODIES>;
export type HostBody = BodiesOf<typeof HOST_BODIES>;
export type LedgerBody = ProposedBody | HostBody;
export type LedgerKind = LedgerBody["kind"];
type ProposedKind = ProposedBody["kind"];
export type BodyOf<K extends LedgerKind> = Extract<LedgerBody, { kind: K }>;
export type CollectiveOpenBody = BodyOf<"collective.open">;
export type LedgerTaskDef = Static<typeof TaskDef>;

const BODY_SCHEMAS: Readonly<Record<string, TSchema>> = { ...PROPOSED_BODIES, ...HOST_BODIES };

export function isProposedKind(kind: string): kind is ProposedKind {
	return Object.hasOwn(PROPOSED_BODIES, kind);
}

/** The fields a proposer supplies (spec 2.1). */
const Proposal = Type.Object(
	{
		collective: CollectiveId,
		task: Type.Optional(TaskId),
		to: Type.Optional(Type.Array(Type.Union([Type.Literal("main"), SeatId]), { minItems: 1, maxItems: 8 })),
		refs: Type.Optional(Type.Array(EntryId, { minItems: 1, maxItems: 8 })),
		body: Type.Object({ kind: Type.String() }),
	},
	Strict,
);
export type LedgerProposal = Omit<Static<typeof Proposal>, "body"> & { body: ProposedBody };

type LedgerParse<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * The first schema error as one line a weak model can act on: where, what it accepts, and what was sent (a string's
 * length when the refusal is its length).
 */
function firstError(schema: TSchema, value: unknown, label: string): string {
	const errors = [...Value.Errors(schema, value)];
	const [error] = errors;
	if (error === undefined) return `${label} is invalid`;
	const at = error.instancePath === "" ? label : `${label} ${error.instancePath.slice(1).replaceAll("/", ".")}`;
	// A union refuses once per branch and then as a whole, so name what every branch accepts.
	const union = errors.find((each) => each.keyword === "anyOf" && each.instancePath === error.instancePath);
	const branches =
		union === undefined ? [error] : errors.filter((each) => each.schemaPath.startsWith(`${union.schemaPath}/anyOf/`));
	const accepts = branches
		.map((each) => (each.keyword === "const" ? `must be '${String(each.params.allowedValue)}'` : each.message))
		.join(" or ");
	const sent = instanceAt(value, error.instancePath);
	if (typeof sent !== "string") return `${at} ${accepts}`;
	const length = error.keyword === "minLength" || error.keyword === "maxLength";
	return `${at} ${accepts}; got ${length ? sent.length : `'${sent.slice(0, 80)}'`}`;
}

function instanceAt(value: unknown, pointer: string): unknown {
	let current = value;
	for (const part of pointer.split("/").slice(1)) {
		if (current === null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

/** The one proposal validator: the worker tool refuses with it synchronously, the host again at admission. */
export function parseLedgerProposal(value: unknown): LedgerParse<LedgerProposal> {
	if (!Value.Check(Proposal, value)) return { ok: false, reason: firstError(Proposal, value, "proposal") };
	const kind = value.body.kind;
	if (!isProposedKind(kind)) return { ok: false, reason: `unknown proposal kind ${kind}` };
	const schema = PROPOSED_BODIES[kind];
	if (!Value.Check(schema, value.body)) return { ok: false, reason: firstError(schema, value.body, kind) };
	return { ok: true, value: value as LedgerProposal };
}

/** One entry as stored and sent (spec 2.1). Every field but `collective`, `refs`, `task`, `to` and `body` is host-stamped. */
const Envelope = Type.Object(
	{
		v: Type.Literal(1),
		seq: Count(1),
		id: EntryId,
		at: Text(40),
		epoch: Count(1),
		collective: CollectiveId,
		author: Author,
		aud: Audience,
		refs: Type.Optional(Type.Array(EntryId, { minItems: 1, maxItems: 8 })),
		task: Type.Optional(TaskId),
		rev: Type.Optional(Count(1)),
		to: Type.Optional(Type.Array(Type.Union([Type.Literal("main"), SeatId]), { minItems: 1, maxItems: 8 })),
		body: Type.Object({ kind: Type.String() }),
		flow: Type.Optional(Digest),
		prev: Digest,
	},
	Strict,
);
export type LedgerEntry = Omit<Static<typeof Envelope>, "body" | "aud"> & { aud: LedgerAudience; body: LedgerBody };

/** Null for anything that is not a well-formed entry, so a mirror never renders a malformed one as admitted. */
export function parseLedgerEntry(value: unknown): LedgerEntry | null {
	return wellFormed(Envelope, value) ? (value as LedgerEntry) : null;
}

/** One entry as a worker receives it: the chain link stays on the host, the flow set it cites rides once per page. */
export type LedgerWireEntry = Omit<LedgerEntry, "prev">;

const WireEnvelope = Type.Omit(Envelope, ["prev"]);

/** Null for anything that is not a well-formed wire entry, so a mirror never renders a malformed one as admitted. */
export function parseLedgerWireEntry(value: unknown): LedgerWireEntry | null {
	return wellFormed(WireEnvelope, value) ? (value as LedgerWireEntry) : null;
}

/** The envelope holds, its id names its sequence, and its body is a known kind in that kind's shape. */
function wellFormed(envelope: typeof Envelope | typeof WireEnvelope, value: unknown): boolean {
	if (!checkRecordSchema(envelope, value) || value.id !== `e${value.seq}`) return false;
	const schema = BODY_SCHEMAS[value.body.kind];
	return schema !== undefined && checkRecordSchema(schema, value.body);
}

/**
 * Why a proposal was refused, as a class the proposer can act on: fix the proposal (`invalid`), stop posting
 * (`budget`, `closed`), wait for room (`full`), or nothing to do (`unavailable`: the store cannot take writes).
 */
export const LEDGER_REFUSAL_CODES = ["invalid", "budget", "closed", "full", "unavailable"] as const;
export type LedgerRefusalCode = (typeof LEDGER_REFUSAL_CODES)[number];
