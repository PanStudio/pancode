// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { BoardSection, BoardViewDocument } from "../../../../src/core/views/board-view.js";
import type { BoardViewEntry } from "../../contracts/board-views.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";
import { heldSessionQuery } from "../api/session-query.js";
import { Icon } from "../design/icons.js";
import { StatusMark } from "../design/status.js";
import { BoardPicture } from "./BoardPicture.js";
import {
	BOARD_STATE_TONES,
	BOARD_STATE_WORDS,
	type BoardTrail,
	boardDatasetIndex,
	boardOpenWord,
	boardTableView,
	boardUpdatedWords,
	drawableBoardDocument,
	shownBoardView,
} from "./board-views-model.js";
import "./board-views.css";
import "./pane-inspection.css";
import { boardTurnEpoch } from "./pane-model.js";

/**
 * The board beside the conversation: the views the terminal's board dock shows (Data, Chart, Experiment and each
 * pack's own), drawn with real tables and pictures. A turn view reruns when a settled turn may have changed files
 * and when the session's board facts are rewritten; a manual view only on Refresh.
 */
export function BoardViewsPanel({
	client,
	sessionId,
	active,
}: {
	client: Client;
	sessionId: string;
	/** The panel is on screen; nothing is read while it is not. */
	active: boolean;
}) {
	// A number, so streamed text and unrelated deltas leave the panel alone.
	const turnEpoch = useQuery({ ...heldSessionQuery(client, sessionId), select: boardTurnEpoch }).data ?? 0;
	const [picked, pick] = useState<string | null>(null);
	const [trails, setTrails] = useState<ReadonlyMap<string, BoardTrail>>(new Map());
	const list = useQuery({
		meta: { errorSurface: "inline" },
		queryKey: ["session-board-views", sessionId, turnEpoch],
		queryFn: () => client.call(routes.sessionBoardViews, { params: { id: sessionId }, query: {}, body: {} }),
		enabled: active,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const views = list.data?.views ?? [];
	const view = shownBoardView(views, picked);
	const trail = (view && trails.get(view.id)) ?? [];
	const setTrail = (next: BoardTrail) => {
		if (view) setTrails(new Map(trails).set(view.id, next));
	};
	return (
		<div className="pane-drill board-views">
			{list.isPending && active ? <p className="pane-empty">Reading this session's board…</p> : null}
			{list.error ? (
				<p role="alert" className="pane-empty">
					{list.error.message}{" "}
					<button type="button" disabled={list.isFetching} onClick={() => void list.refetch()}>
						Retry
					</button>
				</p>
			) : null}
			{list.data && views.length === 0 ? <p className="pane-empty">This session offers no board views.</p> : null}
			{view ? (
				<>
					<div className="board-views__tabs" role="tablist" aria-label="Board views">
						{views.map((entry) => (
							<button
								key={entry.id}
								type="button"
								role="tab"
								aria-selected={entry.id === view.id}
								title={entry.origin === "core" ? entry.title : `${entry.title}, from ${entry.origin}`}
								onClick={() => pick(entry.id)}
							>
								{entry.title}
							</button>
						))}
					</div>
					<BoardViewBody
						key={view.id}
						client={client}
						sessionId={sessionId}
						view={view}
						trail={trail}
						onTrail={setTrail}
						active={active}
						turnEpoch={turnEpoch}
					/>
				</>
			) : null}
		</div>
	);
}

function BoardViewBody({
	client,
	sessionId,
	view,
	trail,
	onTrail,
	active,
	turnEpoch,
}: {
	client: Client;
	sessionId: string;
	view: BoardViewEntry;
	trail: BoardTrail;
	onTrail: (trail: BoardTrail) => void;
	active: boolean;
	turnEpoch: number;
}) {
	const open = boardOpenWord(trail);
	const core = view.origin === "core";
	// Core views read the board facts, which also land after the turn ends (the server's board.changed); a pack
	// view runs a command, so it reruns only on a turn that may have changed files, or on Refresh when manual.
	const loaded = useQuery({
		meta: { errorSurface: "inline" },
		queryKey: [
			core ? "session-board-core" : "session-board-pack",
			sessionId,
			view.id,
			open ?? "",
			view.refresh === "turn" ? turnEpoch : 0,
		],
		queryFn: () =>
			client.call(routes.loadSessionBoardView, {
				params: { id: sessionId },
				query: {},
				body: { view: view.id, ...(open !== undefined ? { open } : {}) },
			}),
		enabled: active,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const document = loaded.data ? drawableBoardDocument(view.title, loaded.data.document) : null;
	const dataset = boardDatasetIndex(view.id, open);
	return (
		<section className="board-views__view" aria-label={view.title}>
			<div className="board-views__bar">
				{trail.length > 0 ? (
					<button type="button" className="wb-icon wb-icon--text" onClick={() => onTrail(trail.slice(0, -1))}>
						<Icon name="arrowLeft" />
						<span>Back</span>
					</button>
				) : null}
				<button
					type="button"
					className="wb-icon wb-icon--text board-views__refresh"
					disabled={loaded.isFetching}
					onClick={() => void loaded.refetch()}
					title={core ? "Read this view again" : `Run ${view.origin}'s view again`}
				>
					<span>{loaded.isFetching ? "Reading…" : "Refresh"}</span>
				</button>
			</div>
			{loaded.isPending ? <p className="pane-empty">Loading {view.title}…</p> : null}
			{loaded.error ? (
				<p role="alert" className="pane-empty">
					{loaded.error.message}{" "}
					<button type="button" disabled={loaded.isFetching} onClick={() => void loaded.refetch()}>
						Retry
					</button>
				</p>
			) : null}
			{document ? (
				<BoardDocument
					client={client}
					sessionId={sessionId}
					document={document}
					version={loaded.dataUpdatedAt}
					onOpen={(word) => onTrail([...trail, word])}
				/>
			) : null}
			{dataset !== null && document ? (
				<DatasetPreviewTable client={client} sessionId={sessionId} index={dataset} version={loaded.dataUpdatedAt} />
			) : null}
		</section>
	);
}

function BoardDocument({
	client,
	sessionId,
	document,
	version,
	onOpen,
}: {
	client: Client;
	sessionId: string;
	document: BoardViewDocument;
	version: number;
	onOpen: (word: string) => void;
}) {
	const updated = document.updatedAt === undefined ? "" : boardUpdatedWords(document.updatedAt, new Date());
	return (
		<article className="board-doc">
			<header className="board-doc__head">
				<h3>{document.title}</h3>
				{document.subtitle ? <p className="board-doc__subtitle">{document.subtitle}</p> : null}
				{updated ? <p className="board-doc__updated">{updated}</p> : null}
			</header>
			{document.sections.map((section, index) => (
				// Sections have no identity of their own; a reloaded document replaces them all.
				// biome-ignore lint/suspicious/noArrayIndexKey: see above.
				<section key={index} className="board-doc__section" data-kind={section.kind}>
					{section.title ? <h4>{section.title}</h4> : null}
					<BoardSectionBody client={client} sessionId={sessionId} section={section} version={version} onOpen={onOpen} />
				</section>
			))}
		</article>
	);
}

function BoardSectionBody({
	client,
	sessionId,
	section,
	version,
	onOpen,
}: {
	client: Client;
	sessionId: string;
	section: BoardSection;
	version: number;
	onOpen: (word: string) => void;
}) {
	switch (section.kind) {
		case "status":
			return (
				<ul className="board-doc__status">
					{section.rows.map((row, index) => {
						const body = (
							<>
								<StatusMark tone={BOARD_STATE_TONES[row.state]} label={row.label} />
								<span className="sr-only">{BOARD_STATE_WORDS[row.state]}</span>
								{row.detail ? <small>{row.detail}</small> : null}
							</>
						);
						return (
							// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional within one document.
							<li key={index}>
								{row.open === undefined ? (
									<div className="board-doc__row">{body}</div>
								) : (
									<button
										type="button"
										className="board-doc__row board-doc__row--opens"
										onClick={() => onOpen(row.open as string)}
									>
										{body}
										<Icon name="chevronRight" />
									</button>
								)}
							</li>
						);
					})}
				</ul>
			);
		case "keyValue":
			return (
				<dl className="board-doc__pairs">
					{section.rows.map((row, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: keys may repeat within one section.
						<div key={index}>
							<dt>{row.key}</dt>
							<dd>{row.value}</dd>
						</div>
					))}
				</dl>
			);
		case "table": {
			const table = boardTableView(section);
			return (
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a wide table scrolls sideways, so keyboard users must reach it.
				<section className="board-doc__table" tabIndex={0} aria-label={section.title ?? "Table"}>
					<table>
						<thead>
							<tr>
								{table.columns.map((column, index) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: column names may repeat.
									<th key={index} scope="col" data-numeric={column.numeric || undefined}>
										{column.name}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{table.rows.map((row, index) => (
								<tr
									// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional within one document.
									key={index}
									data-highlighted={row.highlighted || undefined}
									aria-current={row.highlighted || undefined}
								>
									{row.cells.map((cell, column) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: cells are positional.
										<td key={column} data-numeric={table.columns[column]?.numeric || undefined}>
											{column === 0 && row.open !== undefined ? (
												<button type="button" className="board-doc__cell-open" onClick={() => onOpen(row.open as string)}>
													{cell}
													<Icon name="chevronRight" />
												</button>
											) : (
												cell
											)}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</section>
			);
		}
		case "image":
			return (
				<BoardPicture
					client={client}
					sessionId={sessionId}
					path={section.path}
					output={section.output}
					alt={section.alt}
					version={version}
				/>
			);
		case "text":
			return <p className="board-doc__text">{section.text}</p>;
	}
}

function DatasetPreviewTable({
	client,
	sessionId,
	index,
	version,
}: {
	client: Client;
	sessionId: string;
	index: number;
	version: number;
}) {
	const preview = useQuery({
		meta: { errorSurface: "inline" },
		queryKey: ["session-board-dataset", sessionId, index, version],
		queryFn: () =>
			client.call(routes.sessionBoardDataset, { params: { id: sessionId, n: String(index) }, query: {}, body: {} }),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const data = preview.data;
	return (
		<section className="board-doc__section board-preview" aria-label="Preview">
			<h4>Preview</h4>
			{preview.isPending ? <p className="pane-empty">Reading the first rows…</p> : null}
			{preview.error ? (
				<p role="alert" className="pane-empty">
					{preview.error.message}
				</p>
			) : null}
			{data && data.status !== "table" ? <p className="pane-empty">{data.reason}</p> : null}
			{data?.status === "table" ? (
				<>
					<p className="board-preview__note">
						{data.sheet !== undefined ? `Sheet ${data.sheet}. ` : ""}
						{`First ${data.rows.length.toLocaleString("en-US")} ${data.rows.length === 1 ? "row" : "rows"}`}
						{data.rowsTotal !== undefined
							? ` of ${data.rowsExact ? "" : "at least "}${data.rowsTotal.toLocaleString("en-US")}`
							: data.more
								? " (more follow)"
								: ""}
						{data.hiddenColumns > 0 ? `, ${data.hiddenColumns} more columns not shown` : ""}
						{data.stale ? ". The file changed after it was profiled, so types and blanks may be out of date." : "."}
					</p>
					{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a wide table scrolls sideways, so keyboard users must reach it. */}
					<section className="board-doc__table" tabIndex={0} aria-label={`First rows of ${data.path}`}>
						<table>
							<thead>
								<tr>
									{data.columns.map((column, position) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: column names may repeat.
										<th key={position} scope="col">
											{column.name}
											{column.type !== undefined ? (
												<small>
													{column.type}
													{column.nulls !== undefined
														? ` · ${column.nulls.toLocaleString("en-US")} ${column.nulls === 1 ? "blank" : "blanks"}`
														: ""}
												</small>
											) : null}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{data.rows.map((row, position) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional.
									<tr key={position}>
										{row.map((cell, column) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: cells are positional.
											<td key={column} data-blank={cell === null || cell === "" || undefined}>
												{cell ?? ""}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
					</section>
				</>
			) : null}
		</section>
	);
}
