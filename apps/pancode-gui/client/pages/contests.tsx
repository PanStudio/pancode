// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import type { Contest, ContestForm, ContestRound, ContestStart, ContestVote } from "../../contracts/contests.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";
import { formatDuration } from "../api/clock.js";
import { connectionsQuery, useOperation } from "../api/queries.js";
import { DiffView } from "../chat/Diff.js";
import { Boundary, PanelEmpty, PanelHeading } from "../design/panel.js";
import { emptyState, PANELS } from "../design/panel-model.js";
import { InspectionError } from "../design/run-inspection.js";
import { StatusMark } from "../design/status.js";
import { CopyButton, MarkdownContent } from "../render/Markdown.js";
import {
	canResume,
	canWin,
	coderFacts,
	coderWords,
	type Draft,
	dollars,
	gainWords,
	limitsOf,
	listLine,
	newDraft,
	number,
	PURPOSE,
	patchPanels,
	roundWords,
	startRequest,
	stateNote,
	stateWords,
} from "./contests-model.js";
import { useWorkspaceSelection, WorkspacePicker } from "./workspace-selection.js";
import "../chat/tool-cards.css";
import "./contests.css";

const inline = { errorSurface: "inline" } as const;
type Scope = { client: Client; workspace: string };

function useContests({ client, workspace }: Scope) {
	return useQuery({
		meta: inline,
		queryKey: ["contests", workspace, "list"],
		enabled: workspace !== "",
		queryFn: ({ signal }) =>
			client.call(routes.contestList, { params: { id: workspace }, query: {}, body: {} }, undefined, signal),
		refetchInterval: ({ state }) => (state.data?.contests.some((each) => each.state === "running") ? 10_000 : false),
	});
}

export function ContestsPage({ client }: { client: Client }) {
	const selection = useWorkspaceSelection(client);
	const scope = { client, workspace: selection.id ?? "" };
	const [search, setSearch] = useSearchParams();
	const [composing, setComposing] = useState<ContestForm | null>(null);
	const list = useContests(scope);
	const contests = list.data?.contests ?? [];
	const chosen = search.get("contest") ?? contests[0]?.id ?? null;
	const choose = (id: string) => {
		setComposing(null);
		setSearch((current) => {
			const next = new URLSearchParams(current);
			next.set("contest", id);
			return next;
		});
	};
	const starters = (["arena", "climb"] as const).map((form) => (
		<button
			key={form}
			type="button"
			className={form === "arena" ? "primary" : undefined}
			disabled={!selection.id}
			onClick={() => setComposing(form)}
		>
			{form === "arena" ? "New arena" : "New climb"}
		</button>
	));
	return (
		<section className="contests">
			<PanelHeading panel={PANELS.contests} level={1} action={starters} />
			<div className="contests__scope">
				<WorkspacePicker selection={selection} />
			</div>
			{!selection.id ? (
				<PanelEmpty>{emptyState.unread("contest list of this project")}</PanelEmpty>
			) : list.error ? (
				<InspectionError
					title="Contests could not be read"
					error={list.error}
					busy={list.isFetching}
					retry={() => void list.refetch()}
				/>
			) : (
				<div className="contests__layout">
					<div className="contests__side">
						<nav aria-label="Contests">
							{list.isPending ? <p role="status">Reading contests…</p> : null}
							<ul className="contests__list">
								{contests.map((each) => (
									<li key={each.id}>
										<button
											type="button"
											aria-current={composing === null && each.id === chosen}
											title={each.task}
											onClick={() => choose(each.id)}
										>
											<span className="contests__task">{each.task}</span>
											<small>{listLine(each)}</small>
											<StatusMark {...stateWords(each.state, each.waiting)} />
										</button>
									</li>
								))}
							</ul>
						</nav>
						{contests.some(({ form }) => form === "arena") ? <Standings {...scope} /> : null}
					</div>
					<div className="contests__main">
						{composing !== null ? (
							<NewContest key={composing} {...scope} form={composing} close={() => setComposing(null)} started={choose} />
						) : chosen !== null ? (
							<ContestPanel key={chosen} {...scope} id={chosen} />
						) : list.isSuccess ? (
							<div className="contests__empty">
								<h2>No contest in this project yet</h2>
								<p>{PURPOSE.arena}</p>
								<p>{PURPOSE.climb}</p>
							</div>
						) : null}
					</div>
				</div>
			)}
			<Boundary panel={PANELS.contests} />
		</section>
	);
}

function Standings({ client, workspace }: Scope) {
	const standings = useQuery({
		meta: inline,
		queryKey: ["contests", workspace, "standings"],
		queryFn: ({ signal }) =>
			client.call(routes.contestStandings, { params: { id: workspace }, query: {}, body: {} }, undefined, signal),
	});
	const coders = standings.data?.coders ?? [];
	return (
		<section className="contests__standings" aria-labelledby="contest-standings">
			<h2 id="contest-standings">Arena standings</h2>
			{standings.error ? <p role="alert">{standings.error.message}</p> : null}
			{standings.isSuccess && coders.length === 0 ? (
				<p className="panel-note">Vote on a round to rank its coders.</p>
			) : null}
			{coders.length > 0 ? (
				<table>
					<thead>
						<tr>
							<th scope="col">Coder</th>
							<th scope="col">Won</th>
							<th scope="col">Tied</th>
							<th scope="col">Rounds</th>
						</tr>
					</thead>
					<tbody>
						{coders.map((each) => (
							<tr key={each.coder}>
								<th scope="row">{each.coder}</th>
								<td>{each.won}</td>
								<td>{each.tied}</td>
								<td>{each.rounds}</td>
							</tr>
						))}
					</tbody>
				</table>
			) : null}
		</section>
	);
}

/** The branch a result is on and the command that takes it. */
function Take({ branch, children }: { branch: string; children: ReactNode }) {
	const command = `git merge ${branch}`;
	return (
		<div className="contest-take">
			<p>{children}</p>
			<div>
				<code>{command}</code>
				<CopyButton text={command} label="Copy the git command" short="Copy" />
			</div>
		</div>
	);
}

function ContestPanel({ client, workspace, id }: Scope & { id: string }) {
	const queries = useQueryClient();
	const key = ["contests", workspace, "contest", id];
	const query = useQuery({
		meta: inline,
		queryKey: key,
		queryFn: ({ signal }) =>
			client.call(routes.contest, { params: { id: workspace, contest: id }, query: {}, body: {} }, undefined, signal),
		refetchInterval: ({ state }) => (state.data?.state === "running" ? 2000 : false),
	});
	const contest = query.data;
	const state = contest?.state;
	// The list and the standings say how this contest stands, so they follow it.
	useEffect(() => {
		if (state !== undefined) void queries.invalidateQueries({ queryKey: ["contests", workspace, "list"] });
	}, [state, queries, workspace]);
	const cancel = useMutation({
		meta: inline,
		mutationFn: (operation: string) =>
			client.call(routes.cancel, { params: { id: operation }, query: {}, body: {} }, crypto.randomUUID()),
	});
	if (query.error && contest === undefined)
		return (
			<InspectionError
				title="This contest could not be read"
				error={query.error}
				busy={query.isFetching}
				retry={() => void query.refetch()}
			/>
		);
	if (contest === undefined) return <p role="status">Reading the contest…</p>;
	const { form, rounds, score, gates, deadlineAt, costCapUsd, spentUsd, operationId } = contest;
	const kept = rounds.filter((each) => each.state === "kept");
	const note = stateNote(contest);
	const waiting = rounds.filter((each) => each.state === "vote").length;
	const spent = costCapUsd === undefined ? dollars(spentUsd) : `${dollars(spentUsd)} of ${dollars(costCapUsd)}`;
	const facts: [string, ReactNode][] = [
		["Round", `${Math.max(1, rounds.length)} of ${contest.roundsPlanned}`],
		...(deadlineAt !== undefined
			? [["Time left", formatDuration(Math.max(0, Date.parse(deadlineAt) - Date.now()))] as [string, string]]
			: []),
		["Spent", spent],
		[
			"Picked by",
			score !== undefined
				? `${score.metric} from ${score.check}, ${score.direction === "min" ? "lower" : "higher"} is better`
				: contest.pick === "vote"
					? "your blind vote"
					: "a judge model",
		],
		...(gates.length > 0 ? [["Gates", gates.join(", ")] as [string, string]] : []),
	];
	return (
		<article className="contest" aria-labelledby="contest-title">
			<header>
				<p className="eyebrow">{form === "arena" ? "Arena" : "Climb"}</p>
				<h2 id="contest-title">{contest.task}</h2>
				<div className="contest__state">
					<StatusMark {...stateWords(contest.state, waiting)} />
					{operationId !== undefined ? (
						<button type="button" disabled={cancel.isPending || cancel.isSuccess} onClick={() => cancel.mutate(operationId)}>
							{cancel.isPending || cancel.isSuccess ? "Canceling…" : `Cancel ${form}`}
						</button>
					) : null}
				</div>
				{note !== null ? <p className="panel-note">{note}</p> : null}
				{cancel.error ? <p role="alert">{cancel.error.message}</p> : null}
				<FactList facts={facts} />
			</header>
			{canResume(contest) ? <Resume client={client} workspace={workspace} contest={contest} /> : null}
			{form === "climb" ? <ClimbResult contest={contest} kept={kept} /> : null}
			{[...rounds].reverse().map((round) => (
				<Round
					key={round.round}
					client={client}
					workspace={workspace}
					contest={contest}
					round={round}
					open={round.round === rounds.length || round.state === "vote"}
					voted={(next) => {
						queries.setQueryData(key, next);
						void queries.invalidateQueries({ queryKey: ["contests", workspace, "list"] });
						void queries.invalidateQueries({ queryKey: ["contests", workspace, "standings"] });
						void queries.invalidateQueries({ queryKey: ["contests", workspace, "work", id] });
					}}
				/>
			))}
		</article>
	);
}

function FactList({ facts }: { facts: [string, ReactNode][] }) {
	return (
		<dl className="contest-facts">
			{facts.map(([label, value]) => (
				<div key={label}>
					<dt>{label}</dt>
					<dd>{value}</dd>
				</div>
			))}
		</dl>
	);
}

/** The kept results in a line, and what they add up to against the first commit. */
function ClimbResult({ contest, kept }: { contest: Contest; kept: ContestRound[] }) {
	const { score, gain, branch, state } = contest;
	if (kept.length === 0)
		return state === "finished" ? <p className="panel-note">No change was good enough to keep.</p> : null;
	return (
		<section className="contest-result" aria-label="Kept results">
			<ol>
				<li>
					<small>Start</small>
				</li>
				{kept.map((round) => {
					const value = round.coders.find(({ name }) => name === round.winner)?.score;
					return (
						<li key={round.round} title={round.gain ? gainWords(round.gain) : undefined}>
							<small>Round {round.round}</small>
							<strong>{value === undefined ? "kept" : `${number(value)} ${score?.metric ?? ""}`}</strong>
						</li>
					);
				})}
			</ol>
			{branch !== undefined ? (
				<Take branch={branch}>
					{gain !== undefined ? (
						<>
							Total gain <strong>{gainWords(gain)}</strong> against the start.
						</>
					) : (
						"The best version so far is on its own branch."
					)}
				</Take>
			) : null}
		</section>
	);
}

function Round({
	client,
	workspace,
	contest,
	round,
	open,
	voted,
}: Scope & { contest: Contest; round: ContestRound; open: boolean; voted: (contest: Contest) => void }) {
	const [opened, setOpened] = useState<readonly string[]>([]);
	const { form } = contest;
	const winner = round.coders.find(({ name }) => name === round.winner);
	return (
		<details className="contest-round" open={open}>
			<summary>
				<h3>Round {round.round}</h3>
				<StatusMark {...roundWords(round, form)} />
				{winner?.route !== undefined ? <span className="contest-round__who">built by {winner.route}</span> : null}
			</summary>
			{round.why !== undefined ? <p className="panel-note">{round.why}</p> : null}
			<ul className="contest-coders">
				{round.coders.map((coder) => (
					<li key={coder.name} data-winner={coder.name === round.winner}>
						<h4>
							<span className="contest-coders__name">{coder.name}</span>
							{coder.route !== undefined ? <code>{coder.route}</code> : null}
						</h4>
						<StatusMark {...coderWords(coder)} />
						<FactList facts={coderFacts(coder, round, contest)} />
						{round.state !== "running" ? (
							<button
								type="button"
								aria-expanded={opened.includes(coder.name)}
								aria-label={`Answer and diff of ${coder.name}`}
								onClick={() =>
									setOpened((now) =>
										now.includes(coder.name) ? now.filter((name) => name !== coder.name) : [...now, coder.name].sort(),
									)
								}
							>
								{opened.includes(coder.name) ? "Close" : "Answer and diff"}
							</button>
						) : null}
					</li>
				))}
			</ul>
			{opened.length > 0 ? (
				<div className="contest-works">
					{opened.map((name) => (
						<Work key={name} client={client} workspace={workspace} id={contest.id} round={round.round} coder={name} />
					))}
				</div>
			) : null}
			{round.state === "vote" ? (
				<Vote client={client} workspace={workspace} contest={contest} round={round} voted={voted} />
			) : null}
			{form === "arena" && round.branch !== undefined ? (
				<Take branch={round.branch}>
					{round.winner} was built by <strong>{winner?.route}</strong> and is on its own branch.
				</Take>
			) : null}
		</details>
	);
}

function Work({ client, workspace, id, round, coder }: Scope & { id: string; round: number; coder: string }) {
	const work = useQuery({
		meta: inline,
		queryKey: ["contests", workspace, "work", id, round, coder],
		queryFn: ({ signal }) =>
			client.call(
				routes.contestWork,
				{ params: { id: workspace, contest: id, round: String(round), coder: coder as "A" }, query: {}, body: {} },
				undefined,
				signal,
			),
	});
	return (
		<section aria-label={`Coder ${coder}`}>
			<h4>Coder {coder}</h4>
			{work.isPending ? <p role="status">Reading the answer and the diff…</p> : null}
			{work.error ? <p role="alert">{work.error.message}</p> : null}
			{work.data ? (
				<>
					{work.data.answer === null ? (
						<p className="panel-note">This coder left no answer.</p>
					) : (
						<MarkdownContent source={work.data.answer} complete />
					)}
					{work.data.diff === null ? (
						<p className="panel-note">There is no diff to show: it changed nothing, or git no longer has its commit.</p>
					) : (
						patchPanels(work.data.diff).map((panel, index) => <DiffView key={panel.path ?? index} panel={panel} />)
					)}
					{work.data.truncated ? <p className="panel-note">The diff is longer than 1 MiB; this is its start.</p> : null}
				</>
			) : null}
		</section>
	);
}

function Vote({
	client,
	workspace,
	contest,
	round,
	voted,
}: Scope & { contest: Contest; round: ContestRound; voted: (contest: Contest) => void }) {
	const [choice, setChoice] = useState<ContestVote["choice"] | null>(null);
	const vote = useMutation({
		meta: inline,
		mutationFn: (body: ContestVote) =>
			client.call(
				routes.contestVote,
				{ params: { id: workspace, contest: contest.id }, query: {}, body },
				crypto.randomUUID(),
			),
		onSuccess: voted,
	});
	if (contest.state === "running")
		return <p className="panel-note">You can vote on this round when the arena has stopped running.</p>;
	const choices = [...round.coders.filter(canWin).map(({ name }) => name), "tie", "none"] as const;
	return (
		<form
			className="contest-vote"
			onSubmit={(event) => {
				event.preventDefault();
				if (choice !== null) vote.mutate({ round: round.round, choice });
			}}
		>
			<fieldset disabled={vote.isPending}>
				<legend>Which result is best? You see who built what after your vote, and a vote is final.</legend>
				{choices.map((each) => (
					<label key={each}>
						<input
							type="radio"
							name={`vote-${contest.id}-${round.round}`}
							checked={choice === each}
							onChange={() => setChoice(each)}
						/>
						{each === "tie" ? "Tie" : each === "none" ? "None" : each}
					</label>
				))}
				<button type="submit" className="primary" disabled={choice === null}>
					{vote.isPending ? "Voting…" : "Vote"}
				</button>
			</fieldset>
			{vote.error ? <p role="alert">{vote.error.message}</p> : null}
		</form>
	);
}

/** Runs one start or resume and says how it goes until the contest itself can be shown. */
function usePlay({ client, workspace }: Scope, started: (id: string) => void) {
	const queries = useQueryClient();
	const play = useMutation({
		meta: inline,
		mutationFn: ({ request, id }: { request: ContestStart; id?: never } | { request: object; id: string }) =>
			id === undefined
				? client.call(
						routes.contestStart,
						{ params: { id: workspace }, query: {}, body: request as ContestStart },
						crypto.randomUUID(),
					)
				: client.call(
						routes.contestResume,
						{ params: { id: workspace, contest: id }, query: {}, body: request },
						crypto.randomUUID(),
					),
	});
	const operation = useOperation(client, play.data?.operationId ?? null).data;
	// The operation's one line of progress is the contest's id.
	const contest = operation?.progress[0]?.message;
	useEffect(() => {
		if (contest === undefined) return;
		void queries.invalidateQueries({ queryKey: ["contests", workspace] });
		started(contest);
	}, [contest, queries, workspace, started]);
	const refused = operation?.status === "failed" ? operation.problem.detail : play.error?.message;
	const starting = play.isPending || (play.data !== undefined && contest === undefined && refused === undefined);
	return { mutate: play.mutate, refused, starting };
}

function Limits({
	draft,
	change,
}: {
	draft: { minutes: string; dollars: string };
	change: (next: { minutes?: string; dollars?: string }) => void;
}) {
	return (
		<>
			<label>
				Time limit in minutes
				<input
					inputMode="numeric"
					placeholder="none"
					value={draft.minutes}
					onChange={(event) => change({ minutes: event.target.value.trim() })}
				/>
			</label>
			<label>
				Cost limit in dollars
				<input
					inputMode="decimal"
					placeholder="none"
					value={draft.dollars}
					onChange={(event) => change({ dollars: event.target.value.trim() })}
				/>
			</label>
		</>
	);
}

function Resume({ client, workspace, contest }: Scope & { contest: Contest }) {
	const [draft, setDraft] = useState({ minutes: "", dollars: "" });
	const { mutate, refused, starting } = usePlay({ client, workspace }, noop);
	const limits = limitsOf(draft);
	return (
		<form
			className="contest-form contest-form--row"
			aria-label={`Resume this ${contest.form}`}
			onSubmit={(event) => {
				event.preventDefault();
				if (!("problem" in limits)) mutate({ id: contest.id, request: limits });
			}}
		>
			<Limits draft={draft} change={(next) => setDraft({ ...draft, ...next })} />
			<button type="submit" className="primary" disabled={starting || "problem" in limits}>
				{starting ? "Resuming…" : "Resume"}
			</button>
			{refused !== undefined ? <p role="alert">{refused}</p> : null}
			{"problem" in limits ? <p className="panel-note">{limits.problem}</p> : null}
		</form>
	);
}
const noop = () => undefined;

function NewContest({
	client,
	workspace,
	form,
	close,
	started,
}: Scope & { form: ContestForm; close: () => void; started: (id: string) => void }) {
	const [draft, setDraft] = useState(() => newDraft(form));
	const change = (next: Partial<Draft>) => setDraft((now) => ({ ...now, ...next }));
	const connections = useQuery({ meta: inline, ...connectionsQuery(client, workspace) });
	const verifiers = useQuery({
		meta: inline,
		queryKey: ["hub-verifiers", workspace],
		queryFn: () => client.call(routes.hubVerifiers, { params: { id: workspace }, query: {}, body: {} }),
	});
	const checks = verifiers.data?.checks ?? [];
	const { mutate, refused, starting } = usePlay({ client, workspace }, started);
	const outcome = startRequest(draft);
	const places = draft.coders.length;
	const needsCheck = draft.pick === "check";
	return (
		<form
			className="contest-form"
			aria-labelledby="new-contest"
			onSubmit={(event) => {
				event.preventDefault();
				if ("request" in outcome) mutate(outcome);
			}}
		>
			<h2 id="new-contest">New {form}</h2>
			<p className="panel-note">{PURPOSE[form]}</p>
			<fieldset disabled={starting}>
				<label className="contest-form__wide">
					Task
					<textarea
						rows={4}
						maxLength={6000}
						value={draft.task}
						placeholder={form === "arena" ? "Speed up the CSV parser" : "Make the parser faster"}
						onChange={(event) => change({ task: event.target.value })}
					/>
				</label>
				{draft.coders.map((coder, place) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: a place in the form, not a record.
					<label key={place}>
						Coder {place + 1}
						<select
							value={coder}
							onChange={(event) =>
								change({ coders: draft.coders.map((each, index) => (index === place ? event.target.value : each)) })
							}
						>
							<option value="">{form === "climb" && place === 0 ? "This project's coder model" : "Choose a model"}</option>
							{connections.data?.connections.map(({ id, models }) => (
								<optgroup key={id} label={id}>
									{models.map((model) => (
										<option key={model} value={`${id}/${model}`}>
											{id}/{model}
										</option>
									))}
								</optgroup>
							))}
						</select>
					</label>
				))}
				<div className="contest-form__wide contest-form__places">
					<button type="button" disabled={places >= 4} onClick={() => change({ coders: [...draft.coders, ""] })}>
						Add a coder
					</button>
					<button
						type="button"
						disabled={places <= (form === "arena" ? 2 : 1)}
						onClick={() => change({ coders: draft.coders.slice(0, -1) })}
					>
						Remove the last
					</button>
				</div>
				{connections.error ? <p role="alert">Models could not be read: {connections.error.message}</p> : null}
				{form === "arena" ? (
					<label>
						Who picks the winner
						<select value={draft.pick} onChange={(event) => change({ pick: event.target.value as Draft["pick"] })}>
							<option value="vote">You, by a blind vote</option>
							<option value="judge">A judge model</option>
							<option value="check">A check that prints a number</option>
						</select>
					</label>
				) : null}
				{needsCheck ? (
					<>
						<label>
							Check
							<select value={draft.check} onChange={(event) => change({ check: event.target.value })}>
								<option value="">Choose a check</option>
								{checks.map(({ id }) => (
									<option key={id}>{id}</option>
								))}
							</select>
						</label>
						<label>
							Metric, the key of its number
							<input value={draft.metric} placeholder="ms" onChange={(event) => change({ metric: event.target.value })} />
						</label>
						<label>
							Better is
							<select
								value={draft.direction}
								onChange={(event) => change({ direction: event.target.value as Draft["direction"] })}
							>
								<option value="min">lower</option>
								<option value="max">higher</option>
							</select>
						</label>
					</>
				) : null}
				<label>
					Rounds
					<input
						inputMode="numeric"
						value={draft.rounds}
						onChange={(event) => change({ rounds: event.target.value.trim() })}
					/>
				</label>
				<Limits draft={draft} change={change} />
				{checks.length > 0 ? (
					<fieldset className="contest-form__wide contest-form__gates">
						<legend>Gates a change must pass to win</legend>
						{checks.map(({ id }) => (
							<label key={id}>
								<input
									type="checkbox"
									checked={draft.gates.includes(id)}
									onChange={(event) =>
										change({ gates: event.target.checked ? [...draft.gates, id] : draft.gates.filter((each) => each !== id) })
									}
								/>
								{id}
							</label>
						))}
					</fieldset>
				) : verifiers.isSuccess ? (
					<p className="panel-note contest-form__wide">
						This project declares no checks. A check in .pancode/verifiers.yaml can measure a change or gate it.
					</p>
				) : null}
			</fieldset>
			<div className="actions">
				<button type="submit" className="primary" disabled={starting || "problem" in outcome}>
					{starting ? "Starting…" : `Start ${form}`}
				</button>
				<button type="button" onClick={close}>
					Close
				</button>
				{"problem" in outcome ? <span className="panel-note">{outcome.problem}</span> : null}
			</div>
			{refused !== undefined ? <p role="alert">{refused}</p> : null}
		</form>
	);
}
