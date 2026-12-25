// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Link } from "react-router";
import type { Workspace } from "../../contracts/sessions.js";
import type { Client } from "../api/client.js";
import { composerKeyAction, fitComposerField, initialEnterSends, touchFirst } from "../chat/composer-field.js";
import { useFieldAssist } from "../chat/use-field-assist.js";
import { Icon } from "../design/icons.js";
import { moveRowFocus } from "../interaction/row-keys.js";
import { useDetailsDismiss } from "../interaction/use-details-dismiss.js";
import { HomeAside } from "../shell/HomeAside.js";
import { PancodePulse, PULSE_SIZE } from "../shell/PancodeMark.js";
import { PancodeStage } from "../shell/PancodeStage.js";
import { rememberWorkspace } from "../shell/sessions.js";
import { useShell } from "../shell/shell-context.js";
import { workspacesByRecency } from "../shell/shell-model.js";
import { TopBar } from "../shell/TopBar.js";
import { firstRequestBusy, homeDraft, subscribeHomeDraft, updateHomeDraft } from "./home-draft.js";
import {
	canStartFirstTask,
	EMPTY_HOME_DRAFT,
	homeOnboarding,
	homeTextIssue,
	homeWorkspaceId,
	setupWorkspaceId,
	workspaceNotice,
} from "./home-draft-model.js";
import { settleStarted } from "./started-request.js";
import { reconcileFirstSession, useFirstSession } from "./use-first-session.js";
import "../chat/composer-box.css";
import "./home.css";
import { hubQuery, metaQuery, workspacesQuery } from "../api/queries.js";
import { setupLink, useSetupStatus } from "./connection-onboarding.js";

const TASK_STARTERS = [
	{
		icon: "play",
		title: "Show me around PanCode",
		detail: "PanCode walks you through what you want to see",
		prompt: "Show me around PanCode in this workspace.",
	},
	{
		icon: "compose",
		title: "Build something",
		detail: "Make a tool, workflow or experiment",
		prompt: "I'd like to build ",
	},
	{
		icon: "toolchain",
		title: "Fix a problem",
		detail: "Work through something that isn't right",
		prompt: "Help me fix a problem: ",
	},
	{
		icon: "search",
		title: "Explore a project",
		detail: "Understand what's here and how it works",
		prompt: "Give me a friendly overview of this project. Explain what it does, how it works, and where to start.",
	},
] as const;

const NO_WORKSPACES: readonly Workspace[] = [];
const moveWorkspaceFocus = moveRowFocus("button");

/** The project the next task lands in, with a way to switch projects or open another folder. */
const WorkspaceMenu = memo(function WorkspaceMenu({
	workspaces,
	value,
	onChange,
	onOpen,
}: {
	workspaces: readonly Workspace[];
	value: string | null;
	onChange: (id: string) => void;
	onOpen: () => void;
}) {
	const menu = useRef<HTMLDetailsElement>(null);
	useDetailsDismiss(menu);
	const ordered = useMemo(() => workspacesByRecency(workspaces, value), [workspaces, value]);
	const current = ordered.find((workspace) => workspace.id === value);
	return (
		<details className="ws-menu" ref={menu}>
			<summary className="wb-chip" title={current?.path}>
				<Icon name="folder" />
				<span>{current?.name ?? "Choose a project"}</span>
				<Icon name="chevronDown" />
			</summary>
			<fieldset className="ws-menu__panel" aria-label="Projects" onKeyDown={moveWorkspaceFocus}>
				{ordered.map((workspace) => (
					<button
						key={workspace.id}
						type="button"
						aria-pressed={workspace.id === value}
						title={workspace.path}
						onClick={() => {
							onChange(workspace.id);
							if (menu.current) {
								menu.current.open = false;
								menu.current.querySelector("summary")?.focus();
							}
						}}
					>
						<Icon name={workspace.id === value ? "check" : "folder"} />
						<span>
							<strong>{workspace.name}</strong>
							<small>{workspace.path}</small>
						</span>
					</button>
				))}
				<button
					type="button"
					className="ws-menu__open"
					onClick={() => {
						if (menu.current) menu.current.open = false;
						onOpen();
					}}
				>
					<Icon name="folderOpen" />
					<span>
						<strong>Open project…</strong>
					</span>
				</button>
			</fieldset>
		</details>
	);
});

/**
 * What the new-task screen still needs before it can start work: a model connection that works, and a
 * folder. Setting up a connection is the wizard's job, so this only names the problem and links there.
 */
function Onboarding({
	ready,
	summary,
	connectionId,
	hasWorkspace,
	onOpenWorkspace,
}: {
	ready: boolean;
	/** What is connected when it is, or what is wrong with the saved connection when it is not. */
	summary: string | null;
	connectionId: string | undefined;
	hasWorkspace: boolean;
	onOpenWorkspace: () => void;
}) {
	return (
		<ol className="onboard">
			<li data-done={ready}>
				<span className="onboard__mark" aria-hidden="true">
					{ready ? <Icon name="check" /> : "1"}
				</span>
				<div>
					<h2>Connect a model</h2>
					<p className={ready ? "onboard__exact" : undefined}>
						{summary ?? "Choose the app, subscription, provider or server you already use."}
					</p>
					{ready ? null : (
						<Link className="primary wb-link-button" to={setupLink(connectionId)} state={{ from: "/" }}>
							{connectionId ? "Repair the connection" : "Connect a model"}
						</Link>
					)}
				</div>
			</li>
			<li data-done={hasWorkspace}>
				<span className="onboard__mark" aria-hidden="true">
					{hasWorkspace ? <Icon name="check" /> : "2"}
				</span>
				<div>
					<h2>Open a workspace</h2>
					<p>
						A folder on this machine. PanCode can read and edit files inside it. Your approval policy controls which actions
						ask first.
					</p>
					{hasWorkspace ? null : (
						<button type="button" className="primary" onClick={onOpenWorkspace}>
							<Icon name="folderOpen" />
							Open project
						</button>
					)}
				</div>
			</li>
		</ol>
	);
}

/**
 * A blank task. Nothing starts until the first message is sent: the session is created, the request
 * goes out, and the conversation opens already working. Until then no ACP child exists.
 */
export function Home({ client }: { client: Client }) {
	const shell = useShell();
	const fieldId = useId();
	const field = useRef<HTMLTextAreaElement>(null);
	const draft = useSyncExternalStore(subscribeHomeDraft, homeDraft);
	const busy = useSyncExternalStore(subscribeHomeDraft, firstRequestBusy);
	const { text, pending } = draft;
	// A start whose task screen never mounted (a later navigation won) must not leave Home busy.
	useEffect(() => settleStarted(), []);
	const limitId = `${fieldId}-limit`;
	const textIssue = homeTextIssue(draft);
	const setText = (value: string) => updateHomeDraft({ text: value });
	const setChosen = useCallback((workspaceId: string) => {
		updateHomeDraft({ workspaceId });
		rememberWorkspace(workspaceId);
	}, []);
	const openProject = shell?.openWorkspace;
	const onOpen = useCallback(() => {
		openProject?.();
	}, [openProject]);
	const workspaces = useQuery(workspacesQuery(client));
	const list = workspaces.data ?? NO_WORKSPACES;
	const workspaceId = homeWorkspaceId(draft.workspaceId, shell?.activeWorkspaceId, list);
	const workspace = list.find((item) => item.id === workspaceId) ?? null;
	useEffect(() => {
		if (!draft.workspaceId && workspaceId) updateHomeDraft({ workspaceId });
	}, [draft.workspaceId, workspaceId]);
	const setup = useSetupStatus(client, true, setupWorkspaceId(workspaceId, list));
	const ready = setup.data?.state === "ready";
	const meta = useQuery(metaQuery(client));
	const blank = !!workspaceId && !pending && !text;
	// No event tells of a pack disabled or revoked in a terminal, so the screen asks again when it opens or gets the
	// focus, and on a clock while it stays in view (#117). A failed read offers nothing.
	const hub = useQuery({
		...hubQuery(client, workspaceId ?? ""),
		meta: { errorSurface: "inline" },
		enabled: blank,
		staleTime: 0,
		refetchInterval: 30_000,
	});
	const packStarters = hub.isSuccess ? hub.data.starters : [];
	const fill = (prompt: string) => {
		setText(prompt);
		requestAnimationFrame(() => {
			field.current?.focus();
			field.current?.setSelectionRange(prompt.length, prompt.length);
		});
	};
	const send = useFirstSession(client);
	const reconcile = useMutation({
		mutationFn: async () => {
			await meta.refetch({ throwOnError: true });
			return reconcileFirstSession(client);
		},
	});
	const epochChanged = !!pending && !!meta.data && pending.epoch !== meta.data.epoch;
	const missingWorkspace = workspaces.isSuccess && !!workspaceId && !workspace;
	const retryWorkspaces = () => {
		void workspaces.refetch();
		void setup.refetch();
	};
	const discard = () => {
		if (busy) return;
		updateHomeDraft({ ...EMPTY_HOME_DRAFT, workspaceId });
		send.reset();
		reconcile.reset();
		field.current?.focus();
	};
	const canSend = canStartFirstTask({
		ready,
		setupPending: setup.isPending,
		workspacesLoaded: workspaces.isSuccess,
		workspaceListed: !!workspace,
		text,
		busy,
		pending: !!pending,
	});
	const submit = () => {
		if (!canSend || !workspaceId) return;
		updateHomeDraft({ workspaceId });
		send.mutate();
	};
	useEffect(() => {
		if (!touchFirst()) field.current?.focus();
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the text is the resize trigger; the DOM read happens in the callback.
	useLayoutEffect(() => fitComposerField(field.current), [text]);
	const assist = useFieldAssist({ client, workspaceId, text, setText, field });
	const { onboarding, stageDone } = homeOnboarding({
		setupLoaded: setup.isSuccess,
		ready,
		workspacesLoaded: workspaces.isSuccess,
		listed: list.length,
	});
	const notice = workspaceNotice({
		pending: workspaces.isPending,
		failed: workspaces.isError,
		listed: list.length,
		missing: missingWorkspace,
	});
	const summary = setup.data?.connectionId
		? ready
			? `${setup.data.connectionId} · ${setup.data.model ?? "Model not reported"}`
			: // The status sentence usually names the connection already ("openai-codex has no key…"); naming it twice reads as an echo.
				setup.data.message.includes(setup.data.connectionId)
				? setup.data.message
				: `${setup.data.connectionId}: ${setup.data.message}`
		: ready
			? null
			: (setup.data?.message ?? null);
	return (
		<>
			<HomeAside client={client} workspace={workspace} />
			<TopBar />
			<div className="newtask">
				<div className="newtask__inner">
					<PancodeStage total={2} done={stageDone} />
					<h1 className="newtask__title">{onboarding ? "Set up your workspace" : "Start a session"}</h1>
					{!onboarding ? <p className="newtask__intro">Describe a change to make or a question about your code.</p> : null}
					{onboarding ? (
						<Onboarding
							ready={ready}
							summary={summary}
							connectionId={setup.data?.connectionId ?? undefined}
							hasWorkspace={!!workspace}
							onOpenWorkspace={onOpen}
						/>
					) : null}
					{notice ? (
						<div className="newtask__notice newtask__recovery" role={notice.alert ? "alert" : "status"}>
							<p>{notice.text}</p>
							<div className="newtask__recovery-actions">
								<button type="button" disabled={workspaces.isFetching} onClick={retryWorkspaces}>
									{workspaces.isFetching ? "Checking…" : "Retry"}
								</button>
								<button type="button" onClick={onOpen}>
									Open project…
								</button>
							</div>
						</div>
					) : null}
					{setup.error ? (
						<div role="alert" className="newtask__notice newtask__recovery">
							<p>The model connection could not be checked. Your draft is kept.</p>
							<button type="button" disabled={setup.isFetching} onClick={() => void setup.refetch()}>
								{setup.isFetching ? "Checking…" : "Retry connection check"}
							</button>
						</div>
					) : null}
					{/* The conversation composer's box (chat/composer-box.css) with the one control a task
							    needs before it exists: where it runs. The rest of the row arrives with the session. */}
					<form
						className="composer newtask__composer"
						onSubmit={(event) => {
							event.preventDefault();
							submit();
						}}
					>
						<label className="sr-only" htmlFor={fieldId}>
							Message PanCode
						</label>
						{assist.palette}
						<textarea
							id={fieldId}
							ref={field}
							className="composer__field"
							rows={1}
							value={text}
							aria-describedby={textIssue ? limitId : undefined}
							placeholder="Describe a task or ask a question"
							{...assist.fieldProps}
							onChange={(event) => {
								setText(event.target.value);
								assist.changed(event.target);
							}}
							onKeyDown={(event) => {
								if (assist.keyDown(event)) return;
								// The same Enter policy and stored preference as the conversation composer.
								const action = composerKeyAction(
									{
										key: event.key,
										altKey: event.altKey,
										ctrlKey: event.ctrlKey,
										metaKey: event.metaKey,
										shiftKey: event.shiftKey,
									},
									{ layerOwned: false, composing: event.nativeEvent.isComposing, plainEnterSends: initialEnterSends() },
								);
								if (action === "insert-line") {
									event.preventDefault();
									const field = event.currentTarget;
									const { selectionStart, selectionEnd, value } = field;
									const next = `${value.slice(0, selectionStart)}\n${value.slice(selectionEnd)}`;
									setText(next);
									requestAnimationFrame(() => field.setSelectionRange(selectionStart + 1, selectionStart + 1));
									return;
								}
								if (action !== "send") return;
								event.preventDefault();
								submit();
							}}
						/>
						<div className="composer__actions">
							<div className="composer__tools">
								<WorkspaceMenu workspaces={list} value={workspaceId} onChange={setChosen} onOpen={onOpen} />
							</div>
							<div className="composer__route-actions">
								<button
									className="composer__submit primary"
									type="submit"
									disabled={!canSend}
									aria-label={busy ? "Starting session…" : "Start session"}
								>
									{busy ? <PancodePulse size={PULSE_SIZE.row} /> : <Icon name="arrowUp" />}
									<span>{busy ? "Starting…" : "Start session"}</span>
								</button>
							</div>
						</div>
					</form>
					{textIssue ? (
						<p id={limitId} className="newtask__error" role="status">
							{textIssue}
							{pending ? " The earlier request is preserved unchanged." : null}
						</p>
					) : null}
					<details className="newtask__context">
						<summary>
							<Icon name="models" />
							<span>
								{ready ? (
									`${setup.data?.model ?? setup.data?.connectionId ?? "Connected model"}${setup.data?.thinkingLevel ? ` · Thinking ${setup.data.thinkingLevel}` : ""}`
								) : setup.isPending ? (
									<>
										<span className="newtask__skeleton" aria-hidden="true" />
										<span className="sr-only">Checking model connection…</span>
									</>
								) : (
									"Model connection needs attention"
								)}
							</span>
							<span className="newtask__context-label">
								Session settings <Icon name="chevronDown" />
							</span>
						</summary>
						<dl>
							<dt>Project folder</dt>
							<dd>{workspace?.path ?? "Choose a workspace above"}</dd>
							<dt>Connection</dt>
							<dd>
								{summary ?? "Not reported"} ·{" "}
								<Link to={workspaceId ? `/settings/models?workspace=${encodeURIComponent(workspaceId)}` : "/settings/models"}>
									Change model
								</Link>
							</dd>
							{setup.data?.thinkingLevel ? (
								<>
									<dt>Thinking</dt>
									<dd>{setup.data.thinkingLevel}</dd>
								</>
							) : null}
							<dt>Approvals</dt>
							<dd>
								PanCode may read, edit and run commands. Approval prompts depend on the effective workspace policy.{" "}
								<Link to={workspaceId ? `/settings/safety?workspace=${encodeURIComponent(workspaceId)}` : "/settings/safety"}>
									Review policy
								</Link>
							</dd>
						</dl>
					</details>
					{pending ? (
						<div className="newtask__notice newtask__recovery" role="status">
							<p>
								{busy
									? "Starting your session. Your request is kept until PanCode confirms it."
									: epochChanged
										? "PanCode restarted. The earlier request may have been accepted. Review the session before making a new request."
										: "The earlier request has no confirmed outcome. Retry sends that original request; edits above stay separate."}
							</p>
							<details>
								<summary>Earlier request</summary>
								<p className="newtask__request">{pending.exactTurnBody.text}</p>
								<p>Project: {list.find((item) => item.id === pending.workspaceId)?.name ?? pending.workspaceId}</p>
							</details>
							<div className="newtask__recovery-actions">
								{!epochChanged ? (
									<button type="button" disabled={busy || meta.isError || meta.isPending} onClick={() => send.mutate()}>
										Retry original request
									</button>
								) : null}
								<button type="button" disabled={busy || reconcile.isPending} onClick={() => reconcile.mutate()}>
									{reconcile.isPending ? "Checking…" : "Check status"}
								</button>
								{pending.sessionId ? (
									<Link to={`/sessions/${pending.sessionId}`}>Review session</Link>
								) : (
									<Link to="/sessions">Review sessions</Link>
								)}
							</div>
							{reconcile.isSuccess ? (
								<p>
									{reconcile.data
										? `The session is ${reconcile.data.state}, with ${reconcile.data.turns.length} reported ${reconcile.data.turns.length === 1 ? "turn" : "turns"}. Review it to check the earlier request.`
										: "No session was confirmed in this tab. Review the workspace’s sessions; the earlier creation may have succeeded."}{" "}
									Matching text does not confirm this request’s outcome.
								</p>
							) : null}
							{reconcile.error ? (
								<p>The earlier session could not be checked. Review saved sessions before starting again.</p>
							) : null}
							{!busy && !reconcile.isPending ? (
								<>
									<p>Discarding this record does not stop a session already accepted.</p>
									<button
										type="button"
										onClick={() => {
											updateHomeDraft({ pending: null });
											send.reset();
											reconcile.reset();
										}}
									>
										Discard earlier request; keep draft
									</button>
								</>
							) : null}
						</div>
					) : null}
					{text || pending ? (
						<button className="newtask__discard" type="button" disabled={busy || reconcile.isPending} onClick={discard}>
							Discard draft{pending ? " and earlier request" : ""}
						</button>
					) : null}
					{send.error ? (
						<p className="newtask__error" role="alert">
							{send.error.message}
						</p>
					) : null}
					{blank ? (
						<ul className="newtask__starters" aria-label="Ways to start">
							{TASK_STARTERS.map((starter) => (
								<li key={starter.title}>
									<button type="button" onClick={() => fill(starter.prompt)}>
										<Icon name={starter.icon} />
										<strong>{starter.title}</strong>
										<span>{starter.detail}</span>
									</button>
								</li>
							))}
						</ul>
					) : null}
					{blank && packStarters.length > 0 ? (
						<ul className="newtask__asks" aria-label="Try asking, from your skills and plugins">
							{packStarters.map(({ text: prompt, from }) => (
								<li key={`${from} ${prompt}`}>
									<button type="button" onClick={() => fill(prompt)}>
										{prompt} <span>{from}</span>
									</button>
								</li>
							))}
						</ul>
					) : null}
				</div>
			</div>
		</>
	);
}
