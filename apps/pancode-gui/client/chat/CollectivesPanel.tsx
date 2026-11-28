// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Read-only Collectives views (spec 8, 13 V3) rendered beside the session's live Agents graph
 * (`WorkerGraph.tsx`) and on the standalone `/fleet` inspection page (`pages/fleet.tsx`).
 */
import { useQuery } from "@tanstack/react-query";
import { memo, useId } from "react";
import type { CollectivesSnapshot, ScopedCollective } from "../../contracts/collectives.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";
import { emptyInput } from "../api/client.js";
import { formatTime } from "../api/clock.js";
import { PanelEmpty } from "../design/panel.js";
import { StatusMark } from "../design/status.js";
import {
	BOARD_UNTRUSTED_LABEL,
	memberCapabilitiesSummary,
	summarizeCollective,
	summarizeSnapshot,
	taskStateLabel,
	taskStateTone,
	UNENFORCED_ISOLATION_LABEL,
} from "./collectives-model.js";

function CollectiveCard({ item }: { item: ScopedCollective }) {
	const summary = summarizeCollective(item);
	return (
		<article className="trace-panel">
			<header>
				<h3>
					{summary.id} · {summary.formLabel}
				</h3>
				<StatusMark live={summary.status.live} tone={summary.status.tone} label={summary.status.label} />
			</header>
			<p className="panel-note">
				Ledger {summary.ledger} · Round {summary.round} · {summary.liveMembers}/{summary.totalMembers} live{" "}
				{summary.totalMembers === 1 ? "member" : "members"} · {summary.doneTasks}/{summary.totalTasks}{" "}
				{summary.totalTasks === 1 ? "task" : "tasks"} done · Rights: {summary.rightsLabels.join(", ")}
			</p>
			{summary.isolationWarning ? (
				<p className="panel-note" role="note">
					<strong>{UNENFORCED_ISOLATION_LABEL}</strong> · workspace isolation is not enforced for this collective.
				</p>
			) : null}
			{summary.inheritedFrom ? (
				<p className="panel-note">
					Inherited from parent ledger {summary.inheritedFrom}
					{summary.collectedBy ? ` · collected by ${summary.collectedBy}` : ""}
				</p>
			) : null}
			{summary.closeOutcome ? (
				<p className="panel-note">
					Closed: {summary.closeOutcome}
					{summary.told ? " · reported to main" : ""}
				</p>
			) : null}
			<details>
				<summary>
					Details · {summary.totalTasks} {summary.totalTasks === 1 ? "task" : "tasks"} · {summary.totalMembers}{" "}
					{summary.totalMembers === 1 ? "member" : "members"} · {summary.boardCounts.total} board{" "}
					{summary.boardCounts.total === 1 ? "post" : "posts"}
				</summary>
				<p className="panel-note">
					Origin: {item.policy.origin} · Opened {formatTime(item.opened)} · Limits: {item.policy.limits.workers} workers,{" "}
					{item.policy.limits.writers} writers
				</p>
				{item.tasks.length > 0 ? (
					<section>
						<h4>Tasks</h4>
						<ul>
							{item.tasks.map((task) => (
								<li key={task.id}>
									<strong>{task.id}</strong> (r{task.rev}) {task.def.title}{" "}
									<StatusMark tone={taskStateTone(task.state)} label={taskStateLabel(task.state)} />
									{task.skipped ? ` · skipped (${task.skipped})` : ""}
								</li>
							))}
						</ul>
					</section>
				) : null}
				{item.members.length > 0 ? (
					<section>
						<h4>Members</h4>
						<ul>
							{item.members.map((member) => {
								const caps = member.join ? memberCapabilitiesSummary(member.join.capabilities) : [];
								return (
									<li key={member.id}>
										<strong>{member.id}</strong>
										{member.join ? ` · ${member.join.role} (${member.join.agent}, ${member.join.route.model})` : ""}{" "}
										<StatusMark
											live={member.live}
											tone={member.live ? "running" : "neutral"}
											label={member.live ? "Live" : "Settled"}
										/>
										{caps.length > 0 ? ` · caps: ${caps.join(", ")}` : ""}
									</li>
								);
							})}
						</ul>
					</section>
				) : null}
				{item.attempts.length > 0 ? (
					<section>
						<h4>Attempts</h4>
						<ul>
							{item.attempts.map((attempt) => {
								const lifecycle = attempt.run ? item.runLifecycles?.[attempt.run] : undefined;
								return (
									<li key={attempt.id}>
										<strong>{attempt.id}</strong> · seat {attempt.member}
										{attempt.task ? ` · ${attempt.task}` : ""}
										{attempt.end ? ` · ${attempt.end.outcome}` : attempt.joined ? " · joined" : " · assigned"}
										{lifecycle ? ` · run ${lifecycle.phase}` : ""}
									</li>
								);
							})}
						</ul>
					</section>
				) : null}
				{item.barriers.length > 0 ? (
					<section>
						<h4>Round barriers</h4>
						<ul>
							{item.barriers.map((barrier) => (
								<li key={barrier.round}>
									Round {barrier.round} · {barrier.present.length} present
									{barrier.missing.length > 0 ? `, ${barrier.missing.length} missing` : ""}
								</li>
							))}
						</ul>
					</section>
				) : null}
				{summary.governanceCounts.verdicts +
					summary.governanceCounts.directives +
					summary.governanceCounts.grants +
					summary.governanceCounts.stops >
				0 ? (
					<section>
						<h4>Governance</h4>
						<p className="panel-note">
							{summary.governanceCounts.verdicts} verdicts · {summary.governanceCounts.directives} directives ·{" "}
							{summary.governanceCounts.grants} grants · {summary.governanceCounts.stops} stops
						</p>
						{item.verdicts.length > 0 ? (
							<ul>
								{item.verdicts.map((v) => (
									<li key={v.id}>
										Verdict {v.id} (cycle {v.cycle}): {v.outcome}
										{v.winner ? ` · winner ${v.winner}` : ""} — {v.decision}
									</li>
								))}
							</ul>
						) : null}
						{item.directives.length > 0 ? (
							<ul>
								{item.directives.map((d) => (
									<li key={d.id}>
										Directive {d.id} → {d.target} (#{d.sequence}, {d.bytes} B, {d.status})
									</li>
								))}
							</ul>
						) : null}
						{item.grants.length > 0 ? (
							<ul>
								{item.grants.map((g) => (
									<li key={g.entry}>
										Grant {g.member}: {g.tool} ({g.actionClass}) · {g.state}
									</li>
								))}
							</ul>
						) : null}
						{item.stops.length > 0 ? (
							<ul>
								{item.stops.map((s) => (
									<li key={s.id}>
										Stop {s.target}: {s.reason}
									</li>
								))}
							</ul>
						) : null}
					</section>
				) : null}
				{summary.boardCounts.total > 0 ? (
					<section aria-label={BOARD_UNTRUSTED_LABEL}>
						<h4>{BOARD_UNTRUSTED_LABEL}</h4>
						{item.board.claims.length > 0 ? (
							<ul>
								{item.board.claims.map((claim) => (
									<li key={claim.id}>
										Claim {claim.id} ({claim.active ? "active" : "released"}): {claim.intent} [{claim.scope.join(", ")}]
									</li>
								))}
							</ul>
						) : null}
						{item.board.findings.length > 0 ? (
							<ul>
								{item.board.findings.map((finding) => (
									<li key={finding.id}>
										Finding {finding.id}: {finding.claim}
										{finding.path ? ` (${finding.path}${finding.line ? `:${finding.line}` : ""})` : ""}
									</li>
								))}
							</ul>
						) : null}
						{item.board.reviews.length > 0 ? (
							<ul>
								{item.board.reviews.map((review) => (
									<li key={review.id}>
										Review {review.id} → {review.target}: {review.passed ? "passed" : "failed"} — {review.evidence}
									</li>
								))}
							</ul>
						) : null}
						{item.board.messages.length > 0 ? (
							<ul>
								{item.board.messages.map((message) => (
									<li key={message.id}>
										Message {message.id} ({message.author.member ?? message.author.principal}): {message.text}
									</li>
								))}
							</ul>
						) : null}
						{item.board.proposals.length > 0 ? (
							<ul>
								{item.board.proposals.map((proposal) => (
									<li key={proposal.id}>
										Proposal {proposal.id}: {proposal.tasks.map((t) => t.title).join("; ")}
									</li>
								))}
							</ul>
						) : null}
					</section>
				) : null}
			</details>
		</article>
	);
}

export function CollectivesList({
	collectives,
	damage,
	emptyMessage,
}: {
	collectives: readonly ScopedCollective[];
	damage?: readonly { ledger: string; reason: string }[];
	emptyMessage?: string;
}) {
	return (
		<>
			{damage && damage.length > 0 ? (
				<div role="status" className="panel-note">
					{damage.map((entry) => (
						<p key={entry.ledger}>
							Ledger {entry.ledger} reported damage: {entry.reason}
						</p>
					))}
				</div>
			) : null}
			{collectives.length === 0 ? (
				emptyMessage ? (
					<PanelEmpty>{emptyMessage}</PanelEmpty>
				) : null
			) : (
				<div className="inspection-inventory">
					{collectives.map((item) => (
						<CollectiveCard key={`${item.ledger}:${item.id}`} item={item} />
					))}
				</div>
			)}
		</>
	);
}

export const SessionCollectivesSection = memo(function SessionCollectivesSection({
	client,
	sessionId,
	enabled,
}: {
	client: Client;
	sessionId: string;
	enabled: boolean;
}) {
	const headingId = useId();
	const query = useQuery<CollectivesSnapshot>({
		meta: { errorSurface: "inline" },
		queryKey: ["session-collectives", sessionId],
		queryFn: () => client.call(routes.sessionCollectives, { ...emptyInput, params: { id: sessionId } }),
		enabled,
	});
	const summary = query.data ? summarizeSnapshot(query.data) : null;
	if (!enabled || (query.isPending && !summary)) return null;
	if (summary && summary.totalCount === 0 && summary.damageEntries.length === 0) return null;
	return (
		<section className="agents-section" aria-labelledby={headingId}>
			<h3 className="agents-eyebrow" id={headingId}>
				Collectives{summary ? ` (${summary.activeCount} active / ${summary.totalCount})` : ""}
			</h3>
			{query.error ? <p className="panel-note">Collectives view is currently unavailable.</p> : null}
			{summary && query.data ? (
				<CollectivesList collectives={query.data.collectives} damage={summary.damageEntries} />
			) : null}
		</section>
	);
});
