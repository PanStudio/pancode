// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import type { LiveElsewhere } from "../../contracts/sessions.js";
import type { AcpAttachBlock, AcpAttachJoinResult, AcpAttachUpdateNotification } from "../../contracts/wire.js";
import type { Client } from "../api/client.js";
import { formatTime } from "../api/clock.js";
import { Icon } from "../design/icons.js";
import { MarkdownContent } from "../render/Markdown.js";
import {
	applyLiveObserveSnapshot,
	applyLiveObserveStatus,
	applyLiveObserveUpdate,
	initialLiveObserveState,
	liveElsewhereLabel,
	nextObserveReconnectDelay,
	observeBlockHeading,
	observeDisplayState,
	observePhaseLabel,
	takeOverExplanation,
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
 * A live session another process holds open (#439). When that process admits attach observers,
 * this view subscribes read-only over the authenticated workspace observe stream for one snapshot
 * plus keyed live updates, replacing state on reconnect. When attach is unavailable it falls back
 * to the saved ledger history. Nothing is sent into the session until the operator takes it over.
 */
export function LiveElsewhereSession({
	client,
	sessionId,
	workspaceId,
	live,
	resuming,
	resumeError,
	onReleased,
	onRecheck,
}: {
	client: Client;
	sessionId: string;
	workspaceId: string;
	live: LiveElsewhere;
	resuming: boolean;
	resumeError: Error | null;
	onReleased: () => void;
	onRecheck: () => void;
}) {
	const params = { id: workspaceId, sessionId };
	const [observe, setObserve] = useState(initialLiveObserveState);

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
			onJson<AcpAttachJoinResult>("attach.snapshot", (snapshot) => {
				everLive = true;
				attempt = 0;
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
	const takeOver = useMutation({
		mutationFn: () => client.call(routes.takeOverSession, { params, query: {}, body: {} }),
		onSuccess: (result) => (result.released ? onReleased() : onRecheck()),
	});
	const label = liveElsewhereLabel(live, formatTime(live.since));
	const busy = takeOver.isPending || resuming;
	return (
		<div className="live-elsewhere">
			<div className="task-state live-elsewhere__banner" role="status">
				<Icon name="warn" />
				<h1>{label}</h1>
				<p>{takeOverExplanation(live)}</p>
				{showingLive ? (
					<p className="live-elsewhere__status">
						Read-only live view · {observePhaseLabel(observe.status?.phase)}
						{observe.connection === "reconnecting" ? " · Reconnecting…" : ""}
						{observe.connection === "ended" ? " · Owner stopped" : ""}
					</p>
				) : null}
				{observe.notice && observe.connection !== "live" ? <p className="live-elsewhere__note">{observe.notice}</p> : null}
				{takeOver.data && !takeOver.data.released ? <p>{takeOver.data.message}</p> : null}
				{takeOver.error ? <p role="alert">Could not take this session over. {takeOver.error.message}</p> : null}
				{resumeError ? <p role="alert">Could not resume this session. {resumeError.message}</p> : null}
				<div className="task-state__actions">
					<button type="button" className="primary" disabled={!live.canTakeOver || busy} onClick={() => takeOver.mutate()}>
						{takeOver.isPending ? "Taking over…" : resuming ? "Resuming…" : "Take over"}
					</button>
					<button type="button" disabled={busy} onClick={onRecheck}>
						Check again
					</button>
					<Link to="/">Back to a new session</Link>
				</div>
			</div>
			{showingLive ? (
				<section className="live-elsewhere__history" aria-label="Live read-only transcript">
					{observe.pendingApprovals.length > 0 || observe.pendingQuestions.length > 0 ? (
						<section className="live-elsewhere__pending" aria-label="Pending requests (read-only)">
							{observe.pendingApprovals.map((approval) => (
								<div key={approval.requestId} className="live-elsewhere__pending-card" role="status">
									<strong>
										Pending approval (read-only): {approval.tool} ({approval.actionClass})
									</strong>
									<p>{approval.reason}</p>
									{approval.target ? <p>Target: {approval.target}</p> : null}
								</div>
							))}
							{observe.pendingQuestions.map((round) => (
								<div key={round.requestId} className="live-elsewhere__pending-card" role="status">
									<strong>Pending question (read-only)</strong>
									{round.questions.map((item) => (
										<p key={`${round.requestId}:${item.header ?? ""}:${item.question}`}>{item.question}</p>
									))}
								</div>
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
			<form className="live-elsewhere__composer" aria-label="Message" onSubmit={(event) => event.preventDefault()}>
				<textarea disabled aria-label="Message" placeholder="Read-only live view. Take over to send a message." />
				<button type="submit" disabled>
					Send
				</button>
			</form>
		</div>
	);
}
