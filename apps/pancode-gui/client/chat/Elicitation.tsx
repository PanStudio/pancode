// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentCapabilities } from "../../contracts/capabilities.js";
import type {
	ElicitationField,
	ElicitationPrompt,
	ElicitationSubmission,
	ElicitationValue,
} from "../../contracts/elicitation.js";
import { routes } from "../../contracts/runtime-routes.js";
import { type Client, problemCode } from "../api/client.js";
import { Icon } from "../design/icons.js";
import { useModalDialog } from "../interaction/use-focus-trap.js";
import { useShortcutLayer } from "../interaction/use-shortcut.js";
import { ControlTransferControls, useSessionControl } from "./ControlBanner.js";
import { type ControlState, elicitationAccess } from "./control-model.js";
import {
	blankElicitation,
	describeElicitationValue,
	type ElicitationDraft,
	elicitationContent,
} from "./elicitation-model.js";
import { ConversationBanner } from "./SessionStates.js";
import "./interview.css";
import "./elicitation.css";

/** A new tab that cannot reach back into this window or tell the page where the operator came from. */
function openLink(url: string) {
	window.open(url, "_blank", "noopener,noreferrer");
}

type FormPrompt = Extract<ElicitationPrompt, { mode: "form" }>;
type UrlPrompt = Extract<ElicitationPrompt, { mode: "url" }>;

/** The title block: which MCP server asks, in its own words, kept as plain text. */
function ElicitationHeading({ prompt, titleId }: { prompt: ElicitationPrompt; titleId: string }) {
	return (
		<div>
			<p className="eyebrow">MCP server request</p>
			<h2 id={titleId}>
				{prompt.server} asks<span className="period">.</span>
			</h2>
		</div>
	);
}

/** The link as it would open, with the part a lookalike cannot fake set apart, and any reason to look twice. */
function ElicitationLink({ prompt }: { prompt: UrlPrompt }) {
	return (
		<dl className="elicitation__link">
			<dt>Domain</dt>
			<dd>
				<strong>{prompt.domain}</strong>
				{prompt.host !== prompt.domain ? <small> ({prompt.host})</small> : null}
			</dd>
			<dt>Link</dt>
			<dd>
				<code>{prompt.url}</code>
			</dd>
			{prompt.warnings.map((warning) => (
				<dd key={warning} className="elicitation__warning">
					<Icon name="warn" />
					{warning}
				</dd>
			))}
		</dl>
	);
}

function FieldInput({
	field,
	value,
	error,
	disabled,
	onChange,
}: {
	field: ElicitationField;
	value: ElicitationDraft[string] | undefined;
	error: string | undefined;
	disabled: boolean;
	onChange: (next: ElicitationDraft[string]) => void;
}) {
	const id = useId();
	const name = `${field.label}${field.required ? "" : " (optional)"}`;
	const hint = field.description ? <small>{field.description}</small> : null;
	const problem = error ? (
		<small role="alert" className="elicitation__error">
			{field.label} {error}
		</small>
	) : null;
	if (field.kind === "string" || field.kind === "number") {
		const type =
			field.kind === "number"
				? "number"
				: field.format === "email"
					? "email"
					: field.format === "uri"
						? "url"
						: field.format === "date"
							? "date"
							: "text";
		return (
			<label className="elicitation__field" htmlFor={id}>
				<span>{name}</span>
				{hint}
				<input
					id={id}
					type={type}
					value={typeof value === "string" ? value : ""}
					disabled={disabled}
					aria-invalid={error ? true : undefined}
					{...(field.kind === "number" ? { step: field.integer ? 1 : "any" } : {})}
					{...(field.kind === "string" && field.format === "date-time" ? { placeholder: "2026-07-28T09:30:00Z" } : {})}
					onChange={(event) => onChange(event.target.value)}
				/>
				{problem}
			</label>
		);
	}
	const choices: { value: string | boolean | null; label: string }[] =
		field.kind === "boolean"
			? [
					{ value: true, label: "Yes" },
					{ value: false, label: "No" },
				]
			: field.options.map((option) => ({ value: option.value, label: option.label }));
	const multi = field.kind === "multi";
	const selected = (choice: string | boolean | null) =>
		multi ? Array.isArray(value) && value.includes(choice as string) : value === choice;
	return (
		<fieldset className="interview-dialog__choices elicitation__choices" disabled={disabled}>
			<legend>{name}</legend>
			{hint}
			{choices.map((choice) => (
				<label key={String(choice.value)} data-selected={selected(choice.value)}>
					<input
						type={multi ? "checkbox" : "radio"}
						name={id}
						checked={selected(choice.value)}
						onChange={() => {
							if (!multi) return onChange(choice.value);
							const current = Array.isArray(value) ? value : [];
							const option = choice.value as string;
							onChange(current.includes(option) ? current.filter((entry) => entry !== option) : [...current, option]);
						}}
					/>
					<span>
						<strong>{choice.label}</strong>
					</span>
				</label>
			))}
			{!multi && !field.required && value !== null && value !== undefined ? (
				<button type="button" className="interview-dialog__clear" onClick={() => onChange(null)}>
					Leave unset
				</button>
			) : null}
			{problem}
		</fieldset>
	);
}

function ElicitationDialog({
	client,
	sessionId,
	prompt,
	controlState,
	transfer,
	resume,
	onDismiss,
}: {
	client: Client;
	sessionId: string;
	prompt: ElicitationPrompt;
	controlState: ControlState;
	transfer: ReturnType<typeof useSessionControl>["transfer"];
	resume: RefObject<HTMLButtonElement | null>;
	onDismiss: () => void;
}) {
	const queries = useQueryClient();
	const dialog = useRef<HTMLDialogElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const submitting = useRef(false);
	const submitted = useRef<{ body: string; key: string; grantId: string | null } | null>(null);
	const title = useId();
	const [draft, setDraft] = useState<ElicitationDraft>(() =>
		prompt.mode === "form" ? blankElicitation(prompt.fields) : {},
	);
	const [stage, setStage] = useState<"ask" | "review" | "waiting">(() =>
		prompt.mode === "url" && prompt.consented ? "waiting" : "ask",
	);
	const [shown, setShown] = useState(false);
	useShortcutLayer("dialog", true);
	useModalDialog(dialog, resume);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a stage change replaces the visible heading.
	useEffect(() => heading.current?.focus(), [stage]);
	const send = useMutation({
		mutationFn: ({ body, key, grantId }: { body: ElicitationSubmission; key: string; grantId: string | null }) =>
			client.call(
				routes.answerElicitation,
				{ params: { id: sessionId, promptId: prompt.id }, query: {}, body },
				key,
				undefined,
				undefined,
				grantId,
			),
		onSuccess: () => {
			queries.setQueryData<ElicitationPrompt | null>(["session-elicitation", sessionId], (current) =>
				current?.id === prompt.id ? null : current,
			);
			void queries.invalidateQueries({ queryKey: ["session-elicitation", sessionId] });
		},
		onError: (error) => {
			if (problemCode(error) === "conflict") {
				// A refused/stale decision leaves the pending elicitation open; clear pinned key+grant for a fresh gesture.
				submitted.current = null;
				void queries.invalidateQueries({ queryKey: ["session-elicitation", sessionId] });
				void queries.invalidateQueries({ queryKey: ["session-control", sessionId] });
			}
		},
		onSettled: () => {
			submitting.current = false;
		},
	});
	const submit = (body: ElicitationSubmission) => {
		if (submitting.current) return;
		const capturedGrant = controlState.kind === "yours" ? controlState.grantId : null;
		const encoded = JSON.stringify(body);
		if (submitted.current?.body !== encoded) {
			submitted.current = { body: encoded, key: crypto.randomUUID(), grantId: capturedGrant };
		}
		const pinned = submitted.current;
		submitting.current = true;
		send.mutate({ body, key: pinned.key, grantId: pinned.grantId });
	};
	const busy = send.isPending;
	const form = prompt.mode === "form" ? elicitationContent(prompt.fields, draft) : null;
	const ready = form !== null && Object.keys(form.errors).length === 0;
	return createPortal(
		<dialog
			ref={dialog}
			className="interview-dialog elicitation"
			aria-labelledby={title}
			onCancel={(event) => {
				event.preventDefault();
				// Escape dismisses the modal locally without resolving or cancelling the pending request.
				onDismiss();
			}}
		>
			<header className="interview-dialog__header">
				<ElicitationHeading prompt={prompt} titleId={title} />
				<div className="task-state__actions">
					<ControlTransferControls sessionId={sessionId} state={controlState} transfer={transfer} inline />
					<button type="button" disabled={busy} onClick={onDismiss}>
						Hide for now
					</button>
					<button type="button" disabled={busy} onClick={() => submit({ action: "cancel" })} aria-label="Cancel request">
						<Icon name="close" />
					</button>
				</div>
			</header>
			<div className="interview-dialog__body">
				<p className="elicitation__message">{prompt.message}</p>
				{prompt.mode === "form" ? (
					stage === "review" ? (
						<FormReview prompt={prompt} content={form?.content ?? {}} heading={heading} />
					) : (
						<section className="elicitation__form">
							<h3 ref={heading} tabIndex={-1}>
								Fill in what it asks for
							</h3>
							{prompt.fields.map((field) => (
								<FieldInput
									key={field.key}
									field={field}
									value={draft[field.key]}
									error={shown ? form?.errors[field.key] : undefined}
									disabled={busy}
									onChange={(next) => setDraft((current) => ({ ...current, [field.key]: next }))}
								/>
							))}
						</section>
					)
				) : (
					<section className="elicitation__url">
						<h3 ref={heading} tabIndex={-1}>
							{stage === "waiting" ? "Finish in your browser" : "Open this link?"}
						</h3>
						<ElicitationLink prompt={prompt} />
						<p>
							{stage === "waiting"
								? "When you are done on that page, choose Retry so the server can continue. Cancel stops this request."
								: "PanCode opens nothing on its own. The page belongs to the server, not to PanCode."}
						</p>
					</section>
				)}
			</div>
			<footer className="interview-dialog__footer">
				{send.error ? <p role="alert">{send.error.message}</p> : <p>Nothing reaches {prompt.server} until you choose.</p>}
				<div>
					{prompt.mode === "form" ? (
						stage === "review" ? (
							<>
								<button type="button" disabled={busy} onClick={() => setStage("ask")}>
									Edit
								</button>
								<button type="button" disabled={busy} onClick={() => submit({ action: "decline" })}>
									Decline
								</button>
								<button
									className="primary"
									type="button"
									disabled={!ready || busy}
									onClick={() => submit({ action: "accept", content: form?.content ?? {} })}
								>
									{busy ? "Sending…" : `Send to ${prompt.server}`}
									<Icon name="arrowUp" />
								</button>
							</>
						) : (
							<>
								<button type="button" disabled={busy} onClick={() => submit({ action: "decline" })}>
									Decline
								</button>
								<button
									className="primary"
									type="button"
									disabled={busy}
									onClick={() => {
										setShown(true);
										if (ready) setStage("review");
									}}
								>
									Review
									<Icon name="chevronRight" />
								</button>
							</>
						)
					) : stage === "waiting" ? (
						<>
							<button type="button" disabled={busy} onClick={() => openLink(prompt.url)}>
								Open again
							</button>
							<button type="button" disabled={busy} onClick={() => submit({ action: "cancel" })}>
								Cancel
							</button>
							<button className="primary" type="button" disabled={busy} onClick={() => submit({ action: "accept" })}>
								Retry
							</button>
						</>
					) : (
						<>
							<button type="button" disabled={busy} onClick={() => submit({ action: "decline" })}>
								Decline
							</button>
							<button
								className="primary"
								type="button"
								disabled={busy}
								onClick={() => {
									openLink(prompt.url);
									if (prompt.awaitCompletion) setStage("waiting");
									else submit({ action: "accept" });
								}}
							>
								Open in browser
								<Icon name="external" />
							</button>
						</>
					)}
				</div>
			</footer>
		</dialog>,
		document.body,
	);
}

/** The review page: every field as it will be sent, so nothing reaches the server unseen. */
function FormReview({
	prompt,
	content,
	heading,
}: {
	prompt: FormPrompt;
	content: Record<string, ElicitationValue>;
	heading?: RefObject<HTMLHeadingElement | null>;
}) {
	return (
		<section className="elicitation__review">
			<h3 ref={heading} tabIndex={-1}>
				This is what {prompt.server} receives.
			</h3>
			<dl>
				{prompt.fields.map((field) => (
					<div key={field.key}>
						<dt>{field.label}</dt>
						<dd>{describeElicitationValue(field, content[field.key])}</dd>
					</div>
				))}
			</dl>
		</section>
	);
}

export function Elicitation({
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
	const enabled = sessionOpen && capabilities?.elicitation?.version === 1;
	const [dismissedPromptId, setDismissedPromptId] = useState<string | null>(null);
	const resume = useRef<HTMLButtonElement>(null);
	const { state: controlState, transfer } = useSessionControl(client, sessionId, enabled);
	const pending = useQuery({
		queryKey: ["session-elicitation", sessionId],
		queryFn: () => client.call(routes.sessionElicitation, { params: { id: sessionId }, query: {}, body: {} }),
		enabled,
		retry: false,
	});
	if (!enabled || !pending.data) return null;
	const prompt = pending.data;
	const hostSupported = capabilities?.control === undefined || capabilities.control.answerElicitation !== undefined;
	const access = elicitationAccess(controlState, hostSupported);
	if (!access.canAnswer || dismissedPromptId === prompt.id) {
		if (!access.canAnswer && dismissedPromptId === prompt.id) return null;
		return (
			<ConversationBanner
				tone="quiet"
				title={`Pending MCP request from ${prompt.server} (${access.canAnswer ? "hidden" : "read-only"})`}
				action={
					<div className="task-state__actions">
						{access.canAnswer ? (
							<button ref={resume} type="button" className="primary" onClick={() => setDismissedPromptId(null)}>
								Resume request
							</button>
						) : (
							<button type="button" onClick={() => setDismissedPromptId(prompt.id)}>
								Hide notice
							</button>
						)}
						<ControlTransferControls sessionId={sessionId} state={controlState} transfer={transfer} inline />
					</div>
				}
			>
				<span>{prompt.message}</span>
				{!access.canAnswer && access.reason ? <span> · {access.reason}</span> : null}
			</ConversationBanner>
		);
	}
	return (
		<ElicitationDialog
			key={prompt.id}
			client={client}
			sessionId={sessionId}
			prompt={prompt}
			controlState={controlState}
			transfer={transfer}
			resume={resume}
			onDismiss={() => setDismissedPromptId(prompt.id)}
		/>
	);
}
