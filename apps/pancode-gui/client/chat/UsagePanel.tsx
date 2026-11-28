// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { memo, useId, useMemo, useRef, useState } from "react";
import type { AgentCapabilities } from "../../contracts/capabilities.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { LiveUsage } from "../../contracts/session-telemetry.js";
import type { Client } from "../api/client.js";
import { formatTime } from "../api/clock.js";
import { StatusMark } from "../design/status.js";
import { SessionDiagnostics } from "../pages/operator-metrics.js";
import { Explained } from "../telemetry/Explained.js";
import { COST_GROUP_OPTIONS, type CostGroupBy, projectCostGroups } from "../telemetry/session-journal-model.js";
import { useSessionUsage, useTelemetrySession } from "./session-telemetry.js";
import {
	quotaCards,
	quotaTone,
	usageCoverageNotes,
	usageReadable,
	usageRows,
	usageSummary,
} from "./session-usage-model.js";
import "./session-board.css";
import "./usage-panel.css";
import "./pane-inspection.css";

/**
 * The terminal's /usage for this conversation: what it spent, per provider and model, and what each
 * provider reports about its plan's windows. Read when opened and after each settled turn; a quota
 * read goes through the agent's cache, so opening this does not spend a provider call every time.
 */
export const UsagePanel = memo(function UsagePanel({
	client,
	sessionId,
	sessionOpen,
	capabilities,
	settledTurns,
	liveUsage,
}: {
	client: Client;
	sessionId: string;
	sessionOpen: boolean;
	capabilities: AgentCapabilities | undefined;
	settledTurns: number;
	liveUsage?: LiveUsage;
}) {
	const supported = usageReadable(capabilities);
	const id = useId();
	const refreshButton = useRef<HTMLButtonElement>(null);
	const [costOpen, setCostOpen] = useState(false);
	const [costBy, setCostBy] = useState<CostGroupBy>("model");
	// The header chips hold the same read, so opening this view costs no second request. The next settled turn
	// changes its key; the last answer stays on screen until the new one lands, so rows (and the focus a row
	// holds) do not vanish between the two reads.
	const usage = useSessionUsage(client, sessionId, settledTurns, sessionOpen && supported);
	// A closed task has no live usage read; the cold telemetry route folds its journal instead (#434).
	const cold = useTelemetrySession(client, sessionId, !sessionOpen);
	const costReport = useQuery({
		meta: { errorSurface: "inline" },
		queryKey: ["telemetry", sessionId, "cost", costBy],
		queryFn: ({ signal }) =>
			client.call(routes.telemetryCost, { params: { id: sessionId }, query: { by: costBy }, body: {} }, undefined, signal),
		enabled: costOpen,
		retry: false,
	});
	const costRows = useMemo(() => (costReport.data ? projectCostGroups(costReport.data) : []), [costReport.data]);
	const summary = usageSummary(sessionOpen, usage.data, liveUsage, cold.data);
	const quota = usage.data ? quotaCards(usage.data) : null;
	const refresh = () => {
		if (usage.isFetching) return;
		refreshButton.current?.focus();
		void usage.refetch();
	};
	return (
		<div className="pane-drill drill usage-panel">
			{sessionOpen && supported && (
				<div className="pane-inspection-toolbar">
					<p>Session accounting</p>
					<button ref={refreshButton} type="button" aria-disabled={usage.isFetching} onClick={refresh}>
						{usage.isFetching ? "Refreshing…" : "Refresh accounting"}
					</button>
				</div>
			)}
			{usage.isPlaceholderData && (
				<p className="drill__note" role="status">
					Showing the previous accounting while this turn's usage is read.
				</p>
			)}
			{!sessionOpen ? <p className="pane-empty">{summary.note}</p> : null}
			{sessionOpen && !supported ? (
				<p className="pane-empty">
					{capabilities?.telemetry
						? "This PanCode build does not report model details or provider quota for this session."
						: "PanCode does not report usage for this session."}
				</p>
			) : null}
			{usage.isPending && sessionOpen && supported ? <p className="pane-empty">Reading usage…</p> : null}
			{sessionOpen && usage.error ? (
				<p role="alert" className="pane-empty">
					{usage.error.message} {usage.data ? "Showing the last successful accounting. " : ""}
					<button type="button" disabled={usage.isFetching} onClick={refresh}>
						Retry usage
					</button>
				</p>
			) : null}
			{summary.totals.length > 0 ? (
				<section className="drill__section" aria-label="This conversation's spend">
					<dl className="usage-panel__stats">
						{summary.totals.map((figure) => (
							<div key={figure.label}>
								<dt>{figure.label}</dt>
								<dd>
									<Explained client={client} {...figure} />
								</dd>
							</div>
						))}
					</dl>
					{summary.coverage ? <p className="drill__note">{summary.coverage}</p> : null}
					{sessionOpen ? <p className="drill__note">{summary.note}</p> : null}
				</section>
			) : null}
			{summary.overhead ? (
				<section className="drill__section" aria-label="PanCode overhead">
					<dl className="usage-panel__stats">
						<div>
							<dt>PanCode overhead</dt>
							<dd>
								<Explained client={client} {...summary.overhead} />
							</dd>
						</div>
					</dl>
				</section>
			) : null}
			<SessionDiagnostics client={client} sessionId={sessionId} />
			{summary.details && usage.data ? (
				<>
					{usage.data.telemetry.cost.groups.length > 0 ? (
						<section className="drill__section" aria-labelledby={`${id}-models`}>
							<h3 id={`${id}-models`}>By model</h3>
							<ul className="drill__rows usage-panel__models" aria-label="Spend by provider and model">
								{usageRows(usage.data, "fields").map((row) => (
									<li key={row.key}>
										<span className="drill__main">
											<span className="usage-panel__route">{row.route}</span>
											<small className="drill__num">
												<Explained client={client} label={`Tokens, ${row.route}`} value={row.tokens} factRef={row.refs.tokens} />
											</small>
											{row.beside ? <small>Call details: {row.beside}</small> : null}
										</span>
										<span className="drill__num usage-panel__cost">
											<Explained client={client} label={`Cost, ${row.route}`} value={row.cost} factRef={row.refs.cost} />
										</span>
									</li>
								))}
							</ul>
							{usageCoverageNotes(usage.data).map((note) => (
								<p key={note} className="drill__note">
									{note}
								</p>
							))}
						</section>
					) : null}
					<details className="pane-inspection-disclosure">
						<summary id={`${id}-quota`}>
							Provider quota
							{quota?.status === "read" ? ` · ${quota.cards.length} ${quota.cards.length === 1 ? "plan" : "plans"}` : ""}
						</summary>

						{quota?.status === "read" && quota.cards.length === 0 ? (
							<p className="pane-empty">No provider with a readable plan is signed in.</p>
						) : null}
						{quota?.status === "read" && quota.cards.length > 0 ? (
							<ul className="usage-panel__quota">
								{quota.cards.map((card) => (
									<li key={card.key}>
										<p className="usage-panel__provider">
											<strong>{card.name}</strong>
											<StatusMark tone={card.tone} label={card.word} />
										</p>
										{card.note ? <small className="drill__note">{card.note}</small> : null}
										{card.message ? <small className="drill__note">{card.message}</small> : null}
										{card.credits ? <small className="drill__note">Credits: {card.credits}</small> : null}
										{card.windows.map((window) => (
											<div
												key={window.label}
												className="usage-panel__window"
												{...(window.share === null ? {} : { "data-tone": quotaTone(window.share) })}
											>
												<span className="usage-panel__label">{window.label}</span>
												<span className="drill__num usage-panel__used">{window.used}</span>
												{/* An unreported share draws no bar: an empty one would read as an unused window. */}
												{window.share === null ? null : (
													// biome-ignore lint/a11y/useSemanticElements: the native meter's chrome differs per browser and theme; the role keeps its value announced.
													<span
														className="usage-panel__bar"
														role="meter"
														aria-label={`${window.label} used`}
														aria-valuemin={0}
														aria-valuemax={100}
														aria-valuenow={Math.round(Math.min(100, Math.max(0, window.share)))}
														aria-valuetext={`${window.used} used`}
													>
														<span style={{ width: `${Math.min(100, Math.max(0, window.share))}%` }} />
													</span>
												)}
												<small>{window.resetsAt ? `Resets ${formatTime(window.resetsAt)}` : "Reset time not reported"}</small>
											</div>
										))}
									</li>
								))}
							</ul>
						) : null}
						<p className="drill__note">
							Each provider's report for the signed-in plan. It covers every tool using that plan, not only PanCode.
						</p>
					</details>
				</>
			) : null}
			<details className="pane-inspection-disclosure" onToggle={(event) => setCostOpen(event.currentTarget.open)}>
				<summary id={`${id}-cost`}>
					Cost breakdown
					{costReport.data ? ` · ${costReport.data.total.usd.display}` : ""}
				</summary>
				<div className="pane-inspection-filters">
					<label>
						Group by
						<select value={costBy} onChange={(event) => setCostBy(event.target.value as CostGroupBy)}>
							{COST_GROUP_OPTIONS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</label>
				</div>
				{costReport.isPending && costOpen ? <p className="pane-empty">Folding session cost…</p> : null}
				{costReport.error ? (
					<p role="alert" className="pane-empty">
						{costReport.error.message}{" "}
						<button type="button" disabled={costReport.isFetching} onClick={() => void costReport.refetch()}>
							Retry cost
						</button>
					</p>
				) : null}
				{costReport.data && costRows.length === 0 ? (
					<p className="pane-empty">No priced calls recorded in this session's journal yet.</p>
				) : null}
				{costRows.length > 0 ? (
					<ul className="drill__rows usage-panel__models" aria-label={`Spend grouped by ${costBy}`}>
						{costRows.map((row) => (
							<li key={row.key}>
								<span className="drill__main">
									<span className="usage-panel__route">{row.label}</span>
									<small className="drill__num">
										<Explained client={client} label={`Calls, ${row.label}`} {...row.calls} /> calls ·{" "}
										<Explained client={client} label={`Tokens, ${row.label}`} {...row.tokens} /> tokens
										{row.cacheShare ? (
											<>
												{" "}
												· cache <Explained client={client} label={`Cache share, ${row.label}`} {...row.cacheShare} />
											</>
										) : null}
									</small>
								</span>
								<span className="drill__num usage-panel__cost">
									<Explained client={client} label={`Cost, ${row.label}`} {...row.usd} />
								</span>
							</li>
						))}
					</ul>
				) : null}
			</details>
		</div>
	);
});
