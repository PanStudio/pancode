// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import type { LiveElsewhere } from "../../contracts/sessions.js";
import type { AcpAttachJoinResult, AcpAttachUpdateNotification } from "../../contracts/wire.js";
import type { Client } from "../api/client.js";
import { formatTime } from "../api/clock.js";
import { Icon } from "../design/icons.js";
import { MarkdownContent } from "../render/Markdown.js";
import {
	applyLiveObserveReconnecting,
	applyLiveObserveSnapshot,
	applyLiveObserveUnavailable,
	applyLiveObserveUpdate,
	initialLiveObserveState,
	liveElsewhereLabel,
	observeBlockHeading,
	observePhaseLabel,
	takeOverExplanation,
} from "./live-elsewhere-model.js";
import "./live-elsewhere.css";

const OBSERVE_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 6_000, 8_000] as const;

function parseJson<T>(raw: string): T | null {
	try {
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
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
		let generation = 0;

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
		setObserve(initialLiveObserveState());

		const scheduleReconnect = (reason: string) => {
			if (cancelled) return;
			const delay = OBSERVE_RECONNECT_DELAYS_MS[attempt];
			if (delay === undefined) {
				setObserve((prev) => applyLiveObserveUnavailable(prev, reason));
				return;
			}
			attempt += 1;
			setObserve((prev) => applyLiveObserveReconnecting(prev, reason));
			clearTimer();
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				if (!cancelled) void connect();
			}, delay);
		};

		const connect = async () => {
			generation += 1;
			const myGen = generation;
			closeSource();
			let url: string;
			try {
				url = await client.observeSessionUrl(workspaceId, sessionId);
			} catch (error) {
				if (cancelled || myGen !== generation) return;
				const message = error instanceof Error ? error.message : "Could not open the live observer stream.";
				if (everLive) scheduleReconnect(message);
				else setObserve((prev) => applyLiveObserveUnavailable(prev, message));
				return;
			}
			if (cancelled || myGen !== generation) return;
			const next = new EventSource(url);
			source = next;
			next.addEventListener("attach.snapshot", (event) => {
				if (cancelled || myGen !== generation) return;
				const snapshot = parseJson<AcpAttachJoinResult>((event as MessageEvent<string>).data);
				if (!snapshot) return;
				everLive = true;
				attempt = 0;
				setObserve(() => applyLiveObserveSnapshot(snapshot));
			});
			next.addEventListener("attach.update", (event) => {
				if (cancelled || myGen !== generation) return;
				const update = parseJson<AcpAttachUpdateNotification>((event as MessageEvent<string>).data);
				if (!update) return;
				setObserve((prev) => applyLiveObserveUpdate(prev, update));
				if (update.event.type === "detached") {
					closeSource();
					if (!update.event.ownerStopped) scheduleReconnect(update.event.reason);
				}
			});
			next.addEventListener("attach.unavailable", (event) => {
				if (cancelled || myGen !== generation) return;
				const detail = parseJson<{ message?: string }>((event as MessageEvent<string>).data);
				closeSource();
				clearTimer();
				setObserve((prev) =>
					applyLiveObserveUnavailable(prev, detail?.message ?? "Live observation is unavailable for this session."),
				);
			});
			next.onerror = () => {
				if (cancelled || myGen !== generation) return;
				closeSource();
				if (everLive) scheduleReconnect("Connection lost; reconnecting…");
				else setObserve((prev) => applyLiveObserveUnavailable(prev, "Live observation is unavailable for this session."));
			};
		};

		void connect();
		return () => {
			cancelled = true;
			generation += 1;
			clearTimer();
			closeSource();
		};
	}, [client, workspaceId, sessionId]);

	const useSavedFallback =
		observe.connection === "unavailable" || (observe.connection === "ended" && observe.blocks.length === 0);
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
	const showingLive =
		observe.connection === "live" ||
		observe.connection === "reconnecting" ||
		(observe.connection === "ended" && observe.blocks.length > 0);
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
									{block.kind === "response" ? (
										<MarkdownContent source={block.text} complete />
									) : block.kind === "tool" ? (
										<pre className="live-elsewhere__pre">{block.args}</pre>
									) : block.kind === "result" ? (
										<pre className="live-elsewhere__pre">{block.text}</pre>
									) : (
										<p className="live-elsewhere__text">{block.text}</p>
									)}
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
