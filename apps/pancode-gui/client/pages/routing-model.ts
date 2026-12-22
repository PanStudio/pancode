// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Pure decisions of the "Who does what" page. Names, groups and pin words arrive said, from `src/core/route-jobs.ts`. */

import { cannotDoJob, membersLeftOff } from "../../../../src/core/route-jobs.js";
import type { PickerRow } from "../../../../src/core/views/model-picker.js";
import type { Routing } from "../../contracts/connections-cli.js";
import type { AcpRouteRow } from "../../contracts/wire.js";
import type { ModelListPick, ModelListState } from "../chat/model-list-model.js";

type Job = Routing["sections"][number]["jobs"][number];
export type AnyJob = Job | Job["members"][number];
/** The page belongs to no session, so it offers the two levels a file keeps. */
export type PageLevel = "project.local" | "user";
export type Level = Routing["levels"][number] & { scope: PageLevel };

export const pageLevels = (routing: Routing): Level[] =>
	routing.levels.filter((level): level is Level => level.scope !== "session");

export const jobRow = (routing: Routing, job: AnyJob): AcpRouteRow | undefined =>
	job.row ?? routing.rows.find((row) => row.role === job.role);

/** The jobs a pick can be for: the opened member first, then every job and group. */
export function jobChoices(routing: Routing, opened: string): AnyJob[] {
	const jobs = routing.sections.flatMap((section) => section.jobs);
	const member = jobs.flatMap((job): AnyJob[] => job.members).find((job) => job.id === opened);
	return member === undefined ? jobs : [member, ...jobs];
}

function jobFit(routing: Routing, job: string, index: number) {
	const picker = routing.picker;
	return picker?.fits?.[picker.jobFits?.[job]?.[index] ?? -1] ?? { ...cannotDoJob(), rank: null };
}

/** Every model for one job, the ones that suit it first, with why; those that cannot do it come last and refuse. */
export function modelsForJob(routing: Routing, job: AnyJob): { rows: PickerRow[]; reasons: Map<string, string> } {
	const target = jobRow(routing, job)?.target;
	const current = target ? `${target.connection}/${target.model}` : null;
	const rated = (routing.picker?.rows ?? []).map((row, index) => {
		const { rank, reason } = jobFit(routing, job.id, index);
		const { refusal: _refusal, ...rest } = row;
		return {
			rank,
			reason,
			// One list, already in the order that matters, so there is no short view to open.
			row: {
				...rest,
				short: true,
				mark: row.value === current ? ("active" as const) : row.mark,
				selectable: rank !== null,
				...(rank === null ? { refusal: reason } : {}),
			} satisfies PickerRow,
		};
	});
	rated.sort((a, b) => (a.rank ?? Number.MAX_VALUE) - (b.rank ?? Number.MAX_VALUE));
	return { rows: rated.map(({ row }) => row), reasons: new Map(rated.map(({ row, reason }) => [row.value, reason])) };
}

/** Why a model cannot do a job, or null when it can. */
export function jobRefusal(routing: Routing, job: string, pick: ModelListPick): string | null {
	const index = routing.picker?.rows.findIndex((row) => row.value === `${pick.connection}/${pick.model}`) ?? -1;
	const { rank, reason } = jobFit(routing, job, index);
	return rank === null ? reason : null;
}

/** The pick with a thinking level only when the operator chose one; the list shows a default the save must not pin. */
export function namedPick(pick: ModelListPick, state: ModelListState): ModelListPick {
	const thinkingLevel = state.thinkingByValue[`${pick.connection}/${pick.model}`];
	const { connection, model } = pick;
	return { connection, model, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
}

export const pickTarget = (pick: ModelListPick): string =>
	`${pick.connection}/${pick.model}${pick.thinkingLevel ? `:${pick.thinkingLevel}` : ""}`;

/** Route keys pinned at the level by the jobs or their members; clearing the jobs drops every one. */
export const pinnedKeys = (jobs: ReadonlyArray<AnyJob>, scope: PageLevel): string[] => [
	...new Set(jobs.flatMap((job) => job.pinned[scope] ?? [])),
];

/** The pins a save for the jobs replaces: all of them but those of members it leaves off. */
export function replacedKeys(routing: Routing, jobs: ReadonlyArray<AnyJob>, scope: PageLevel): string[] {
	const leftOff = membersLeftOff<AnyJob>(jobs, (job) => jobRow(routing, job)).map(({ id }) => id);
	return pinnedKeys(jobs, scope).filter((key) => !leftOff.includes(key));
}

/** The chosen jobs that resolve or are pinned otherwise than when the picker opened, by name. */
export function changedJobs(opening: Routing, current: Routing, ids: ReadonlySet<string>): string[] {
	const face = (routing: Routing, id: string): string => {
		const job = jobChoices(routing, id).find((item) => item.id === id);
		if (job === undefined) return "";
		const members = job.members.map((member) => jobRow(routing, member)?.targetText);
		const row = jobRow(routing, job);
		return JSON.stringify([row?.targetText, row?.fallbacks, job.pinned, members]);
	};
	return [...ids].flatMap((id) => {
		if (face(opening, id) === face(current, id)) return [];
		return [jobChoices(opening, id).find((item) => item.id === id)?.label ?? id];
	});
}
