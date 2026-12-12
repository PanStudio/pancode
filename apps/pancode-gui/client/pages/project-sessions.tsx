// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { useDeferredValue, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import type { SessionSummary } from "../../contracts/sessions.js";
import { type Client, problemCode } from "../api/client.js";
import { formatTime } from "../api/clock.js";
import { sessionHistoryQuery } from "../api/queries.js";
import { workspaceQuery } from "../api/route-queries.js";
import { liveElsewhereLabel } from "../chat/live-elsewhere-model.js";
import { FilterChips, InventoryEmpty } from "../design/filter-chips.js";
import { Icon } from "../design/icons.js";
import { InventoryMore } from "../interaction/InventoryMore.js";
import { useInventoryWindow } from "../interaction/use-inventory-window.js";
import { HomeAside } from "../shell/HomeAside.js";
import { InlineRename } from "../shell/InlineRename.js";
import { PancodePulse, PULSE_SIZE } from "../shell/PancodeMark.js";
import { useMinuteClock, useRenameSession, useSessionActions, useSessionOverview } from "../shell/sessions.js";
import {
	answeredInOverview,
	READY_LABEL,
	renameBlocker,
	STATE_LABELS,
	shortAge,
	type TaskRow,
	taskRows,
} from "../shell/shell-model.js";
import { TopBar } from "../shell/TopBar.js";
import { liveSearchWith, searchWith, useSearchDraft } from "../shell/use-search-draft.js";
import { PROJECT_SESSION_FILTERS, PROJECT_SESSION_SORTS, projectSessionInventory } from "./project-sessions-model.js";
import { DeleteSession } from "./session-controls.js";
import "./project-sessions.css";

const FILTER_NAMES = { all: "All work", open: "Open sessions", attention: "Needs you", saved: "Saved history" };

export function SessionHistoryActions({
	client,
	row,
	summary,
}: {
	client: Client;
	row: TaskRow;
	/** Absent for an open task the saved history has not listed yet; it can still be named once answered. */
	summary: SessionSummary | undefined;
}) {
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState<string | null>(null);
	const rename = useRenameSession(client);
	return (
		<div className="taskpage__actions">
			{row.unreadable ? null : editing ? (
				<InlineRename
					value={summary?.name ?? ""}
					initialDraft={draft ?? summary?.name ?? ""}
					label={`Name ${row.title}`}
					onCommit={(label) => {
						setEditing(false);
						setDraft(label);
						rename.mutate(
							{ sessionId: row.id, workspaceId: row.workspaceId, label },
							{ onSuccess: () => setDraft(null), onError: () => setEditing(true) },
						);
					}}
					onCancel={() => {
						setEditing(false);
						setDraft(null);
						rename.reset();
					}}
				/>
			) : (
				<button
					type="button"
					disabled={rename.isPending}
					onClick={() => setEditing(true)}
					aria-label={`Rename ${row.title}`}
				>
					{rename.isPending ? "Saving…" : "Rename"}
				</button>
			)}
			{!row.open && (summary?.endedAt || (row.unreadable && !row.liveElsewhere)) ? (
				<DeleteSession client={client} id={row.id} workspaceId={row.workspaceId} name={row.title} />
			) : null}
			{rename.error ? <p role="alert">{rename.error.message}</p> : null}
		</div>
	);
}

function Glyph({ state }: { state: TaskRow["state"] }) {
	if (state === "working" || state === "starting") return <PancodePulse size={PULSE_SIZE.row} />;
	if (state === "approval" || state === "question" || state === "unknown")
		return <span className="wb-dot wb-dot--approval" aria-hidden="true" />;
	if (state === "failed") return <span className="wb-dot wb-dot--failed" aria-hidden="true" />;
	return <Icon name="sessions" />;
}

export function Sessions({ client }: { client: Client }) {
	const { workspaceId = "" } = useParams();
	const [search, setSearch] = useSearchParams();
	const now = useMinuteClock();
	const actions = useSessionActions(client);
	const query = search.get("q") ?? "";
	const searchBox = useSearchDraft(query, (value) => setSearch(liveSearchWith("q", value), { replace: true }));
	const deferredQuery = useDeferredValue(query);
	const filter = PROJECT_SESSION_FILTERS.find((item) => item === search.get("status")) ?? "all";
	const sort = PROJECT_SESSION_SORTS.find((item) => item === search.get("sort")) ?? "recent";
	const page = useInventoryWindow(JSON.stringify([workspaceId, deferredQuery, filter, sort]));
	const list = useRef<HTMLUListElement>(null);
	const set = (key: string, value: string) =>
		setSearch((previous) => searchWith(previous, key, value), { replace: true });
	const workspace = useQuery({
		...workspaceQuery(client, workspaceId),
		meta: { errorSurface: "inline" },
	});
	const history = useQuery({
		...sessionHistoryQuery(client, workspaceId),
		meta: { errorSurface: "inline" },
	});
	const overview = useSessionOverview(client);
	const rows = useMemo(
		() => taskRows(workspaceId, overview.data?.sessions ?? [], history.data ?? []),
		[workspaceId, overview.data, history.data],
	);
	const inventory = useMemo(
		() => projectSessionInventory(rows, history.data ?? [], overview.data?.sessions ?? [], deferredQuery, filter, sort),
		[rows, history.data, overview.data, deferredQuery, filter, sort],
	);
	const saved = useMemo(() => new Map((history.data ?? []).map((row) => [row.id, row])), [history.data]);
	const held = useMemo(() => new Map((overview.data?.sessions ?? []).map((row) => [row.id, row])), [overview.data]);
	const unsupported = problemCode(history.error) === "unsupported";
	const name = workspace.data?.name ?? "Project";
	const loading = overview.isPending || history.isPending;
	const refreshing = workspace.isFetching || overview.isFetching || history.isFetching;
	return (
		<>
			<HomeAside client={client} workspace={workspace.data ?? null} />
			<TopBar title={name}>
				<span className="wb-bar__spacer" />
				<Link
					className="wb-icon wb-icon--text"
					to={`/settings/models?workspace=${workspaceId}`}
					aria-label="Project settings"
				>
					<Icon name="models" />
					<span>Project settings</span>
				</Link>
				<button
					type="button"
					className="wb-icon wb-icon--text"
					aria-label={refreshing ? "Updating project work" : "Refresh project work"}
					disabled={refreshing}
					onClick={() => {
						void workspace.refetch();
						void overview.refetch();
						void history.refetch();
					}}
				>
					<Icon name="clock" />
					<span>{refreshing ? "Updating…" : "Refresh"}</span>
				</button>
				<button
					type="button"
					className="wb-icon wb-icon--text"
					disabled={!workspace.data || actions.launch.busy}
					onClick={() => actions.launch.startHost(workspaceId)}
				>
					<Icon name="system" />
					<span>{actions.launch.startingHost === workspaceId ? "Starting host…" : "Start host session"}</span>
				</button>
				<button
					type="button"
					className="primary"
					disabled={!workspace.data || actions.launch.busy}
					onClick={() => actions.newTask(workspaceId)}
				>
					<Icon name="compose" />
					New session
				</button>
			</TopBar>
			<div className="taskpage">
				<div className="taskpage__inner">
					<header className="taskpage__heading">
						<p className="eyebrow">Project workspace</p>
						<h1>
							Your work in <em>{name}.</em>
						</h1>
						<p className="taskpage__path">
							<Icon name="folder" />
							{workspace.data?.path ?? "Reading project folder…"}
						</p>
					</header>
					{workspace.error ? (
						<div className="taskpage__notice" role="alert">
							<strong>This workspace could not be loaded.</strong>
							<p>{workspace.error.message}</p>
							<button type="button" onClick={() => void workspace.refetch()}>
								Retry workspace
							</button>
						</div>
					) : null}
					{history.error ? (
						<div className="taskpage__notice" role={unsupported ? "status" : "alert"}>
							<strong>
								{unsupported ? "Saved history is unavailable with this runtime" : "Saved history could not be refreshed"}
							</strong>
							<p>
								{unsupported
									? "You can still open and manage the sessions held by this server. Saved conversations may exist in the project’s history."
									: history.error.message}
							</p>
							{!unsupported ? (
								<button type="button" disabled={history.isFetching} onClick={() => void history.refetch()}>
									Retry history
								</button>
							) : null}
						</div>
					) : null}
					{overview.error || actions.error ? <p role="alert">{overview.error?.message ?? actions.error?.message}</p> : null}
					{actions.launch.hostStarted?.workspaceId === workspaceId ? (
						<div className="taskpage__notice" role="status">
							<strong>
								Host session {actions.launch.hostStarted.id} started on {actions.launch.hostStarted.host}
							</strong>
							<p>
								Running as pid {actions.launch.hostStarted.pid} ({actions.launch.hostStarted.surface}). Refreshing project work
								to show it here.
							</p>
						</div>
					) : null}
					<div className="taskpage__toolbar">
						<label className="taskpage__search">
							<Icon name="search" />
							<span className="sr-only">Find a session</span>
							<input
								type="search"
								value={searchBox.value}
								maxLength={256}
								onChange={searchBox.onChange}
								placeholder="Search sessions, models or connections…"
							/>
						</label>
						<label>
							<span className="sr-only">Sort sessions</span>
							<select
								value={sort}
								onChange={(event) => set("sort", event.target.value === "recent" ? "" : event.target.value)}
							>
								<option value="recent">Newest activity</option>
								<option value="oldest">Oldest activity</option>
								<option value="name">Name A–Z</option>
							</select>
						</label>
					</div>
					<FilterChips
						className="taskpage__filters"
						label="Project session activity"
						filters={PROJECT_SESSION_FILTERS}
						names={FILTER_NAMES}
						value={filter}
						count={(item) => (item === "saved" && !history.data ? null : inventory.counts[item])}
						onSelect={(item) => set("status", item)}
					/>
					{loading ? (
						<p className="taskpage__note" role="status">
							Reading this project's work…
						</p>
					) : null}
					{inventory.shown.length ? (
						<ul className="taskpage__list" ref={list} aria-busy={query !== deferredQuery}>
							{inventory.shown.slice(0, page.limit).map((row) => {
								const summary = saved.get(row.id);
								const session = held.get(row.id);
								const meta = summary?.unreadable
									? ["Unreadable", row.id, summary.unreadable.reason, summary.unreadable.path]
									: [
											session?.model ?? summary?.model,
											summary?.messageCount == null
												? null
												: `${summary.messageCount.toLocaleString()} ${summary.messageCount === 1 ? "message" : "messages"}`,
											row.liveElsewhere
												? liveElsewhereLabel(row.liveElsewhere, formatTime(row.liveElsewhere.since))
												: STATE_LABELS[row.state] || (row.open ? READY_LABEL : "Saved conversation"),
										].filter(Boolean);
								const body = (
									<>
										<span className="taskpage__glyph">
											<Glyph state={row.state} />
										</span>
										<span className="taskpage__text">
											<strong>{actions.resuming === row.id ? "Opening…" : row.title}</strong>
											<small>{meta.join(" · ")}</small>
										</span>
										<time
											className="taskpage__age"
											dateTime={row.at || undefined}
											title={row.at ? formatTime(row.at) : undefined}
										>
											{shortAge(row.at, now)}
										</time>
										<Icon name="chevronRight" />
									</>
								);
								return (
									<li key={row.id} className="taskpage__row">
										{row.open || row.liveElsewhere || row.unreadable ? (
											<Link to={`/sessions/${row.id}`} className="taskpage__main">
												{body}
											</Link>
										) : (
											<button
												type="button"
												className="taskpage__main"
												disabled={actions.resuming !== null || actions.launch.busy}
												onClick={() => actions.resume(row.id, row.workspaceId)}
												title="Resume this saved session"
											>
												{body}
											</button>
										)}
										{renameBlocker({ saved: !!summary, answered: session ? answeredInOverview(session) : 0 }) === null ? (
											<SessionHistoryActions client={client} row={row} summary={summary} />
										) : null}
									</li>
								);
							})}
						</ul>
					) : !loading && workspace.data && (history.data || overview.data) ? (
						<InventoryEmpty
							className="taskpage__empty"
							heading="h2"
							title={
								query || filter !== "all"
									? "No sessions match this view"
									: history.error
										? "No open sessions here"
										: "Your next discovery starts here"
							}
							filtered={!!query || filter !== "all"}
							onClear={() => setSearch({})}
							onStart={() => actions.newTask(workspaceId)}
							startDisabled={!workspace.data}
						>
							{query || filter !== "all"
								? "Try another search or activity filter."
								: history.error
									? "No open sessions were reported. Saved conversations may still exist in the unavailable history."
									: "Start a session to begin working in this project."}
						</InventoryEmpty>
					) : null}
					{loading ? null : (
						<InventoryMore
							total={inventory.shown.length}
							unfilteredTotal={inventory.counts.all}
							limit={page.limit}
							label="sessions"
							list={list}
							onMore={page.more}
						/>
					)}
					<footer className="taskpage__scope">
						<Link to="/sessions">All sessions</Link>
						<span>·</span>
						<Link to={`/hosts?workspace=${workspaceId}`}>Project hosts</Link>
						<span>·</span>
						<span>Open sessions and saved history are shown together when available.</span>
					</footer>
				</div>
			</div>
		</>
	);
}
