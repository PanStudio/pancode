// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentCapabilities } from "../../contracts/capabilities.js";
import type { InterviewRound, InterviewSubmission } from "../../contracts/interviews.js";
import { routes } from "../../contracts/runtime-routes.js";
import { type Client, problemCode } from "../api/client.js";
import { INTERVIEW_DRAFT_PREFIX } from "../api/storage-keys.js";
import { Icon } from "../design/icons.js";
import { useModalDialog } from "../interaction/use-focus-trap.js";
import { useShortcut, useShortcutLayer } from "../interaction/use-shortcut.js";
import { MarkdownContent } from "../render/Markdown.js";
import { ControlTransferControls, useSessionControl } from "./ControlBanner.js";
import { type ControlState, interviewAccess } from "./control-model.js";
import {
	answerReady,
	blankInterview,
	type InterviewDraft,
	interviewNext,
	interviewSubmission,
	restoredAnswers,
	selectInterviewChoice,
} from "./interview-model.js";
import { ConversationBanner } from "./SessionStates.js";
import "./interview.css";

function savedAnswers(round: InterviewRound): InterviewDraft[] {
	try {
		return restoredAnswers(round.questions, sessionStorage.getItem(`${INTERVIEW_DRAFT_PREFIX}${round.id}`));
	} catch {
		/* A draft in this tab still works without storage. */
	}
	return blankInterview(round.questions);
}

/**
 * The dialog's title block. An operator_only round says so, since the runtime
 * waits for this person's own choice and nothing answers it in their place.
 */
export function InterviewHeading({ round, titleId }: { round: InterviewRound; titleId: string }) {
	return (
		<div>
			<p className="eyebrow">PanCode needs your input</p>
			<h2 id={titleId}>
				Shape the next step<span className="period">.</span>
			</h2>
			{round.operatorOnly ? (
				<p className="interview-dialog__operator-only">
					<Icon name="warn" />
					Operator only: only you can answer this. No agent or policy decides it for you.
				</p>
			) : null}
		</div>
	);
}

/** One answered question on the review page; its question reads as it did when it was asked. */
export function ReviewedAnswer({
	question,
	at,
	answer,
	busy,
	onEdit,
}: {
	question: InterviewRound["questions"][number];
	at: number;
	answer: InterviewDraft | undefined;
	busy: boolean;
	onEdit: () => void;
}) {
	return (
		<article>
			<div>
				<h4>{question.header || `Question ${at + 1}`}</h4>
				<button type="button" disabled={busy} onClick={onEdit}>
					Edit
				</button>
			</div>
			<MarkdownContent source={question.question} complete deferDiagrams />
			{answer?.selected.map((choice) => (
				<span className="interview-dialog__chosen" key={choice}>
					{question.options?.[choice]?.label}
				</span>
			))}
			{answer?.text.trim() ? <blockquote>{answer.text}</blockquote> : null}
		</article>
	);
}

function InterviewDialog({
	client,
	sessionId,
	round,
	controlState,
	transfer,
	resume,
	onDismiss,
}: {
	client: Client;
	sessionId: string;
	round: InterviewRound;
	controlState: ControlState;
	transfer: ReturnType<typeof useSessionControl>["transfer"];
	resume: RefObject<HTMLButtonElement | null>;
	onDismiss: () => void;
}) {
	const queries = useQueryClient();
	const [answers, setAnswers] = useState(() => savedAnswers(round));
	const [index, setIndex] = useState(0);
	const [review, setReview] = useState(false);
	const [cancelRequested, setCancelRequested] = useState(false);
	const dialog = useRef<HTMLDialogElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const stepsNav = useRef<HTMLElement>(null);
	const submitting = useRef(false);
	const submitted = useRef<{ body: string; key: string; grantId: string | null } | null>(null);
	const title = useId();
	const field = useId();
	useShortcutLayer("interview", true);
	useModalDialog(dialog, resume);
	// A newly displayed question or confirmation receives a readable focus target.
	// biome-ignore lint/correctness/useExhaustiveDependencies: these state changes replace the visible heading.
	useEffect(() => {
		heading.current?.focus();
		stepsNav.current
			?.querySelector<HTMLElement>('[aria-current="step"]')
			?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [index, review, cancelRequested]);
	useEffect(() => {
		try {
			sessionStorage.setItem(`${INTERVIEW_DRAFT_PREFIX}${round.id}`, JSON.stringify(answers));
		} catch {
			/* The form keeps its draft. */
		}
	}, [answers, round.id]);
	const completed = round.questions.filter((question, index) => answerReady(question, answers[index])).length;
	const submission = interviewSubmission(round.questions, answers);
	const send = useMutation({
		mutationFn: ({ body, key, grantId }: { body: InterviewSubmission; key: string; grantId: string | null }) =>
			client.call(
				routes.answerInterview,
				{ params: { id: sessionId, roundId: round.id }, query: {}, body },
				key,
				undefined,
				undefined,
				grantId,
			),
		onSuccess: () => {
			try {
				sessionStorage.removeItem(`${INTERVIEW_DRAFT_PREFIX}${round.id}`);
			} catch {
				/* No stored draft. */
			}
			queries.setQueryData<InterviewRound | null>(["session-interview", sessionId], (current) =>
				current?.id === round.id ? null : current,
			);
			void queries.invalidateQueries({ queryKey: ["session-interview", sessionId] });
			void queries.invalidateQueries({ queryKey: ["session", sessionId] });
		},
		onError: (error) => {
			if (problemCode(error) === "conflict") {
				// A refused/stale host decision leaves the round pending; clear pinned key+grant so a fresh gesture can retry.
				submitted.current = null;
				void queries.invalidateQueries({ queryKey: ["session-interview", sessionId] });
				void queries.invalidateQueries({ queryKey: ["session-control", sessionId] });
			}
		},
		onSettled: () => {
			submitting.current = false;
		},
	});
	const submit = (body: InterviewSubmission) => {
		if (submitting.current) return;
		// Capture the specific grant synchronously at the decision gesture and pin it alongside the idempotency key.
		const capturedGrant = controlState.kind === "yours" ? controlState.grantId : null;
		const encoded = JSON.stringify(body);
		if (submitted.current?.body !== encoded) {
			submitted.current = { body: encoded, key: crypto.randomUUID(), grantId: capturedGrant };
		}
		const pinned = submitted.current;
		submitting.current = true;
		send.mutate({ body, key: pinned.key, grantId: pinned.grantId });
	};
	useShortcut("interviewSubmit", () => {
		if (review && submission && !cancelRequested) submit(submission);
	});
	const move = (next: number) => {
		setIndex(next);
		setReview(false);
		setCancelRequested(false);
	};
	const question = round.questions[index];
	const answer = answers[index];
	if (!question || !answer) return null;
	const nextStep = interviewNext(round.questions, answers, index);
	const edit = (next: InterviewDraft) =>
		setAnswers((previous) => previous.map((answer, at) => (at === index ? next : answer)));
	return createPortal(
		<dialog
			ref={dialog}
			className="interview-dialog"
			aria-labelledby={title}
			onCancel={(event) => {
				event.preventDefault();
				// Escape minimizes the modal without resolving or cancelling the pending round.
				onDismiss();
			}}
		>
			<header className="interview-dialog__header">
				<InterviewHeading round={round} titleId={title} />
				<div className="task-state__actions">
					<ControlTransferControls sessionId={sessionId} state={controlState} transfer={transfer} inline />
					<button type="button" disabled={send.isPending} onClick={onDismiss}>
						Hide for now
					</button>
					<button
						type="button"
						disabled={send.isPending}
						onClick={() => setCancelRequested(true)}
						aria-label="Cancel interview"
					>
						<Icon name="close" />
					</button>
				</div>
			</header>
			<div className="interview-dialog__layout">
				<nav ref={stepsNav} className="interview-dialog__steps" aria-label="Interview questions">
					<p>
						{completed} of {round.questions.length} answered
					</p>
					<ol>
						{round.questions.map((question, at) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: question indices are immutable within this runtime round.
							<li key={`${round.id}-${at}`}>
								<button
									type="button"
									aria-current={!review && at === index ? "step" : undefined}
									disabled={send.isPending}
									onClick={() => move(at)}
								>
									<span className="interview-dialog__step-number" data-complete={answerReady(question, answers[at])}>
										{answerReady(question, answers[at]) ? "✓" : at + 1}
									</span>
									<span>{question.header || `Question ${at + 1}`}</span>
								</button>
							</li>
						))}
					</ol>
					<button
						type="button"
						className="interview-dialog__review-link"
						disabled={!submission || send.isPending}
						onClick={() => setReview(true)}
						aria-current={review ? "step" : undefined}
					>
						<Icon name="evidence" />
						Review answers
					</button>
				</nav>
				<div className="interview-dialog__body">
					{cancelRequested ? (
						<section className="interview-dialog__cancel">
							<Icon name="warn" />
							<h3 ref={heading} tabIndex={-1}>
								End this interview?
							</h3>
							<p>PanCode receives a cancellation. Your unanswered choices will stay undecided.</p>
							<div>
								<button type="button" disabled={send.isPending} onClick={() => submit({ cancelled: true })}>
									End interview
								</button>
								<button className="primary" type="button" disabled={send.isPending} onClick={() => setCancelRequested(false)}>
									Keep answering
								</button>
							</div>
						</section>
					) : review ? (
						<section className="interview-dialog__review">
							<p className="eyebrow">Ready for your review</p>
							<h3 ref={heading} tabIndex={-1}>
								These are your answers.
							</h3>
							{round.questions.map((question, at) => (
								<ReviewedAnswer
									// biome-ignore lint/suspicious/noArrayIndexKey: the round is immutable and owns these question indices.
									key={`${round.id}-review-${at}`}
									question={question}
									at={at}
									answer={answers[at]}
									busy={send.isPending}
									onEdit={() => move(at)}
								/>
							))}
						</section>
					) : (
						<section className="interview-dialog__question">
							<p className="eyebrow">
								Question {index + 1} / {round.questions.length}
							</p>
							<h3 ref={heading} tabIndex={-1}>
								{question.header || "Your perspective"}
							</h3>
							<MarkdownContent source={question.question} complete deferDiagrams />
							{question.options?.length ? (
								<fieldset disabled={send.isPending} className="interview-dialog__choices">
									<legend>
										{question.multi_select
											? "Choose all that apply, or write your own answer"
											: "Choose an option, or write your own answer"}
									</legend>
									{question.options.map((option, choice) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: the runtime identifies choices by their immutable option indices.
										<label key={`${round.id}-${index}-${choice}`} data-selected={answer.selected.includes(choice)}>
											<input
												type={question.multi_select ? "checkbox" : "radio"}
												name={`${field}-${index}`}
												checked={answer.selected.includes(choice)}
												onChange={() => edit(selectInterviewChoice(question, answer, choice))}
											/>
											<span>
												<strong>{option.label}</strong>
												{option.description ? <small>{option.description}</small> : null}
											</span>
										</label>
									))}
								</fieldset>
							) : null}
							<label className="interview-dialog__text" htmlFor={field}>
								{answer.selected.length ? "Add details (optional)" : "Your answer"}
								<textarea
									id={field}
									rows={3}
									value={answer.text}
									maxLength={8192}
									disabled={send.isPending}
									placeholder={
										question.options?.length
											? "A different answer, a constraint, or a detail PanCode should know…"
											: "Tell Panos what it needs to know…"
									}
									onChange={(event) => edit({ ...answer, text: event.target.value })}
								/>
							</label>
							{answer.selected.length ? (
								<button
									type="button"
									className="interview-dialog__clear"
									disabled={send.isPending}
									onClick={() => edit({ ...answer, selected: [] })}
								>
									Clear selected choices
								</button>
							) : null}
						</section>
					)}
				</div>
			</div>
			<footer className="interview-dialog__footer">
				{send.error ? <p role="alert">{send.error.message}</p> : <p>No answer is sent until you submit the round.</p>}
				{!cancelRequested ? (
					<div>
						<button
							type="button"
							disabled={send.isPending || (!review && index === 0)}
							onClick={() => (review ? setReview(false) : move(index - 1))}
						>
							Back
						</button>
						{review ? (
							<button
								className="primary"
								type="button"
								disabled={!submission || send.isPending}
								onClick={() => {
									if (submission) submit(submission);
								}}
							>
								{send.isPending ? "Sending answers…" : "Submit answers"}
								<Icon name="arrowUp" />
							</button>
						) : (
							<button
								className="primary"
								type="button"
								disabled={!answerReady(question, answer) || send.isPending}
								onClick={() => (nextStep === "review" ? setReview(true) : move(nextStep))}
							>
								{nextStep === "review" || nextStep === index
									? "Review answers"
									: nextStep === index + 1
										? "Next question"
										: "Next unanswered"}
								<Icon name="chevronRight" />
							</button>
						)}
					</div>
				) : null}
			</footer>
		</dialog>,
		document.body,
	);
}

export function Interview({
	client,
	sessionId,
	sessionOpen,
	capabilities,
}: {
	client: Client;
	sessionId: string;
	sessionOpen: boolean;
	capabilities: AgentCapabilities | undefined;
}) {
	const enabled = sessionOpen && capabilities?.interviews?.version === 1;
	const [dismissedRoundId, setDismissedRoundId] = useState<string | null>(null);
	const resume = useRef<HTMLButtonElement>(null);
	const { state: controlState, transfer } = useSessionControl(client, sessionId, enabled);
	const pending = useQuery({
		queryKey: ["session-interview", sessionId],
		queryFn: () => client.call(routes.sessionInterview, { params: { id: sessionId }, query: {}, body: {} }),
		enabled,
		retry: false,
	});
	if (!enabled || !pending.data) return null;
	const round = pending.data;
	const access = interviewAccess(controlState, round.operatorOnly === true);
	if (!access.canAnswer || dismissedRoundId === round.id) {
		const questionSummary = round.questions.map((question) => question.question).join(" · ");
		const hasActions = access.canAnswer || access.canHandover || access.canReclaim;
		return (
			<ConversationBanner
				tone="quiet"
				title={
					access.canAnswer
						? "Pending question (hidden)"
						: round.operatorOnly
							? "Pending operator-only question (read-only)"
							: "Pending question (read-only)"
				}
				{...(hasActions
					? {
							action: (
								<div className="task-state__actions">
									{access.canAnswer ? (
										<button ref={resume} type="button" className="primary" onClick={() => setDismissedRoundId(null)}>
											Resume question
										</button>
									) : null}
									<ControlTransferControls sessionId={sessionId} state={controlState} transfer={transfer} inline />
								</div>
							),
						}
					: {})}
			>
				{access.reason ? <span>{access.reason}</span> : null}
				{questionSummary ? (
					<span>
						{access.reason ? " · " : ""}
						{questionSummary}
					</span>
				) : null}
			</ConversationBanner>
		);
	}
	return (
		<InterviewDialog
			key={round.id}
			client={client}
			sessionId={sessionId}
			round={round}
			controlState={controlState}
			transfer={transfer}
			resume={resume}
			onDismiss={() => setDismissedRoundId(round.id)}
		/>
	);
}
