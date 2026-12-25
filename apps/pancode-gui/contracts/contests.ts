// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";
import { Id } from "./common.js";

const closed = { additionalProperties: false };
const text = Type.String();
/** A letter, or whether the coder has the unit an arena tests. */
const Name = Type.Enum(["A", "B", "C", "D", "with", "without"] as const);
const Round = Type.Integer({ minimum: 1, maximum: 100 });
const Commit = Type.String({ pattern: "^[0-9a-f]{40,64}$" });
const Route = Type.String({ minLength: 3, maxLength: 400, pattern: "^[^\\s/-][^\\s/]*/\\S+$" });
const Word = Type.String({ minLength: 1, maxLength: 200, pattern: "^[^\\s-]\\S*$" });
export const ContestForm = Type.Enum(["arena", "climb"] as const);
export type ContestForm = Static<typeof ContestForm>;
export const ContestId = Type.String({ pattern: "^(arena|climb)-[a-z0-9]{1,24}-[0-9a-f]{1,24}$" });
/** A measured improvement as a fraction, positive is better, with its 95% interval. */
export const ContestGain = Type.Object({ median: Type.Number(), low: Type.Number(), high: Type.Number() }, closed);
export type ContestGain = Static<typeof ContestGain>;

const head = {
	id: ContestId,
	form: ContestForm,
	state: Type.Enum([
		"running",
		"interrupted",
		"finished",
		"canceled",
		"deadline",
		"cost-cap",
		"noisy-measure",
		"failed",
	] as const),
	detail: Type.Optional(text),
	task: text,
	pick: Type.Enum(["vote", "judge", "score", "none"] as const),
	/** The rule, section or skill one coder of each round works without. */
	without: Type.Optional(text),
	/** What a stopped contest without a winner found, worded as `show` prints it. */
	answer: Type.Optional(Type.Object({ verdict: Type.Optional(text), table: Type.Array(Type.Array(text)) }, closed)),
	score: Type.Optional(
		Type.Object({ check: text, metric: text, direction: Type.Enum(["min", "max"] as const) }, closed),
	),
	gates: Type.Array(text),
	roundsPlanned: Type.Integer({ minimum: 1 }),
	branch: Type.Optional(text),
	gain: Type.Optional(ContestGain),
};
/** `route` is absent until the operator has voted on the round. */
const coder = {
	name: Name,
	route: Type.Optional(text),
	failed: Type.Optional(text),
	score: Type.Optional(Type.Number()),
};
const outcome = {
	winner: Type.Optional(Name),
	branch: Type.Optional(text),
	gain: Type.Optional(ContestGain),
	why: Type.Optional(text),
};
const ENDED = ["vote", "kept", "tie", "none", "compared"] as const;

/** One contest as `pancode arena|climb show --json` prints it. */
export const ContestFacts = Type.Object(
	{
		...head,
		spentUsd: Type.Number({ minimum: 0 }),
		costCapUsd: Type.Optional(Type.Number()),
		deadlineAt: Type.Optional(Type.Number()),
		rounds: Type.Array(
			Type.Object(
				{
					round: Round,
					state: Type.Enum(ENDED),
					candidates: Type.Array(
						Type.Object({ ...coder, base: Type.Optional(Commit), commit: Type.Optional(Commit) }, closed),
					),
					...outcome,
				},
				closed,
			),
		),
	},
	closed,
);
export type ContestFacts = Static<typeof ContestFacts>;

export const ContestSummary = Type.Object(
	{ ...head, rounds: Type.Integer({ minimum: 0 }), waiting: Type.Integer({ minimum: 0 }) },
	closed,
);
export type ContestSummary = Static<typeof ContestSummary>;
export const ContestList = Type.Object({ contests: Type.Array(ContestSummary) }, closed);

export const ContestCoder = Type.Object(
	{
		...coder,
		state: Type.Enum(["waiting", "running", "succeeded", "failed", "canceled"] as const),
		/** Until the vote on its round a coder has a time only while it works, or its speed would tell who it is. */
		startedAt: Type.Optional(text),
		endedAt: Type.Optional(text),
		/** Whether it handed in a commit, which is what can win. */
		changed: Type.Optional(Type.Boolean()),
		/** Absent when git cannot count the change. */
		size: Type.Optional(Type.Object({ files: Type.Integer(), added: Type.Integer(), removed: Type.Integer() }, closed)),
	},
	closed,
);
export type ContestCoder = Static<typeof ContestCoder>;
export const ContestRound = Type.Object(
	{
		round: Round,
		state: Type.Enum([...ENDED, "running"] as const),
		coders: Type.Array(ContestCoder, { maxItems: 4 }),
		...outcome,
	},
	closed,
);
export type ContestRound = Static<typeof ContestRound>;
export const Contest = Type.Object(
	{
		...head,
		rounds: Type.Array(ContestRound),
		/** What this server is running for the contest; canceling it stops the contest. */
		operationId: Type.Optional(Id),
		/** When a running contest must stop, in epoch milliseconds. */
		deadlineAt: Type.Optional(Type.Number()),
		/** Money comes as it is shown. */
		costLimit: Type.Optional(text),
		/** Absent while nothing with a price has run. */
		spent: Type.Optional(text),
	},
	closed,
);
export type Contest = Static<typeof Contest>;

export const ContestWork = Type.Object(
	{ answer: Type.Union([text, Type.Null()]), diff: Type.Union([text, Type.Null()]), truncated: Type.Boolean() },
	closed,
);
export type ContestWork = Static<typeof ContestWork>;

export const ContestStandings = Type.Object(
	{
		coders: Type.Array(
			Type.Object({ coder: text, won: Type.Integer(), tied: Type.Integer(), rounds: Type.Integer() }, closed),
		),
		waiting: Type.Integer({ minimum: 0 }),
	},
	closed,
);
export type ContestStandings = Static<typeof ContestStandings>;

export const ContestLimits = Type.Object(
	{
		maxMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_080 })),
		maxCostUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 100_000 })),
	},
	closed,
);
export type ContestLimits = Static<typeof ContestLimits>;
export const ContestStart = Type.Object(
	{
		...ContestLimits.properties,
		form: ContestForm,
		task: Type.String({ minLength: 1, maxLength: 6000, pattern: "\\S" }),
		coders: Type.Array(Route, { maxItems: 4 }),
		rounds: Round,
		pick: Type.Enum(["vote", "judge", "check"] as const),
		score: Type.Optional(
			Type.Object({ check: Word, metric: Word, direction: Type.Enum(["min", "max"] as const) }, closed),
		),
		gates: Type.Array(Word, { maxItems: 8 }),
	},
	closed,
);
export type ContestStart = Static<typeof ContestStart>;
export const ContestVote = Type.Object(
	{ round: Round, choice: Type.Enum(["A", "B", "C", "D", "tie", "none"] as const) },
	closed,
);
export type ContestVote = Static<typeof ContestVote>;

export const contestParams = Type.Object({ id: Id, contest: ContestId }, closed);
export const contestWorkParams = Type.Object(
	{ id: Id, contest: ContestId, round: Type.String({ pattern: "^[1-9][0-9]{0,2}$" }), coder: Name },
	closed,
);

/** What the contest commands leave out of their JSON, read by the reads worker. */
export type ContestRequest =
	| { kind: "rounds"; id: string }
	| { kind: "answer"; id: string; round: number; coder: string };
/** The coders of each round that opened, in order, without the interrupted ones a resume repeats. */
export type ContestLive = { version: string; rounds: ContestCoder[][] };
/** `names` are the models as text may spell them, for the server to take out; there are none once the vote is in. */
export type ContestAnswer = { answer: string | null; names: string[] };
