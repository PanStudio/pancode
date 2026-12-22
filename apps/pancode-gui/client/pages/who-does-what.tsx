// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The jobs PanCode gives to a model, and the pick that gives one model to several of them in one save. */

import type { UseMutationResult } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { replacesWords } from "../../../../src/core/route-jobs.js";
import { countNoun } from "../../../../src/core/views/count-words.js";
import { dataClassWord } from "../../../../src/core/views/data-class-words.js";
import type { Routing } from "../../contracts/connections-cli.js";
import type { AcpRoutesGetResult, AcpRoutesSetParams } from "../../contracts/wire.js";
import { ModelList } from "../chat/ModelList.js";
import { initialModelListState, type ModelListPick, pickSelectedModel } from "../chat/model-list-model.js";
import { PanelEmpty } from "../design/panel.js";
import { emptyState } from "../design/panel-model.js";
import {
	changedJobs,
	type Job,
	type JobMember,
	jobChoices,
	jobRefusal,
	jobRow,
	type Level,
	modelsForJob,
	namedPick,
	type PageLevel,
	pageLevels,
	pickTarget,
	pinnedKeys,
	setupPayload,
} from "./routing-model.js";
import "./settings-controls.css";

type SaveRoute = UseMutationResult<AcpRoutesGetResult, Error, AcpRoutesSetParams>;

function AppliesTo({
	levels,
	level,
	hasWorkspace,
	onLevel,
}: {
	levels: ReadonlyArray<Level>;
	level: PageLevel;
	hasWorkspace: boolean;
	onLevel: (level: PageLevel) => void;
}) {
	return (
		<fieldset className="settings-tabs who-applies">
			<legend className="sr-only">Applies to</legend>
			<span aria-hidden="true">Applies to:</span>
			{levels.map(({ scope, label }) => (
				<button
					key={scope}
					type="button"
					aria-pressed={level === scope}
					disabled={scope === "project.local" && !hasWorkspace}
					onClick={() => onLevel(scope)}
				>
					{label}
				</button>
			))}
		</fieldset>
	);
}

/** Pick a model for a job, then tick every job it is for. Nothing is written before the last button. */
function JobPick({
	routing,
	job,
	level,
	save,
	appliesTo,
	onClose,
}: {
	routing: Routing;
	job: Job | JobMember;
	level: Level;
	save: SaveRoute;
	appliesTo: React.ReactNode;
	onClose: () => void;
}) {
	const [opening, setOpening] = useState(routing);
	const [conflict, setConflict] = useState<string | null>(null);
	const { rows, reasons } = modelsForJob(routing, job);
	const thinking = jobRow(routing, job)?.target?.thinkingLevel ?? undefined;
	const [list, setList] = useState(() => initialModelListState(rows, thinking));
	const [pick, setPick] = useState<ModelListPick | null>(null);
	const [ticks, setTicks] = useState<ReadonlySet<string>>(() => new Set([job.id]));
	const firstTick = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (pick !== null) firstTick.current?.focus();
	}, [pick]);
	const selected = pickSelectedModel(list, rows);
	const choose = (next: ModelListPick) => {
		setTicks(new Set([job.id]));
		setPick(namedPick(next, list));
	};
	const back = () => (pick === null ? onClose() : setPick(null));
	const jobs = jobChoices(routing, job.id);
	const chosen = jobs.filter((item) => ticks.has(item.id));
	const replaces = replacesWords(pinnedKeys(chosen, level.scope).length, level.scope);
	const changed = changedJobs(opening, routing, ticks).join(", ");
	const conflictActive = conflict !== null && changed !== "";
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: Escape steps back from whichever control inside holds focus.
		<div
			className="who-pick"
			onKeyDown={(event) => {
				if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
				event.stopPropagation();
				back();
			}}
		>
			{pick === null ? (
				rows.length === 0 ? (
					<PanelEmpty>{emptyState.emptyStore("model")}</PanelEmpty>
				) : (
					<ModelList
						rows={rows}
						truncated={routing.picker?.truncated === true}
						state={list}
						{...(thinking !== undefined ? { activeThinking: thinking } : {})}
						forJob={{ reasons }}
						disabled={save.isPending}
						onChange={setList}
						onApply={choose}
					/>
				)
			) : (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (chosen.length === 0) return;
						if (changed !== "" && conflict !== changed) {
							setConflict(changed);
							return;
						}
						save.mutate(
							{ jobs: chosen.map((item) => item.id), entry: pickTarget(pick), scope: level.scope },
							{ onSuccess: onClose },
						);
					}}
				>
					{conflictActive && (
						<div className="settings-refresh" role="alert">
							<span>
								{changed} changed while you were choosing. Reload the latest values, or save again to overwrite them.
							</span>
							<button
								type="button"
								onClick={() => {
									setOpening(routing);
									setConflict(null);
								}}
							>
								Reload latest
							</button>
						</div>
					)}
					<fieldset className="who-ticks">
						<legend>
							Use <code className="setting-key">{pickTarget(pick)}</code> for
						</legend>
						{jobs.map((item) => {
							const refusal = jobRefusal(routing, item.id, pick);
							return (
								<label key={item.id}>
									<input
										ref={item.id === job.id ? firstTick : undefined}
										type="checkbox"
										checked={ticks.has(item.id)}
										disabled={refusal !== null || save.isPending}
										onChange={(event) => {
											const next = new Set(ticks);
											if (event.target.checked) next.add(item.id);
											else next.delete(item.id);
											setTicks(next);
										}}
									/>
									<span>
										{item.label}
										<small>{refusal ?? `now ${jobRow(routing, item)?.targetText ?? "no model"}`}</small>
									</span>
								</label>
							);
						})}
					</fieldset>
					{appliesTo}
					{replaces !== null && <p className="panel-note">{replaces}</p>}
					{save.error && (
						<p className="settings-refresh" role="alert">
							Nothing was saved: {save.error.message}
						</p>
					)}
					<div className="action-row">
						<button type="submit" disabled={save.isPending || chosen.length === 0}>
							{save.isPending ? "Saving…" : conflictActive ? "Save anyway" : "Use for these"}
						</button>
						<button type="button" disabled={save.isPending} onClick={back}>
							Back to models
						</button>
						<button type="button" onClick={onClose}>
							Cancel
						</button>
					</div>
				</form>
			)}
			{pick === null && (
				<div className="action-row">
					<button type="button" disabled={selected === null} onClick={() => selected && choose(selected)}>
						Choose this model
					</button>
					<button type="button" onClick={onClose}>
						Cancel
					</button>
				</div>
			)}
		</div>
	);
}

export function WhoDoesWhat({
	routing,
	hasWorkspace,
	save,
}: {
	routing: Routing;
	hasWorkspace: boolean;
	save: SaveRoute;
}) {
	const levels = pageLevels(routing);
	const [scope, setScope] = useState<PageLevel>(hasWorkspace ? "project.local" : "user");
	const level = levels.find((item) => item.scope === scope);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const [picking, setPicking] = useState<string | null>(null);
	const [why, setWhy] = useState<string | null>(null);
	const returnTo = useRef<string | null>(null);
	useEffect(() => {
		if (picking !== null || returnTo.current === null) return;
		document.getElementById(`who-change-${returnTo.current}`)?.focus();
		returnTo.current = null;
	}, [picking]);
	if (level === undefined) return null;
	const close = () => {
		returnTo.current = picking;
		setPicking(null);
	};
	const appliesTo = <AppliesTo levels={levels} level={scope} hasWorkspace={hasWorkspace} onLevel={setScope} />;
	const saved = save.data?.saved;
	const line = (job: Job | JobMember, member: boolean) => {
		const row = jobRow(routing, job);
		const isOpen = open.has(job.id);
		const isPicking = picking === job.id;
		const backups = row?.fallbacks.length ?? 0;
		const pinned = pinnedKeys([job], scope);
		const names = job.members.slice(0, 3).map((item) => item.label);
		const facts = [
			job.pins,
			job.differ,
			row?.state,
			row?.dataClass ? dataClassWord(row.dataClass) : null,
			row !== undefined && row.hosts.length > 0 ? `on ${row.hosts.join(", ")}` : null,
		];
		return (
			<div key={job.id} className={member ? "who-member" : undefined}>
				<dt>
					{job.members.length > 0 ? (
						<button
							type="button"
							className="who-group"
							aria-expanded={isOpen}
							onClick={() => {
								const next = new Set(open);
								if (isOpen) next.delete(job.id);
								else next.add(job.id);
								setOpen(next);
							}}
						>
							{job.label} ({job.members.length})
						</button>
					) : (
						job.label
					)}
					{names.length > 0 && !isOpen && (
						<small>
							{names.join(", ")}
							{job.members.length > names.length ? "…" : ""}
						</small>
					)}
				</dt>
				<dd>
					<code className="setting-key">{row?.targetText}</code>
					{backups > 0 && ` · +${countNoun(backups, "backup")}`}
					<small>{facts.filter(Boolean).join(" · ")}</small>
					{why === job.id && (
						<pre className="routing-why">
							{[
								`route key: ${job.role}, ${job.origin}`,
								...(row?.explanation ?? []),
								...(row?.fallbacks ?? []).map((text) => `backup: ${text}`),
							].join("\n")}
						</pre>
					)}
				</dd>
				<dd>
					<div className="action-row">
						<button
							id={`who-change-${job.id}`}
							type="button"
							aria-label={`Change the model for ${job.label}`}
							aria-expanded={isPicking}
							disabled={save.isPending || routing.picker === null}
							onClick={() => {
								if (isPicking) return close();
								save.reset();
								setPicking(job.id);
							}}
						>
							{isPicking ? "Close" : "Change"}
						</button>
						{pinned.length > 0 && (
							<button
								type="button"
								aria-label={`Clear ${job.label} ${level.words}`}
								disabled={save.isPending}
								onClick={() => save.mutate({ jobs: [job.id], entry: null, scope })}
							>
								{pinned.length === 1 ? "Clear" : `Clear ${countNoun(pinned.length, "pin")}`}
							</button>
						)}
						<button type="button" aria-expanded={why === job.id} onClick={() => setWhy(why === job.id ? null : job.id)}>
							{why === job.id ? "Hide why" : "Why"}
						</button>
					</div>
				</dd>
				{isPicking && (
					<dd className="who-editor">
						<JobPick routing={routing} job={job} level={level} save={save} appliesTo={appliesTo} onClose={close} />
					</dd>
				)}
			</div>
		);
	};
	return (
		<>
			<div className="routing-guide">
				<strong>{routing.summary}</strong>
				{routing.routeSets.length > 0 && (
					<label>
						Setup {level.words}{" "}
						<select
							value={level.setup ?? ""}
							disabled={save.isPending}
							onChange={(event) => save.mutate(setupPayload(event.target.value, scope))}
						>
							<option value="">No Setup</option>
							{routing.routeSets.map((name) => (
								<option key={name} value={name}>
									{name}
								</option>
							))}
						</select>
					</label>
				)}
			</div>
			{appliesTo}
			{routing.picker === null && (
				<p className="settings-refresh">The model list could not be read, so models cannot be changed here now.</p>
			)}
			{saved && (
				<p className={saved.shadowed ? "settings-refresh" : "panel-note"} role="status">
					{saved.text}
				</p>
			)}
			{save.error && picking === null && (
				<p className="settings-refresh" role="alert">
					{save.error.message}
				</p>
			)}
			{routing.sections.map((section) => (
				<div key={section.label}>
					<h2>{section.label}</h2>
					<dl className="settings-list who-list">
						{section.jobs.flatMap((job) => [
							line(job, false),
							...(open.has(job.id) ? job.members.map((item) => line(item, true)) : []),
						])}
					</dl>
				</div>
			))}
		</>
	);
}
