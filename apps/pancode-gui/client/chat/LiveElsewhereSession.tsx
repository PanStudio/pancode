// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { WatchedSessionActionBody } from "../../contracts/control.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { LiveElsewhere } from "../../contracts/sessions.js";
import type {
	AcpAttachBlock,
	AcpAttachJoinResult,
	AcpAttachQuestion,
	AcpAttachUpdateNotification,
} from "../../contracts/wire.js";
import type { Client } from "../api/client.js";
import { formatClock, formatTime } from "../api/clock.js";
import { Icon } from "../design/icons.js";
import { RefreshButton } from "../design/RefreshButton.js";
import { MarkdownContent } from "../render/Markdown.js";
import {
	applyLiveObserveControlResult,
	applyLiveObserveSnapshot,
	applyLiveObserveStatus,
	applyLiveObserveUpdate,
	blankWatchedQuestionDrafts,
	initialLiveObserveState,
	liveElsewhereExplanation,
	liveElsewhereLabel,
	nextObserveReconnectDelay,
	observeBlockHeading,
	observeDisplayState,
	observePhaseLabel,
	resolveWatchedHandoverTarget,
	toggleWatchedQuestionOption,
	type WatchedControlCapabilities,
	type WatchedHandoverSelection,
	type WatchedQuestionDraft,
	watchedControlCapabilities,
	watchedQuestionSubmission,
} from "./live-elsewhere-model.js";
import "./live-elsewhere.css";

const UNAVAILABLE_MESSAGE = "Live observation is unavailable for this session.";

function parseJson<T>(raw: string): T | null {
	try {
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

function renderBlockBody(block: AcpAttachBlock) {
	if (block.kind === "response") return <MarkdownContent source={block.text} complete />;
	if (block.kind === "tool") return <pre className="live-elsewhere__pre">{block.args}</pre>;
	if (block.kind === "result") return <pre className="live-elsewhere__pre">{block.text}</pre>;
	return <p className="live-elsewhere__text">{block.text}</p>;
}

function WatchedQuestionCard({
	round,
	canAnswer,
	busy,
	drafts,
	onChange,
	onSubmit,
}: {
	round: AcpAttachQuestion;
	canAnswer: boolean;
	busy: boolean;
	drafts: readonly WatchedQuestionDraft[];
	onChange: (next: WatchedQuestionDraft[]) => void;
	onSubmit: (answers: Array<{ options?: string[]; text?: string }>) => void;
}) {
	const answers = watchedQuestionSubmission(round, drafts);
	const updateAt = (idx: number, next: WatchedQuestionDraft) =>
		onChange(drafts.map((item, at) => (at === idx ? next : item)));
	return (
		<div className="live-elsewhere__pending-card" role="status">
			<strong>Pending question{canAnswer ? "" : " (read-only)"}</strong>
			{round.questions.map((item, idx) => {
				const draft = drafts[idx] ?? { selected: [], text: "" };
				return (
					<div key={`${round.requestId}:${item.header ?? ""}:${item.question}`}>
						<p>{item.question}</p>
						{canAnswer ? (
							<>
								{item.options && item.options.length > 0 ? (
									<div className="task-state__actions">
										{item.options.map((opt) => {
											const picked = draft.selected.includes(opt.label);
											return (
												<button
													key={opt.label}
													type="button"
													aria-pressed={picked}
													className={picked ? "primary" : ""}
													disabled={busy}
													onClick={() => updateAt(idx, toggleWatchedQuestionOption(item, draft, opt.label))}
												>
													{opt.label}
												</button>
											);
										})}
									</div>
								) : null}
								{item.allowFreeText ? (
									<input
										type="text"
										aria-label={item.question}
										value={draft.text}
										disabled={busy}
										placeholder="Type your answer…"
										onChange={(event) => updateAt(idx, { ...draft, text: event.target.value })}
									/>
								) : null}
							</>
						) : null}
					</div>
				);
			})}
			{canAnswer ? (
				<div className="task-state__actions">
					<button
						type="button"
						className="primary"
						disabled={busy || answers === null}
						onClick={() => answers && onSubmit(answers)}
					>
						Submit answer
					</button>
				</div>
			) : null}
		</div>
	);
}

function WatchedControlActions({
	caps,
	subscriptionId,
	linkId,
	busy,
	chosenTarget,
	onPickTarget,
	onAction,
}: {
	caps: WatchedControlCapabilities;
	subscriptionId: string | null;
	linkId: string | null;
	busy: boolean;
	chosenTarget: ReturnType<typeof resolveWatchedHandoverTarget>;
	onPickTarget: (selection: WatchedHandoverSelection | null) => void;
	onAction: (body: WatchedSessionActionBody) => void;
}) {
	if (subscriptionId === null || linkId === null) return null;
	return (
		<>
			{caps.canReclaim ? (
				<button
					type="button"
					className="primary"
					disabled={busy}
					onClick={() => onAction({ subscriptionId, linkId, action: "reclaim" })}
				>
					Reclaim control
				</button>
			) : null}
			{caps.canHandover && caps.grantId !== null ? (
				<>
					<select
						aria-label="Hand over control to"
						value={chosenTarget?.linkId ?? ""}
						disabled={busy}
						onChange={(event) => {
							const targetLinkId = event.target.value;
							onPickTarget(
								targetLinkId && caps.grantId ? { subscriptionId, grantId: caps.grantId, linkId: targetLinkId } : null,
							);
						}}
					>
						<option value="">Select handover target…</option>
						{caps.targets.map((target) => (
							<option key={target.linkId} value={target.linkId}>
								{target.label?.trim() || target.surface}
							</option>
						))}
					</select>
					<button
						type="button"
						disabled={busy || chosenTarget === null}
						onClick={() => {
							if (chosenTarget && caps.grantId) {
								onAction({
									subscriptionId,
									linkId,
									action: "handover",
									targetLinkId: chosenTarget.linkId,
									grantId: caps.grantId,
								});
							}
						}}
					>
						Hand over
					</button>
				</>
			) : null}
		</>
	);
}

/**
 * A live session another process holds open. Subscribes over the authenticated workspace observe stream for
 * one snapshot plus keyed live updates, replacing state on reconnect. Forwards host-permitted control/input
 * actions over the same live subscription without terminating, force-releasing, or reopening the session.
 */
export function LiveElsewhereSession({
	client,
	sessionId,
	workspaceId,
	live,
	rechecking,
	locatedAt,
	locateFailed,
	onRecheck,
}: {
	client: Client;
	sessionId: string;
	workspaceId: string;
	live: LiveElsewhere;
	rechecking: boolean;
	locatedAt: number;
	locateFailed: boolean;
	onRecheck: () => void;
}) {
	const params = { id: workspaceId, sessionId };
	const [observe, setObserve] = useState(initialLiveObserveState);
	const [draftText, setDraftText] = useState("");
	const [handoverTarget, setHandoverTarget] = useState<WatchedHandoverSelection | null>(null);
	const [questionDrafts, setQuestionDrafts] = useState<Record<string, WatchedQuestionDraft[]>>({});
	const [actionError, setActionError] = useState<string | null>(null);
	const activeTarget = useRef({
		workspaceId,
		sessionId,
		subscriptionId: observe.subscriptionId,
		linkId: observe.linkId,
	});
	activeTarget.current = { workspaceId, sessionId, subscriptionId: observe.subscriptionId, linkId: observe.linkId };

	const isCurrentMutation = (sent: WatchedSessionActionBody, targetWorkspaceId: string, targetSessionId: string) => {
		const cur = activeTarget.current;
		return (
			cur.workspaceId === targetWorkspaceId &&
			cur.sessionId === targetSessionId &&
			cur.subscriptionId === sent.subscriptionId &&
			cur.linkId === sent.linkId
		);
	};

	const runAction = useMutation({
		mutationFn: (payload: {
			readonly workspaceId: string;
			readonly sessionId: string;
			readonly body: WatchedSessionActionBody;
		}) =>
			client.call(routes.observeSessionAction, {
				params: { id: payload.workspaceId, sessionId: payload.sessionId },
				query: {},
				body: payload.body,
			}),
		onSuccess: (result, payload) => {
			if (!isCurrentMutation(payload.body, payload.workspaceId, payload.sessionId)) return;
			setActionError(null);
			setObserve((prev) => applyLiveObserveControlResult(prev, result.control, result.subscriptionId, result.linkId));
			if (payload.body.action === "say") setDraftText("");
			if (payload.body.action === "handover") setHandoverTarget(null);
			if (payload.body.action === "reply") {
				const answeredId = payload.body.requestId;
				setQuestionDrafts((prev) => {
					const next = { ...prev };
					delete next[answeredId];
					return next;
				});
			}
		},
		onError: (error, payload) => {
			if (!isCurrentMutation(payload.body, payload.workspaceId, payload.sessionId)) return;
			setActionError(error instanceof Error ? error.message : String(error));
		},
	});
	const sendAction = (body: WatchedSessionActionBody) => runAction.mutate({ workspaceId, sessionId, body });

	useEffect(() => {
		let cancelled = false;
		let source: EventSource | null = null;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let attempt = 0;
		let everLive = false;

		const clearTimer = () => {
			if (reconnectTimer !== null) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
		};
		const closeSource = () => {
			source?.close();
			source = null;
		};
		const failOrRetry = (reason: string) => {
			if (cancelled) return;
			const delay = everLive ? nextObserveReconnectDelay(attempt) : undefined;
			if (delay === undefined) {
				setObserve((prev) => applyLiveObserveStatus(prev, "unavailable", reason));
				return;
			}
			attempt += 1;
			setObserve((prev) => applyLiveObserveStatus(prev, "reconnecting", reason));
			clearTimer();
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				if (!cancelled) void connect();
			}, delay);
		};
		const connect = async () => {
			closeSource();
			let url: string;
			try {
				url = await client.observeSessionUrl(workspaceId, sessionId);
			} catch (error) {
				failOrRetry(error instanceof Error ? error.message : "Could not open the live observer stream.");
				return;
			}
			if (cancelled) return;
			const next = new EventSource(url);
			source = next;
			const onJson = <T,>(type: string, handle: (value: T) => void) => {
				next.addEventListener(type, (event) => {
					if (cancelled || source !== next) return;
					const parsed = parseJson<T>((event as MessageEvent<string>).data);
					if (parsed !== null) handle(parsed);
				});
			};
			onJson<AcpAttachJoinResult & { readonly subscriptionId?: string }>("attach.snapshot", (snapshot) => {
				everLive = true;
				attempt = 0;
				setActionError(null);
				setHandoverTarget(null);
				setQuestionDrafts({});
				setObserve(() => applyLiveObserveSnapshot(snapshot, Date.now()));
			});
			onJson<AcpAttachUpdateNotification>("attach.update", (update) => {
				setObserve((prev) => applyLiveObserveUpdate(prev, update, Date.now()));
				if (update.event.type === "detached") {
					closeSource();
					if (!update.event.ownerStopped) failOrRetry(update.event.reason);
				}
			});
			onJson<{ message?: string }>("attach.unavailable", (detail) => {
				closeSource();
				clearTimer();
				setObserve((prev) => applyLiveObserveStatus(prev, "unavailable", detail.message ?? UNAVAILABLE_MESSAGE));
			});
			next.onerror = () => {
				if (cancelled || source !== next) return;
				closeSource();
				failOrRetry(everLive ? "Connection lost; reconnecting…" : UNAVAILABLE_MESSAGE);
			};
		};

		setObserve(initialLiveObserveState());
		setDraftText("");
		setHandoverTarget(null);
		setQuestionDrafts({});
		setActionError(null);
		void connect();
		return () => {
			cancelled = true;
			clearTimer();
			closeSource();
		};
	}, [client, workspaceId, sessionId]);

	const { showingLive, useSavedFallback } = observeDisplayState(observe);
	const transcript = useQuery({
		queryKey: ["stored-transcript", workspaceId, sessionId],
		queryFn: () => client.call(routes.storedTranscript, { params, query: {}, body: {} }),
		enabled: useSavedFallback,
		refetchInterval: useSavedFallback ? 5_000 : false,
		retry: false,
		meta: { errorSurface: "inline" },
	});
	const caps = watchedControlCapabilities(observe);
	const chosenHandoverTarget = resolveWatchedHandoverTarget(handoverTarget, observe, caps);
	useEffect(() => {
		if (handoverTarget !== null && chosenHandoverTarget === null) setHandoverTarget(null);
	}, [handoverTarget, chosenHandoverTarget]);
	const boundSubId = observe.subscriptionId;
	const boundLinkId = observe.linkId;
	const label = liveElsewhereLabel(live, formatTime(live.since));
	return (
		<div className="live-elsewhere">
			<div className="task-state live-elsewhere__banner" role="status">
				<Icon name="warn" />
				<h1>{label}</h1>
				<p>{liveElsewhereExplanation(live, showingLive)}</p>
				{showingLive ? (
					<p className="live-elsewhere__status">
						{caps.holdsInput ? "Live control" : "Read-only live"} · <code>{sessionId}</code>
						{observe.owner ? ` · ${observe.owner.surface} ${observe.owner.pid}@${observe.owner.host}` : ""}
						{observe.control?.holder ? ` · ${observe.control.holder.label ?? observe.control.holder.surface}` : ""} ·{" "}
						{observePhaseLabel(observe.status?.phase)}
						{observe.connection === "reconnecting" ? " · Reconnecting…" : ""}
						{observe.connection === "ended" ? " · Owner stopped" : ""}
						{observe.updatedAt > 0 ? (
							<>
								{" · "}
								<time title={formatTime(new Date(observe.updatedAt).toISOString())}>
									Updated {formatClock(new Date(observe.updatedAt).toISOString())}
								</time>
							</>
						) : null}
					</p>
				) : null}
				{observe.notice && observe.connection !== "live" ? <p className="live-elsewhere__note">{observe.notice}</p> : null}
				{actionError ? (
					<p className="live-elsewhere__note" role="alert">
						{actionError}
					</p>
				) : null}
				<div className="task-state__actions">
					<WatchedControlActions
						caps={caps}
						subscriptionId={boundSubId}
						linkId={boundLinkId}
						busy={runAction.isPending}
						chosenTarget={chosenHandoverTarget}
						onPickTarget={setHandoverTarget}
						onAction={sendAction}
					/>
					<RefreshButton
						fetching={rechecking}
						updatedAt={locatedAt}
						failed={locateFailed}
						onRefresh={onRecheck}
						label="Check session status"
					/>
					<Link to="/">Back to a new session</Link>
				</div>
			</div>
			{showingLive ? (
				<section
					className="live-elsewhere__history"
					aria-label={caps.holdsInput ? "Live transcript" : "Live read-only transcript"}
				>
					{observe.pendingApprovals.length > 0 || observe.pendingQuestions.length > 0 ? (
						<section
							className="live-elsewhere__pending"
							aria-label={caps.canApprove || caps.canAnswerQuestion ? "Pending requests" : "Pending requests (read-only)"}
						>
							{observe.pendingApprovals.map((approval) => (
								<div key={approval.requestId} className="live-elsewhere__pending-card" role="status">
									<strong>
										Pending approval{caps.canApprove ? "" : " (read-only)"}: {approval.tool} ({approval.actionClass})
									</strong>
									<p>{approval.reason}</p>
									{approval.target ? <p>Target: {approval.target}</p> : null}
									{caps.canApprove && caps.grantId !== null && boundSubId !== null && boundLinkId !== null ? (
										<div className="task-state__actions">
											<button
												type="button"
												className="primary"
												disabled={runAction.isPending}
												onClick={() =>
													caps.grantId &&
													sendAction({
														subscriptionId: boundSubId,
														linkId: boundLinkId,
														action: "approve",
														requestId: approval.requestId,
														grantId: caps.grantId,
													})
												}
											>
												Approve
											</button>
											<button
												type="button"
												disabled={runAction.isPending}
												onClick={() =>
													caps.grantId &&
													sendAction({
														subscriptionId: boundSubId,
														linkId: boundLinkId,
														action: "deny",
														requestId: approval.requestId,
														grantId: caps.grantId,
													})
												}
											>
												Deny
											</button>
										</div>
									) : null}
								</div>
							))}
							{observe.pendingQuestions.map((round) => (
								<WatchedQuestionCard
									key={round.requestId}
									round={round}
									canAnswer={caps.canAnswerQuestion && caps.grantId !== null && boundSubId !== null && boundLinkId !== null}
									busy={runAction.isPending}
									drafts={questionDrafts[round.requestId] ?? blankWatchedQuestionDrafts(round)}
									onChange={(next) => setQuestionDrafts((prev) => ({ ...prev, [round.requestId]: next }))}
									onSubmit={(answers) => {
										if (!boundSubId || !boundLinkId || !caps.grantId) return;
										sendAction({
											subscriptionId: boundSubId,
											linkId: boundLinkId,
											action: "reply",
											requestId: round.requestId,
											answers,
											grantId: caps.grantId,
										});
									}}
								/>
							))}
						</section>
					) : null}
					{observe.omitted > 0 ? <p className="live-elsewhere__note">{observe.omitted} earlier blocks not shown.</p> : null}
					{observe.blocks.length === 0 ? (
						<p className="live-elsewhere__note">No messages in this live session yet.</p>
					) : (
						<div className="live-elsewhere__blocks">
							{observe.blocks.map(({ key, block }) => (
								<article key={key} className={`live-elsewhere__block live-elsewhere__block--${block.kind}`}>
									<header className="live-elsewhere__block-heading">{observeBlockHeading(block)}</header>
									{renderBlockBody(block)}
								</article>
							))}
						</div>
					)}
				</section>
			) : observe.connection === "connecting" ? (
				<section className="live-elsewhere__history" aria-label="Live session">
					<p role="status">Connecting to live session…</p>
				</section>
			) : (
				<section className="live-elsewhere__history" aria-label="Saved history">
					<div className="live-elsewhere__history-bar">
						<RefreshButton
							fetching={transcript.isFetching}
							updatedAt={transcript.dataUpdatedAt}
							failed={transcript.isError}
							onRefresh={() => void transcript.refetch()}
							label="Refresh saved history"
						/>
					</div>
					{transcript.data ? (
						<>
							{transcript.error ? (
								<p className="live-elsewhere__note" role="alert">
									Could not refresh the saved history. {transcript.error.message} Showing the last loaded transcript.
								</p>
							) : null}
							{transcript.data.truncated ? (
								<p className="live-elsewhere__note">Showing the latest part of a long history.</p>
							) : null}
							<MarkdownContent source={transcript.data.markdown} complete />
						</>
					) : transcript.error ? (
						<p role="alert">The saved history could not be read. {transcript.error.message}</p>
					) : (
						<p role="status">Reading the saved history…</p>
					)}
				</section>
			)}
			<form
				className="live-elsewhere__composer"
				aria-label="Message"
				onSubmit={(event) => {
					event.preventDefault();
					const text = draftText.trim();
					if (!caps.canInput || !caps.grantId || !boundSubId || !boundLinkId || !text || runAction.isPending) return;
					sendAction({ subscriptionId: boundSubId, linkId: boundLinkId, action: "say", text, grantId: caps.grantId });
				}}
			>
				<textarea
					disabled={!caps.canInput || runAction.isPending}
					aria-label="Message"
					value={draftText}
					onChange={(event) => setDraftText(event.target.value)}
					placeholder={
						caps.canInput ? "Send a message to this live session…" : "Read-only view. Another process holds this session."
					}
				/>
				<button type="submit" disabled={!caps.canInput || !draftText.trim() || runAction.isPending}>
					Send
				</button>
				{caps.canInterrupt && caps.grantId !== null && boundSubId !== null && boundLinkId !== null ? (
					<button
						type="button"
						disabled={runAction.isPending}
						onClick={() =>
							caps.grantId &&
							sendAction({ subscriptionId: boundSubId, linkId: boundLinkId, action: "interrupt", grantId: caps.grantId })
						}
					>
						Interrupt
					</button>
				) : null}
			</form>
		</div>
	);
}
