// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { WatchedSessionActionBody } from "../../contracts/control.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { LiveElsewhere } from "../../contracts/sessions.js";
import type { AcpAttachBlock, AcpAttachJoinResult, AcpAttachUpdateNotification } from "../../contracts/wire.js";
import type { Client } from "../api/client.js";
import { formatTime } from "../api/clock.js";
import { Icon } from "../design/icons.js";
import { MarkdownContent } from "../render/Markdown.js";
import {
	applyLiveObserveControlResult,
	applyLiveObserveSnapshot,
	applyLiveObserveStatus,
	applyLiveObserveUpdate,
	initialLiveObserveState,
	liveElsewhereExplanation,
	liveElsewhereLabel,
	nextObserveReconnectDelay,
	observeBlockHeading,
	observeDisplayState,
	observePhaseLabel,
	watchedControlCapabilities,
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

/**
 * A live session another process holds open. When that process admits attach observers,
 * this view subscribes read-only over the authenticated workspace observe stream for one snapshot
 * plus keyed live updates, replacing state on reconnect. When attach is unavailable it shows
 * the saved ledger history. It never terminates, force-releases, or reopens the session.
 */
export function LiveElsewhereSession({
	client,
	sessionId,
	workspaceId,
	live,
	onRecheck,
}: {
	client: Client;
	sessionId: string;
	workspaceId: string;
	live: LiveElsewhere;
	onRecheck: () => void;
}) {
	const params = { id: workspaceId, sessionId };
	const [observe, setObserve] = useState(initialLiveObserveState);
	const [draftText, setDraftText] = useState("");
	const [handoverTarget, setHandoverTarget] = useState<{
		readonly subscriptionId: string;
		readonly grantId: string;
		readonly linkId: string;
	} | null>(null);
	const [questionDrafts, setQuestionDrafts] = useState<Record<string, string[]>>({});
	const [actionError, setActionError] = useState<string | null>(null);

	const runAction = useMutation({
		mutationFn: (body: WatchedSessionActionBody) =>
			client.call(routes.observeSessionAction, { params, query: {}, body }),
		onSuccess: (result, sent) => {
			setActionError(null);
			setObserve((prev) => applyLiveObserveControlResult(prev, result.control, result.subscriptionId, result.linkId));
			if (sent.action === "say") setDraftText("");
			if (sent.action === "handover") setHandoverTarget(null);
			if (sent.action === "reply") {
				setQuestionDrafts((prev) => {
					const next = { ...prev };
					delete next[sent.requestId];
					return next;
				});
			}
		},
		onError: (error) => {
			setActionError(error instanceof Error ? error.message : String(error));
		},
	});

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
				setObserve(() => applyLiveObserveSnapshot(snapshot));
			});
			onJson<AcpAttachUpdateNotification>("attach.update", (update) => {
				setObserve((prev) => applyLiveObserveUpdate(prev, update));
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
		retry: false,
		meta: { errorSurface: "inline" },
	});
	const caps = watchedControlCapabilities(observe);
	const chosenHandoverTarget =
		handoverTarget !== null &&
		observe.subscriptionId !== null &&
		caps.grantId !== null &&
		handoverTarget.subscriptionId === observe.subscriptionId &&
		handoverTarget.grantId === caps.grantId
			? (caps.targets.find((target) => target.linkId === handoverTarget.linkId) ?? null)
			: null;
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
					</p>
				) : null}
				{observe.notice && observe.connection !== "live" ? <p className="live-elsewhere__note">{observe.notice}</p> : null}
				{actionError ? (
					<p className="live-elsewhere__note" role="alert">
						{actionError}
					</p>
				) : null}
				<div className="task-state__actions">
					{caps.canReclaim && observe.subscriptionId !== null ? (
						<button
							type="button"
							className="primary"
							disabled={runAction.isPending}
							onClick={() => {
								if (!observe.subscriptionId) return;
								runAction.mutate({
									subscriptionId: observe.subscriptionId,
									linkId: observe.linkId,
									action: "reclaim",
								});
							}}
						>
							Reclaim control
						</button>
					) : null}
					{caps.canRescueHeadless && observe.subscriptionId !== null ? (
						<button
							type="button"
							className="primary"
							disabled={runAction.isPending}
							onClick={() => {
								if (!observe.subscriptionId) return;
								runAction.mutate({
									subscriptionId: observe.subscriptionId,
									linkId: observe.linkId,
									action: "rescue",
								});
							}}
						>
							Rescue headless run
						</button>
					) : null}
					{caps.canHandover && caps.grantId !== null && observe.subscriptionId !== null ? (
						<>
							<select
								aria-label="Hand over control to"
								value={chosenHandoverTarget?.linkId ?? ""}
								disabled={runAction.isPending}
								onChange={(event) => {
									const linkId = event.target.value;
									if (!linkId || !observe.subscriptionId || !caps.grantId) {
										setHandoverTarget(null);
										return;
									}
									setHandoverTarget({
										subscriptionId: observe.subscriptionId,
										grantId: caps.grantId,
										linkId,
									});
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
								disabled={runAction.isPending || chosenHandoverTarget === null}
								onClick={() => {
									if (!observe.subscriptionId || !caps.grantId || !chosenHandoverTarget) return;
									runAction.mutate({
										subscriptionId: observe.subscriptionId,
										linkId: observe.linkId,
										action: "handover",
										targetLinkId: chosenHandoverTarget.linkId,
										grantId: caps.grantId,
									});
								}}
							>
								Hand over
							</button>
						</>
					) : null}
					<button type="button" className="primary" onClick={onRecheck}>
						Check again
					</button>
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
									{caps.canApprove && caps.grantId !== null && observe.subscriptionId !== null ? (
										<div className="task-state__actions">
											<button
												type="button"
												className="primary"
												disabled={runAction.isPending}
												onClick={() => {
													if (!observe.subscriptionId || !caps.grantId) return;
													runAction.mutate({
														subscriptionId: observe.subscriptionId,
														linkId: observe.linkId,
														action: "approve",
														requestId: approval.requestId,
														grantId: caps.grantId,
													});
												}}
											>
												Approve
											</button>
											<button
												type="button"
												disabled={runAction.isPending}
												onClick={() => {
													if (!observe.subscriptionId || !caps.grantId) return;
													runAction.mutate({
														subscriptionId: observe.subscriptionId,
														linkId: observe.linkId,
														action: "deny",
														requestId: approval.requestId,
														grantId: caps.grantId,
													});
												}}
											>
												Deny
											</button>
										</div>
									) : null}
								</div>
							))}
							{observe.pendingQuestions.map((round) => {
								const values = questionDrafts[round.requestId] ?? round.questions.map(() => "");
								const ready =
									round.questions.length > 0 && round.questions.every((_, idx) => (values[idx] ?? "").trim().length > 0);
								return (
									<div key={round.requestId} className="live-elsewhere__pending-card" role="status">
										<strong>Pending question{caps.canAnswerQuestion ? "" : " (read-only)"}</strong>
										{round.questions.map((item, idx) => (
											<div key={`${round.requestId}:${item.header ?? ""}:${item.question}`}>
												<p>{item.question}</p>
												{caps.canAnswerQuestion ? (
													item.options && item.options.length > 0 && !item.allowFreeText ? (
														<select
															aria-label={item.question}
															value={values[idx] ?? ""}
															disabled={runAction.isPending}
															onChange={(event) => {
																const next = [...values];
																next[idx] = event.target.value;
																setQuestionDrafts((prev) => ({ ...prev, [round.requestId]: next }));
															}}
														>
															<option value="">Choose an answer…</option>
															{item.options.map((opt) => (
																<option key={opt.label} value={opt.label}>
																	{opt.label}
																</option>
															))}
														</select>
													) : (
														<input
															type="text"
															aria-label={item.question}
															value={values[idx] ?? ""}
															disabled={runAction.isPending}
															placeholder={
																item.options && item.options.length > 0
																	? `Options: ${item.options.map((opt) => opt.label).join(", ")}`
																	: "Type your answer…"
															}
															onChange={(event) => {
																const next = [...values];
																next[idx] = event.target.value;
																setQuestionDrafts((prev) => ({ ...prev, [round.requestId]: next }));
															}}
														/>
													)
												) : null}
											</div>
										))}
										{caps.canAnswerQuestion && caps.grantId !== null && observe.subscriptionId !== null ? (
											<div className="task-state__actions">
												<button
													type="button"
													className="primary"
													disabled={runAction.isPending || !ready}
													onClick={() => {
														if (!observe.subscriptionId || !caps.grantId || !ready) return;
														const answers = round.questions.map((item, idx) => {
															const raw = (values[idx] ?? "").trim();
															const matched = item.options?.find((opt) => opt.label === raw);
															return matched ? { options: [matched.label] } : { text: raw };
														});
														runAction.mutate({
															subscriptionId: observe.subscriptionId,
															linkId: observe.linkId,
															action: "reply",
															requestId: round.requestId,
															answers,
															grantId: caps.grantId,
														});
													}}
												>
													Submit answer
												</button>
											</div>
										) : null}
									</div>
								);
							})}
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
					{transcript.data ? (
						<>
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
					if (!caps.canInput || !caps.grantId || !observe.subscriptionId || !text || runAction.isPending) return;
					runAction.mutate({
						subscriptionId: observe.subscriptionId,
						linkId: observe.linkId,
						action: "say",
						text,
						grantId: caps.grantId,
					});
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
				{caps.canInterrupt && caps.grantId !== null && observe.subscriptionId !== null ? (
					<button
						type="button"
						disabled={runAction.isPending}
						onClick={() => {
							if (!observe.subscriptionId || !caps.grantId) return;
							runAction.mutate({
								subscriptionId: observe.subscriptionId,
								linkId: observe.linkId,
								action: "interrupt",
								grantId: caps.grantId,
							});
						}}
					>
						Interrupt
					</button>
				) : null}
			</form>
		</div>
	);
}
