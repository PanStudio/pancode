// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId } from "react";
import { Link, useSearchParams } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import { type Client, emptyInput } from "../api/client.js";
import { RetryAlert } from "../design/run-inspection.js";
import { StatusMark } from "../design/status.js";
import { setPageTitle } from "../interaction/announcer.js";
import { settingsDestination } from "../shell/shell-model.js";
import { TopBar } from "../shell/TopBar.js";
import { liveSearchWith, searchWith, useSearchDraft } from "../shell/use-search-draft.js";
import {
	discoverSkills,
	type Resource,
	SKILL_ACCESS,
	SKILL_ACCESS_LABELS,
	SKILL_ORIGINS,
	skillCard,
} from "./hub-model.js";
import { useWorkspaceSelection, WorkspacePicker } from "./workspace-selection.js";
import "./skills.css";

function SkillRow({ skill, workspaceId }: { skill: Resource; workspaceId: string }) {
	const card = skillCard(skill);
	const hubParams = new URLSearchParams({
		...(workspaceId ? { workspace: workspaceId } : {}),
		view: "installed",
		section: "skills",
		q: skill.name,
	});
	return (
		<li className="skill" data-reachable={card.reachable}>
			<div className="skill__head">
				<strong className="skill__name">{skill.name}</strong>
				<StatusMark tone={card.reachable ? "success" : "neutral"} label={card.reachable ? "Available" : card.mark} />
			</div>
			{skill.description ? <p className="skill__text">{skill.description}</p> : null}
			<p className="skill__meta">
				<span>{SKILL_ORIGINS[skill.source.class] ?? skill.source.class}</span>
				{skill.invocation ? <code>{skill.invocation}</code> : null}
				{card.reachable ? null : <span>{card.reach}</span>}
			</p>
			<details className="skill__details">
				<summary>How to use {skill.name}</summary>
				<p>{card.reach}</p>
				{skill.reason && <p className="skills__note">{skill.reason}</p>}
				{card.reachable && (
					<p>
						Ask Panos to use <strong>{skill.name}</strong> in your task. It can also choose this skill when the task fits.
					</p>
				)}
				<dl className="skill__facts">
					{card.facts.map((fact) => (
						<div key={fact.label}>
							<dt>{fact.label}</dt>
							<dd>{fact.value}</dd>
						</div>
					))}
					<div>
						<dt>Invocation</dt>
						<dd>{skill.invocation || "No explicit invocation reported"}</dd>
					</div>
					<div>
						<dt>Source file</dt>
						<dd>
							<code>{skill.path}</code>
						</dd>
					</div>
				</dl>
				{!!skill.diagnostics.length && (
					<ul>
						{skill.diagnostics.map((note) => (
							<li key={note}>{note}</li>
						))}
					</ul>
				)}
				<Link to={`/hub?${hubParams}`}>Inspect in the hub</Link>
			</details>
		</li>
	);
}

/**
 * The skills PanCode can use in the current workspace, and nothing else. Installing packages, agents,
 * extensions and verifiers is Settings > Advanced > Hub, which this page links to.
 */
export function SkillsPage({ client }: { client: Client }) {
	useEffect(() => {
		setPageTitle("Skills");
		return () => setPageTitle(null);
	}, []);
	const selection = useWorkspaceSelection(client);
	const id = selection.id;
	const searchId = useId();
	const [search, setSearch] = useSearchParams();
	const filter = search.get("q") ?? "";
	const searchBox = useSearchDraft(filter, (value) => setSearch(liveSearchWith("q", value), { replace: true }));
	const access = SKILL_ACCESS.find((value) => value === search.get("access")) ?? "all";
	const origin = search.get("origin") ?? "";
	const discover = (key: string, value: string) =>
		setSearch((current) => searchWith(current, key, value), { replace: true });
	const clear = () =>
		setSearch((current) => {
			const next = new URLSearchParams(current);
			for (const key of ["q", "access", "origin"]) next.delete(key);
			return next;
		});
	const inventory = useQuery({
		meta: { errorSurface: "inline" },
		queryKey: ["hub", id],
		enabled: id !== "",
		queryFn: () => client.call(routes.hub, { ...emptyInput, params: { id } }),
	});
	const { skills, shown, origins, counts } = discoverSkills(inventory.data?.resources ?? [], filter, access, origin);

	return (
		<>
			<TopBar title="Skills" />
			<div className="skills">
				<div className="skills__inner">
					<p className="skills__lede">
						A skill is a set of instructions that PanCode picks by name and follows when a task fits it. You can also ask for
						one in a message.
					</p>
					<WorkspacePicker selection={selection} purpose="settings" />
					{id === "" && !selection.workspaces.isPending ? (
						<p className="skills__note">Open a workspace to see the skills available in it.</p>
					) : null}
					{inventory.error ? (
						<RetryAlert retry={() => void inventory.refetch()} buttonClassName="wb-link">
							{inventory.error.message}
						</RetryAlert>
					) : null}
					{inventory.isPending && id !== "" ? (
						<p className="skills__note" role="status">
							Reading skills…
						</p>
					) : null}
					{skills.length > 0 ? (
						<div className="skills__discovery">
							<label className="sr-only" htmlFor={searchId}>
								Find a skill
							</label>
							<input
								id={searchId}
								type="search"
								value={searchBox.value}
								onChange={searchBox.onChange}
								placeholder="Search names, capabilities or source files"
							/>
							<div className="skills__source">
								<label htmlFor={`${searchId}-source`}>Source</label>
								<select id={`${searchId}-source`} value={origin} onChange={(event) => discover("origin", event.target.value)}>
									<option value="">Every source</option>
									{origins.map((value) => (
										<option value={value} key={value}>
											{SKILL_ORIGINS[value] ?? value}
										</option>
									))}
								</select>
							</div>
							<fieldset className="skills__facets">
								<legend>Availability</legend>
								{SKILL_ACCESS.map((value) => (
									<button
										key={value}
										type="button"
										aria-pressed={access === value}
										onClick={() => discover("access", value === "all" ? "" : value)}
									>
										{SKILL_ACCESS_LABELS[value]} · {counts[value]}
									</button>
								))}
							</fieldset>
							<div className="skills__results">
								<span role="status">
									{shown.length} of {skills.length} skills
								</span>
								{(filter || origin || access !== "all") && (
									<button type="button" onClick={clear}>
										Clear filters
									</button>
								)}
							</div>
						</div>
					) : null}
					{shown.length > 0 ? (
						<ul className="skills__list">
							{shown.map((skill) => (
								<SkillRow key={skill.key} skill={skill} workspaceId={id} />
							))}
						</ul>
					) : null}
					{inventory.data && skills.length === 0 ? (
						<p className="skills__note">No skills were discovered in this workspace. Browse or install skills in the hub.</p>
					) : null}
					{skills.length > 0 && shown.length === 0 ? (
						<p className="skills__note">
							No skills match these filters. Clear filters to explore all sources and availability states.
						</p>
					) : null}
					{inventory.data?.truncated.resources ? (
						<p className="skills__note">
							This inventory is incomplete. Search and filters cover only the skills returned by the server.
						</p>
					) : null}
					<p className="skills__foot">
						Browse and manage packages (skills, plugins, extensions), agents and verifiers in{" "}
						<Link to={settingsDestination("/hub", id || null)}>the hub</Link>.
					</p>
				</div>
			</div>
		</>
	);
}
