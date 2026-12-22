// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Pure decisions of the "Who does what" page. Names, groups and pin words arrive said, from `src/core/route-jobs.ts`. */

import type { PickerRow } from "../../../../src/core/views/model-picker.js";
import type { Routing } from "../../contracts/connections-cli.js";
import type { AcpRouteRow, AcpRoutesSetParams } from "../../contracts/wire.js";
import type { ModelListPick, ModelListState } from "../chat/model-list-model.js";

export type Job = Routing["sections"][number]["jobs"][number];
export type JobMember = Job["members"][number];
type AnyJob = Job | JobMember;
/** The page belongs to no session, so it offers the two levels a file keeps. */
export type PageLevel = "project.local" | "user";
export type Level = Routing["levels"][number] & { scope: PageLevel };

export const pageLevels = (routing: Routing): Level[] =>
	routing.levels.filter((level): level is Level => level.scope !== "session");

const allJobs = (routing: Routing): Job[] => routing.sections.flatMap((section) => section.jobs);

export const jobRow = (routing: Routing, job: AnyJob): AcpRouteRow | undefined =>
	job.row ?? routing.rows.find((row) => row.role === job.role);

/** The jobs a pick can be for: the opened member first, then every job and group. */
export function jobChoices(routing: Routing, opened: string): AnyJob[] {
	const jobs = allJobs(routing);
	const member = jobs.flatMap((job): AnyJob[] => job.members).find((job) => job.id === opened);
	return member === undefined ? jobs : [member, ...jobs];
}

function jobFit(routing: Routing, job: string, index: number) {
	const picker = routing.picker;
	return picker?.fits?.[picker.jobFits?.[job]?.[index] ?? -1];
}

/** Every model for one job, the ones that suit it first, with why; those that cannot do it come last and refuse. */
export function modelsForJob(routing: Routing, job: AnyJob): { rows: PickerRow[]; reasons: Map<string, string> } {
	const target = jobRow(routing, job)?.target;
	const current = target ? `${target.connection}/${target.model}` : null;
	const rated = (routing.picker?.rows ?? []).map((row, index) => {
		const fit = jobFit(routing, job.id, index);
		const able = fit !== undefined && fit.rank !== null;
		const { refusal: _refusal, ...rest } = row;
		return {
			rank: able ? fit.rank : null,
			reason: fit?.reason ?? "",
			// One list, already in the order that matters, so there is no short view to open.
			row: {
				...rest,
				short: true,
				mark: row.value === current ? ("active" as const) : row.mark,
				selectable: able,
				...(able ? {} : { refusal: fit?.reason || "cannot do this job" }),
			} satisfies PickerRow,
		};
	});
	rated.sort((a, b) => (a.rank ?? Number.MAX_VALUE) - (b.rank ?? Number.MAX_VALUE));
	return { rows: rated.map(({ row }) => row), reasons: new Map(rated.map(({ row, reason }) => [row.value, reason])) };
}

/** Why a model cannot do a job, or null when it can. */
export function jobRefusal(routing: Routing, job: string, pick: ModelListPick): string | null {
	const index = routing.picker?.rows.findIndex((row) => row.value === `${pick.connection}/${pick.model}`) ?? -1;
	const fit = jobFit(routing, job, index);
	return fit === undefined || fit.rank === null ? fit?.reason || "cannot do this job" : null;
}

/** The pick with a thinking level only when the operator chose one; the list shows a default the save must not pin. */
export function namedPick(pick: ModelListPick, state: ModelListState): ModelListPick {
	const thinkingLevel = state.thinkingByValue[`${pick.connection}/${pick.model}`];
	const { connection, model } = pick;
	return { connection, model, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
}

export const pickTarget = (pick: ModelListPick): string =>
	`${pick.connection}/${pick.model}${pick.thinkingLevel ? `:${pick.thinkingLevel}` : ""}`;

/** Route keys pinned at the level by the jobs or their members; a save for these jobs replaces every one. */
export const pinnedKeys = (jobs: ReadonlyArray<AnyJob>, scope: PageLevel): string[] => [
	...new Set(jobs.flatMap((job) => job.pinned[scope] ?? [])),
];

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

export function setupPayload(name: string, scope: PageLevel): AcpRoutesSetParams {
	return { role: "use", entry: name === "" ? null : name, scope };
}
