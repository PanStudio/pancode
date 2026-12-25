// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { countNoun } from "../../../../src/core/views/count-words.js";
import type {
	Contest,
	ContestCoder,
	ContestForm,
	ContestGain,
	ContestLimits,
	ContestRound,
	ContestStart,
	ContestSummary,
} from "../../contracts/contests.js";
import { formatDuration } from "../api/clock.js";
import { type DiffPanel, parseDiff } from "../chat/diff-model.js";
import type { StatusTone } from "../design/status-model.js";

export type Words = { tone: StatusTone; label: string; live?: boolean };

export const PURPOSE: Record<ContestForm, string> = {
	arena: "An arena gives 2 to 4 models the same task, and you vote for the best result before you see who built it.",
	climb: "A climb improves one number your check measures, round by round, and keeps only the changes that really help.",
};

const STATES: Record<Contest["state"], [StatusTone, string]> = {
	running: ["running", "Running"],
	interrupted: ["warn", "Interrupted"],
	finished: ["success", "Finished"],
	canceled: ["neutral", "Canceled"],
	deadline: ["warn", "Out of time"],
	"cost-cap": ["warn", "Cost limit reached"],
	"noisy-measure": ["fail", "Number too noisy"],
	failed: ["fail", "Failed"],
};
export function stateWords(state: Contest["state"], waiting: number): Words {
	if (state !== "running" && waiting > 0) return { tone: "warn", label: "Waits for your vote" };
	const [tone, label] = STATES[state];
	return { tone, label, live: state === "running" };
}
/** Why the contest is not going on, and what to do about it. */
export function stateNote({ form, state, detail, operationId, rounds }: Contest): string | null {
	const why = detail === undefined ? "" : ` ${detail}`;
	if (state === "running" && operationId === undefined) return "Another PanCode process runs this; stop it there.";
	if (state === "running" && rounds.length === 0)
		return form === "climb"
			? "Measuring the first commit against itself, to know how much the number moves on its own."
			: "Starting the coders.";
	if (state === "interrupted") return "Its process ended early. Resume repeats the round it was in.";
	if (state === "deadline") return "Give it more time to go on.";
	if (state === "cost-cap") return "Raise the cost limit to go on.";
	if (state === "noisy-measure")
		return `The number moves on its own, so no change can be judged by it:${why}. Make the check steadier.`;
	return state === "failed" ? `It stopped with an error.${why}` : null;
}
export const canResume = ({ state }: Contest): boolean =>
	state !== "running" && state !== "finished" && state !== "noisy-measure";

export function listLine(contest: ContestSummary): string {
	const { form, rounds, roundsPlanned, gain } = contest;
	const done = `${form === "arena" ? "Arena" : "Climb"} · ${rounds} of ${countNoun(roundsPlanned, "round")}`;
	return gain === undefined ? done : `${done} · ${percent(gain.median)}`;
}

const percent = (value: number): string => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
export const gainWords = ({ median, low, high }: ContestGain): string =>
	`${percent(median)} (95% ${percent(low)} to ${percent(high)})`;

export function roundWords(round: ContestRound, form: ContestForm): Words {
	switch (round.state) {
		case "running":
			return round.coders.every(({ state }) => state !== "waiting" && state !== "running")
				? { tone: "running", label: form === "climb" ? "Measuring the changes" : "Checking the changes", live: true }
				: { tone: "running", label: "Coders at work", live: true };
		case "vote":
			return { tone: "warn", label: "Waits for your vote" };
		case "kept":
			return { tone: "success", label: form === "climb" ? `Kept ${round.winner}` : `${round.winner} won` };
		case "tie":
			return { tone: "neutral", label: "Tie, nothing kept" };
		case "none":
			return { tone: "neutral", label: "Nothing kept" };
		case "compared": {
			const passed = round.coders.filter(canWin).map(({ name }) => name);
			return { tone: "neutral", label: passed.length > 0 ? `Passed: ${passed.join(", ")}` : "None passed" };
		}
	}
}

const CODER: Record<ContestCoder["state"], Words> = {
	waiting: { tone: "neutral", label: "Waiting" },
	running: { tone: "running", label: "Working", live: true },
	succeeded: { tone: "success", label: "Done" },
	failed: { tone: "fail", label: "Failed" },
	canceled: { tone: "neutral", label: "Canceled" },
};
export function coderWords(coder: ContestCoder, round: ContestRound): Words {
	if (round.state !== "compared")
		return coder.failed === undefined ? CODER[coder.state] : { tone: "fail", label: "Cannot win" };
	// One that never started has no route, and the round says why.
	if (coder.route === undefined) return { tone: "neutral", label: "Did not start" };
	return canWin(coder) ? { tone: "success", label: "Passed" } : { tone: "fail", label: "Did not pass" };
}

/** Facts as label and value; the page leaves out one that has no value yet. */
export type Facts = [string, string | false | undefined][];
export function coderFacts(coder: ContestCoder, round: ContestRound, { score: rule, gates }: Contest): Facts {
	const { startedAt, endedAt, changed, size, score, failed } = coder;
	const ended = round.state !== "running";
	const passed = ended && changed === true && gates.length > 0 && `passed ${gates.join(", ")}`;
	return [
		["Time", startedAt && formatDuration((endedAt ? Date.parse(endedAt) : Date.now()) - Date.parse(startedAt))],
		[
			"Diff",
			size !== undefined && size.files > 0
				? `+${size.added} −${size.removed} in ${countNoun(size.files, "file")}`
				: ended && (changed === false || size !== undefined) && "no change",
		],
		[rule?.metric ?? "Score", score !== undefined && number(score)],
		["Gain", round.winner === coder.name && round.gain !== undefined && gainWords(round.gain)],
		// The engine calls it "candidate" when it was the coder that failed and no gate.
		["Gates", failed === undefined ? passed : failed !== "candidate" && `failed ${failed}`],
	];
}
export const number = (value: number): string => String(Number(value.toPrecision(4)));
export const canWin = ({ changed, failed }: ContestCoder): boolean => changed === true && failed === undefined;

/** The files of a git patch, each as a panel the chat's diff view shows. */
export function patchPanels(patch: string): DiffPanel[] {
	return patch
		.split(/^(?=diff --git )/mu)
		.filter((part) => part.trim() !== "")
		.map((part): DiffPanel => {
			const path = /^\+\+\+ b\/(.+)$/mu.exec(part)?.[1] ?? /^--- a\/(.+)$/mu.exec(part)?.[1] ?? null;
			const hunks = part.indexOf("\n@@ ");
			return {
				provenance: "applied",
				label: "Changed",
				diff: hunks < 0 ? null : parseDiff(part.slice(hunks + 1)),
				note: hunks < 0 ? part.split("\n").slice(0, 4).join(" ") : null,
				firstChangedLine: null,
				path,
			};
		});
}

export interface Draft {
	form: ContestForm;
	task: string;
	/** One `connection/model` per place; an empty one is not taken. */
	coders: string[];
	rounds: string;
	minutes: string;
	dollars: string;
	pick: ContestStart["pick"];
	check: string;
	metric: string;
	direction: "min" | "max";
	gates: string[];
}
export const newDraft = (form: ContestForm): Draft => ({
	form,
	task: "",
	coders: form === "arena" ? ["", ""] : [""],
	rounds: form === "arena" ? "1" : "5",
	minutes: "",
	dollars: "",
	pick: form === "arena" ? "vote" : "check",
	check: "",
	metric: "",
	direction: "min",
	gates: [],
});

/** The request the form makes, or the first thing it still needs. */
export function startRequest(draft: Draft): { request: ContestStart } | { problem: string } {
	const { form, pick, direction, gates } = draft;
	const [task, check, metric] = [draft.task.trim(), draft.check, draft.metric.trim()];
	const coders = draft.coders.filter((each) => each !== "");
	if (task === "") return { problem: "Say what to build." };
	if (form === "arena" && coders.length < 2) return { problem: "Choose at least two coders." };
	if (form === "arena" && new Set(coders).size < coders.length) return { problem: "Choose each coder once." };
	if (pick === "check" && (check === "" || metric === ""))
		return { problem: "Choose the check to measure with and name its number." };
	const rounds = Number(draft.rounds);
	if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) return { problem: "Rounds go from 1 to 100." };
	const limits = limitsOf(draft);
	if ("problem" in limits) return limits;
	return {
		request: {
			form,
			task,
			coders,
			rounds,
			pick,
			gates,
			...(pick === "check" ? { score: { check, metric, direction } } : {}),
			...limits,
		},
	};
}
export function limitsOf(draft: { minutes: string; dollars: string }): ContestLimits | { problem: string } {
	const [maxMinutes, maxCostUsd] = [Number(draft.minutes), Number(draft.dollars)];
	if (draft.minutes !== "" && !(Number.isInteger(maxMinutes) && maxMinutes >= 1))
		return { problem: "The time limit is a whole number of minutes." };
	if (draft.dollars !== "" && !(maxCostUsd > 0)) return { problem: "The cost limit is an amount above zero." };
	return { ...(draft.minutes !== "" ? { maxMinutes } : {}), ...(draft.dollars !== "" ? { maxCostUsd } : {}) };
}
