// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";
import { ProblemAlert, reportProblem } from "../design/notifications.js";
import { StatusMark } from "../design/status.js";
import { Dialog } from "../interaction/Dialog.js";
import { InventoryMore } from "../interaction/InventoryMore.js";
import { useInventoryWindow } from "../interaction/use-inventory-window.js";
import { searchWith } from "../shell/use-search-draft.js";
import {
	type Applied,
	applyLabel,
	type BrowseResult,
	browseCatalogView,
	type CompanionIndex,
	componentSentence,
	copyDetailFacts,
	copyKey,
	copyOperations,
	copyState,
	copyTerminalSteps,
	desktopManaged,
	diskSentence,
	effectSentence,
	type HubCopy,
	type HubPack,
	hubCompanionNotes,
	type InstalledCopyEntry,
	type InstalledFilter,
	installedCatalogView,
	lineageBadge,
	missingScopes,
	type Operation,
	originLabel,
	outcomeHeadline,
	type PackageFact,
	type Plan,
	packageDetailFacts,
	planStepFacts,
	type Scope,
	scopeCopy,
	stepTitle,
	TERMINAL_NOTE,
	type TerminalStep,
	terminalSteps,
	verb,
	verifiedCatalogForCopy,
} from "./hub-plan.js";
import "./hub.css";

type Request = { operation: Operation; ref: string; scope: Scope };
type Facet = { id: string; label: string; count: number };

function FactList({ facts }: { facts: readonly PackageFact[] }) {
	return (
		<dl className="hub-facts">
			{facts.map((f) => (
				<div key={`${f.label}:${f.value}`}>
					<dt>{f.label}</dt>
					<dd>
						{f.code ? <code>{f.value}</code> : f.value}
						{f.notes?.map((n) => (
							<small key={n}>{n}</small>
						))}
					</dd>
				</div>
			))}
		</dl>
	);
}

const InspectButton = ({
	expanded,
	controlsId,
	label,
	onClick,
}: {
	expanded: boolean;
	controlsId: string;
	label: string;
	onClick: () => void;
}) => (
	<button
		type="button"
		className="hub-inspect"
		aria-expanded={expanded}
		aria-controls={expanded ? controlsId : undefined}
		onClick={onClick}
	>
		{label}
	</button>
);

const TerminalConsent = ({ summary, steps }: { summary: string; steps: readonly TerminalStep[] }) => (
	<details className="hub-terminal">
		<summary>{summary}</summary>
		<p className="panel-note">{TERMINAL_NOTE}</p>
		<ul>
			{steps.map((s) => (
				<li key={s.command}>
					{s.label}: <code>{s.command}</code>
				</li>
			))}
		</ul>
	</details>
);

const CopyActions = ({
	refName,
	scope,
	state,
	onReview,
}: {
	refName: string;
	scope: Scope;
	state: string;
	onReview: (input: Request) => void;
}) => (
	<span className="hub-copy__actions">
		{copyOperations(state).map((operation) => (
			<button
				type="button"
				key={operation}
				aria-label={`${verb(operation)} the ${scope} copy of ${refName}`}
				onClick={() => onReview({ operation, ref: refName, scope })}
			>
				{verb(operation)}
			</button>
		))}
	</span>
);

const PackageBadges = ({
	kind,
	lineage,
	tier,
	extra = [],
}: {
	kind: string;
	lineage: ReturnType<typeof lineageBadge>;
	tier?: string | undefined;
	extra?: readonly string[];
}) => (
	<div className="hub-badges">
		<span className="hub-badge">{kind}</span>
		{extra.map((label) => (
			<span className="hub-badge" key={label}>
				{label}
			</span>
		))}
		{lineage && (
			<span className="hub-badge hub-badge--lineage" data-lineage={lineage.kind}>
				{lineage.label}
			</span>
		)}
		{tier && <span className="hub-badge">{tier}</span>}
	</div>
);

const FacetButtons = ({
	facets,
	active,
	onPick,
	prefix = "",
}: {
	facets: readonly Facet[];
	active: string;
	onPick: (id: string) => void;
	prefix?: string;
}) => (
	<>
		{facets.map((f) => (
			<button type="button" key={`${prefix}${f.id}`} aria-pressed={active === f.id} onClick={() => onPick(f.id)}>
				{f.label} · {f.count}
			</button>
		))}
	</>
);

function PlanReview({ plan }: { plan: Plan }) {
	return (
		<ol className="hub-steps">
			{plan.steps.map((step) => (
				<li key={`${step.identity.scope}:${step.identity.ref}`}>
					<h3>{stepTitle(step)}</h3>
					{step.refusal && (
						<p className="hub-refusal" role="alert">
							PanCode refuses this step: {step.refusal}
						</p>
					)}
					<p>{effectSentence(step)}</p>
					<FactList facts={planStepFacts(step)} />
					{!!step.content?.diagnostics.length && (
						<details>
							<summary>
								{step.content.diagnostics.length} validation {step.content.diagnostics.length === 1 ? "note" : "notes"}
							</summary>
							<ul>
								{step.content.diagnostics.map((note) => (
									<li key={note}>{note}</li>
								))}
							</ul>
						</details>
					)}
				</li>
			))}
		</ol>
	);
}

function Outcomes({ applied }: { applied: Applied }) {
	return (
		<>
			<ol className="hub-steps">
				{applied.outcomes.map((outcome) => {
					const headline = outcomeHeadline(outcome);
					return (
						<li key={`${outcome.identity.scope}:${outcome.identity.ref}`}>
							<StatusMark tone={headline.tone} label={outcome.status} />
							<h3>{headline.text}</h3>
							{outcome.error && (
								<p className="hub-refusal" role="alert">
									{outcome.error.message} {outcome.error.next}
								</p>
							)}
							{outcome.status === "committed" && (
								<FactList
									facts={[
										{ label: "On disk", value: diskSentence(outcome) },
										{ label: "Components", value: componentSentence(outcome) },
										...(outcome.recovery?.packageBackup
											? [{ label: "Backup kept", value: outcome.recovery.packageBackup, code: true as const }]
											: []),
									]}
								/>
							)}
						</li>
					);
				})}
			</ol>
			{applied.committed > 0 && <RefreshNote refresh={applied.refresh} />}
		</>
	);
}

function RefreshNote({ refresh }: { refresh: Applied["refresh"] }) {
	if (refresh.status === "refreshed")
		return (
			<p className="hub-session-note hub-session-note--settled" role="status">
				<strong>
					{refresh.sessions === 1 ? "The open conversation reloaded" : `All ${refresh.sessions} open conversations reloaded`}{" "}
					its packages.
				</strong>{" "}
				Its next request uses the change.
			</p>
		);
	if (refresh.status === "failed")
		return (
			<p className="hub-session-note" role="alert">
				<strong>
					{refresh.failedSessions} of {refresh.sessions} open {refresh.sessions === 1 ? "conversation" : "conversations"} did
					not reload.
				</strong>{" "}
				{refresh.error}. The change is installed; run <code>/reload hub</code> there, or start a new conversation, to use
				it.
			</p>
		);
	return (
		<p className="hub-session-note hub-session-note--settled">
			<strong>No open conversation needed a reload.</strong> {refresh.reason}
		</p>
	);
}

function PlanDialog({
	client,
	workspaceId,
	request,
	onClose,
}: {
	client: Client;
	workspaceId: string | null;
	request: Request;
	onClose: () => void;
}) {
	const queries = useQueryClient();
	const cancel = useRef<HTMLButtonElement>(null);
	const applyKey = useRef(crypto.randomUUID());
	const [plan, setPlan] = useState<Plan | null>(null);
	const started = useRef(false),
		mounted = useRef(true),
		heldPlan = useRef<Plan | null>(null),
		writing = useRef(false);
	const release = useCallback(
		(planId: string) =>
			workspaceId
				? client.call(routes.hubPlanRelease, { params: { id: workspaceId, planId }, query: {}, body: {} })
				: client.call(routes.installationHubPlanRelease, { params: { planId }, query: {}, body: {} }),
		[client, workspaceId],
	);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			queueMicrotask(() => {
				if (!mounted.current && heldPlan.current && !writing.current)
					void release(heldPlan.current.id).catch(reportProblem);
			});
		};
	}, [release]);
	const planning = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: (input: Request) =>
			workspaceId
				? client.call(routes.hubPlan, { params: { id: workspaceId }, query: {}, body: input })
				: client.call(routes.installationHubPlan, { params: {}, query: {}, body: input }),
		onSuccess: (value) => {
			heldPlan.current = value;
			if (mounted.current) setPlan(value);
			else void release(value.id).catch(reportProblem);
		},
	});
	const applying = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: async (planId: string) => {
			writing.current = true;
			try {
				const result = workspaceId
					? await client.call(
							routes.hubPlanApply,
							{ params: { id: workspaceId, planId }, query: {}, body: {} },
							applyKey.current,
						)
					: await client.call(
							routes.installationHubPlanApply,
							{ params: { planId }, query: {}, body: {} },
							applyKey.current,
						);
				heldPlan.current = null;
				return result;
			} finally {
				writing.current = false;
			}
		},
		onSettled: () => {
			for (const key of ["hub", "hub-agents", "hub-extensions"]) void queries.invalidateQueries({ queryKey: [key] });
		},
	});
	const plan0 = planning.mutate;
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		plan0(request);
	}, [plan0, request]);
	const releasing = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: async (planId: string) => {
			const result = await release(planId);
			heldPlan.current = null;
			return result;
		},
	});
	const busy = planning.isPending || applying.isPending || releasing.isPending;
	useEffect(() => {
		const button = cancel.current;
		const dialog = button?.closest<HTMLElement>(".dialog");
		if (!button || !dialog) return;
		if (!dialog.contains(document.activeElement)) {
			if (busy) dialog.focus();
			else button.focus();
		} else if (!busy && document.activeElement === dialog) button.focus();
	}, [busy]);
	const close = () => {
		if (busy) return;
		if (plan && !applying.data) releasing.mutate(plan.id, { onSuccess: onClose });
		else onClose();
	};
	return (
		<Dialog
			title={`${verb(request.operation)} ${request.ref}`}
			eyebrow={applying.data ? "Hub · what happened" : "Hub · review before applying"}
			size="wide"
			onClose={close}
			initialFocus={cancel}
		>
			{planning.isPending && (
				<p role="status">Staging the source and checking what would change. Nothing is written yet.</p>
			)}
			{planning.error && (
				<>
					<ProblemAlert error={planning.error} />
					<button type="button" disabled={busy} onClick={() => planning.mutate(request)}>
						Retry planning
					</button>
				</>
			)}
			{plan && !applying.data && (
				<>
					<div className="hub-plan-summary">
						<StatusMark
							tone={plan.applicable ? "neutral" : "fail"}
							label={plan.applicable ? "Ready for review" : "Plan refused"}
						/>
						<span>
							{plan.steps.length} {plan.steps.length === 1 ? "step" : "steps"} · expires{" "}
							{new Date(plan.expiresAt).toLocaleTimeString()}
						</span>
					</div>
					<p>
						{plan.applicable
							? "This is exactly what will be applied. Nothing has been written yet."
							: "PanCode will not apply this plan. Nothing has been written."}
					</p>
					<PlanReview plan={plan} />
					{!!plan.diagnostics.length && (
						<details>
							<summary>
								{plan.diagnostics.length} planning {plan.diagnostics.length === 1 ? "note" : "notes"}
							</summary>
							<ul>
								{plan.diagnostics.map((note) => (
									<li key={note}>{note}</li>
								))}
							</ul>
						</details>
					)}
				</>
			)}
			{applying.isPending && <p role="status">Applying the reviewed plan. Keep this review open for the result.</p>}
			{releasing.isPending && <p role="status">Releasing staged sources…</p>}
			{releasing.error && <ProblemAlert error={releasing.error} />}
			{applying.error && (
				<>
					<ProblemAlert error={applying.error} />
					<p className="panel-note">
						The outcome could not be confirmed. Retrying sends the same apply request so an accepted change is not applied
						twice.
					</p>
				</>
			)}
			{applying.data && <Outcomes applied={applying.data} />}
			<div className="actions">
				{plan && !applying.data && plan.applicable && (
					<button type="button" className="primary" disabled={busy} onClick={() => applying.mutate(plan.id)}>
						{applyLabel(plan.steps.length, applying.isPending)}
					</button>
				)}
				<button type="button" ref={cancel} disabled={busy} onClick={close}>
					{applying.data ? "Done" : "Cancel"}
				</button>
			</div>
		</Dialog>
	);
}

function BrowseRow({
	result,
	index,
	copyByKey,
	workspaceId,
	compact,
	selectedRef,
	detailId,
	onToggleRef,
	onReview,
}: {
	result: BrowseResult;
	index: CompanionIndex;
	copyByKey: ReadonlyMap<string, HubCopy>;
	workspaceId: string | null;
	compact: boolean;
	selectedRef: string | null | undefined;
	detailId: string;
	onToggleRef: (ref: string) => void;
	onReview: (input: Request) => void;
}) {
	const { pkg, companions } = result;
	const selected = selectedRef === pkg.ref;
	const anySelected = selected || companions.some((ext) => ext.ref === selectedRef);
	const pairs = companions.length === 0 ? hubCompanionNotes(pkg, index) : [];
	return (
		<li aria-label={pkg.ref} data-selected={anySelected}>
			<div className="hub-package__identity">
				<div className="hub-package__head">
					<h3>
						{pkg.name}
						{pkg.version && <span className="version">{pkg.version}</span>}
					</h3>
					<PackageBadges kind={pkg.kind} lineage={lineageBadge(pkg)} tier={pkg.tier} />
				</div>
				<p title={pkg.description || undefined}>{pkg.description || "No description."}</p>
				<small>
					{originLabel(pkg.origin)}
					{pkg.requires?.length ? ` · requires ${pkg.requires.join(", ")}` : ""}
				</small>
				{pairs.map((pair) => (
					<p className="hub-pair-note" key={pair.ref}>
						{pair.note}
					</p>
				))}
				{pkg.refusal && (
					<p className="hub-refusal" title={pkg.refusal}>
						{pkg.refusal}
					</p>
				)}
				<InspectButton
					expanded={selected}
					controlsId={`${detailId}-${pkg.ref}`}
					label={selected ? "Close details" : `Inspect ${pkg.name}`}
					onClick={() => onToggleRef(pkg.ref)}
				/>
			</div>
			{(!compact || anySelected) && (
				<div className="hub-package__copies">
					{!pkg.copies.length && <StatusMark tone="neutral" label="Not installed" />}
					{pkg.copies.map((copy) => {
						const state = copyState(String(copy.state));
						const scope = copy.scope as Scope;
						const actual = copyByKey.get(`${pkg.ref}@${scope}`);
						const mismatched = actual !== undefined && verifiedCatalogForCopy(actual, index.catalogByRef) === undefined;
						return (
							<div className="hub-copy" key={scope}>
								<span>
									{scopeCopy(scope)} <StatusMark tone={state.tone} label={state.label} />
									{mismatched && (
										<small>
											{" "}
											· different source ({originLabel(actual.origin)}
											{actual.version ? ` v${actual.version}` : ""})
										</small>
									)}
								</span>
								{desktopManaged(pkg) && (
									<CopyActions refName={pkg.ref} scope={scope} state={String(copy.state)} onReview={onReview} />
								)}
							</div>
						);
					})}
					{pkg.kind === "extension" && (
						<TerminalConsent summary="Manage extension in the terminal" steps={terminalSteps(pkg, workspaceId !== null)} />
					)}
					{desktopManaged(pkg) && (
						<span className="hub-copy__actions">
							{missingScopes(pkg, workspaceId !== null).map((scope) => (
								<button
									type="button"
									key={scope}
									className={pkg.copies.length ? undefined : scope === "user" ? "primary" : undefined}
									aria-label={`${scope === "user" ? "Install for me" : "Install in this project"}: ${pkg.ref}`}
									onClick={() => onReview({ operation: "install", ref: pkg.ref, scope })}
								>
									{scope === "user" ? "Install for me" : "Install in this project"}
								</button>
							))}
						</span>
					)}
				</div>
			)}
			{companions.map((ext) => {
				const extSelected = selectedRef === ext.ref;
				return (
					<section className="hub-companion" key={ext.ref} aria-label={ext.ref}>
						<div className="hub-package__head">
							<strong>
								Optional extension: <code>{ext.ref}</code>
							</strong>
							{ext.version && <span className="version">{ext.version}</span>}
							<PackageBadges kind={ext.kind} lineage={lineageBadge(ext)} tier={ext.tier} />
						</div>
						<p className="hub-pair-note">
							{ext.description} Installing {pkg.ref} never installs {ext.ref}.
							{ext.sha256 ? ` Digest ${ext.sha256.slice(0, 12)}…` : ""}
						</p>
						<div className="hub-companion__actions">
							{ext.copies.map((copy) => {
								const state = copyState(String(copy.state));
								const scope = copy.scope as Scope;
								return (
									<span key={scope}>
										{scopeCopy(scope)} <StatusMark tone={state.tone} label={state.label} />
									</span>
								);
							})}
							<InspectButton
								expanded={extSelected}
								controlsId={`${detailId}-${ext.ref}`}
								label={extSelected ? `Close ${ext.ref} details` : `Inspect ${ext.ref}`}
								onClick={() => onToggleRef(ext.ref)}
							/>
							<TerminalConsent
								summary={`Manage ${ext.ref} in the terminal`}
								steps={terminalSteps(ext, workspaceId !== null)}
							/>
						</div>
						{extSelected && (
							<div className="hub-package__detail" id={`${detailId}-${ext.ref}`}>
								<p>{ext.description || "No extension description supplied."}</p>
								<h4>Extension provenance &amp; consent</h4>
								<FactList facts={packageDetailFacts(ext, hubCompanionNotes(ext, index))} />
							</div>
						)}
					</section>
				);
			})}
			{selected && (
				<div className="hub-package__detail" id={`${detailId}-${pkg.ref}`}>
					<p>{pkg.description || "No package description supplied."}</p>
					<h4>Package provenance &amp; contents</h4>
					<FactList facts={packageDetailFacts(pkg, hubCompanionNotes(pkg, index))} />
					{desktopManaged(pkg) && (
						<p className="panel-note">
							Choose a destination to review the exact files, dependencies and effects before applying a change.
						</p>
					)}
				</div>
			)}
		</li>
	);
}

function InstalledCopyRow({
	entry,
	index,
	compact,
	selected,
	detailId,
	onToggleDetail,
	onReview,
}: {
	entry: InstalledCopyEntry;
	index: CompanionIndex;
	compact: boolean;
	selected: boolean;
	detailId: string;
	onToggleDetail: () => void;
	onReview: (input: Request) => void;
}) {
	const { copy, verified } = entry;
	const key = copyKey(copy);
	const state = copyState(copy.state);
	// Companion notes apply only when the copy's receipt and digest verify against the official catalog row.
	const pairs = verified ? hubCompanionNotes(verified, index) : [];
	const drifted = Boolean(copy.recordedDigest && copy.observedDigest && copy.observedDigest !== copy.recordedDigest);
	return (
		<li aria-label={key} data-selected={selected}>
			<div className="hub-package__identity">
				<div className="hub-package__head">
					<h3>
						{copy.name}
						{copy.version && <span className="version">{copy.version}</span>}
					</h3>
					<PackageBadges
						kind={copy.kind}
						lineage={lineageBadge(verified)}
						tier={verified?.tier}
						extra={[scopeCopy(copy.scope), ...(copy.trust === "foreign" ? ["foreign"] : [])]}
					/>
				</div>
				{verified?.description && <p title={verified.description}>{verified.description}</p>}
				<small>
					{originLabel(copy.origin)}
					{copy.recordedDigest ? ` · digest ${copy.recordedDigest.slice(0, 12)}…` : ""}
					{copy.overriddenBy ? ` · overridden by ${copy.overriddenBy} copy` : ""}
				</small>
				{drifted && (
					<p className="hub-refusal">
						Files changed since install (recorded {copy.recordedDigest?.slice(0, 12)}…, observed{" "}
						{copy.observedDigest?.slice(0, 12)}…).
					</p>
				)}
				{copy.diagnostics.map((diag) => (
					<p className="hub-refusal" key={diag}>
						{diag}
					</p>
				))}
				<InspectButton
					expanded={selected}
					controlsId={`${detailId}-${key}`}
					label={selected ? "Close details" : `Inspect ${copy.name}`}
					onClick={onToggleDetail}
				/>
			</div>
			{(!compact || selected) && (
				<div className="hub-package__copies">
					<div className="hub-copy">
						<span>
							{scopeCopy(copy.scope)} <StatusMark tone={state.tone} label={state.label} />
						</span>
						{desktopManaged(copy) && (
							<CopyActions refName={copy.ref} scope={copy.scope} state={copy.state} onReview={onReview} />
						)}
					</div>
					{copy.kind === "extension" && (
						<TerminalConsent summary="Manage extension in the terminal" steps={copyTerminalSteps(copy)} />
					)}
				</div>
			)}
			{selected && (
				<div className="hub-package__detail" id={`${detailId}-${key}`}>
					<h4>Installed copy facts</h4>
					<FactList facts={copyDetailFacts(entry, pairs)} />
				</div>
			)}
		</li>
	);
}

const INSTALLED_SCOPE_FILTERS: ReadonlyArray<{ id: InstalledFilter; label: string }> = [
	{ id: "all", label: "All installed" },
	{ id: "user", label: "User scope" },
	{ id: "project", label: "Project scope" },
	{ id: "issues", label: "Disabled or issues" },
];

export function HubCatalog({
	client,
	workspaceId,
	packages,
	copies = [],
	discovery,
	filter,
	mode,
	compact = false,
	onReview,
}: {
	client: Client;
	workspaceId: string | null;
	packages: HubPack[];
	copies?: HubCopy[];
	discovery?: CompanionIndex | undefined;
	filter: string;
	mode: "browse" | "installed";
	compact?: boolean;
	onReview?: (() => void) | undefined;
}) {
	const detailId = useId();
	const [search, setSearch] = useSearchParams();
	const [localDiscovery, setLocalDiscovery] = useState<Record<string, string>>({});
	const valueFor = (key: string) => (compact ? localDiscovery[key] : search.get(key));
	const domain = valueFor("domain") ?? "all";
	const kind = valueFor("kind") ?? "all";
	const lineage = valueFor("lineage") ?? "all";
	const rawScope = valueFor("scope");
	const scopeFilter: InstalledFilter =
		rawScope === "user" || rawScope === "project" || rawScope === "issues" ? rawScope : "all";
	const selected = valueFor("package");
	const updateParams = (patch: Record<string, string | null>) => {
		if (compact) {
			setLocalDiscovery((current) => {
				const next = { ...current };
				for (const [key, value] of Object.entries(patch)) {
					if (value) next[key] = value;
					else delete next[key];
				}
				return next;
			});
			return;
		}
		setSearch((current) => {
			let next = current;
			for (const [key, value] of Object.entries(patch)) next = searchWith(next, key, value);
			return next;
		});
	};
	const discover = (key: string, value: string | null) => updateParams({ [key]: value });
	const clearFilters = (keys: readonly string[]) =>
		updateParams(Object.fromEntries(keys.map((key) => [key, null] as const)));
	const browseListRef = useRef<HTMLDivElement>(null);
	const installedListRef = useRef<HTMLUListElement>(null);
	const page = useInventoryWindow(`${workspaceId ?? ""}:${mode}:${domain}:${kind}:${lineage}:${scopeFilter}:${filter}`);
	const [request, setRequest] = useState<Request | null>(null);
	const review = (input: Request) => {
		onReview?.();
		setRequest(input);
	};
	const copyByKey = new Map(copies.map((copy) => [copyKey(copy), copy] as const));
	const installedView =
		mode === "installed"
			? installedCatalogView(copies, packages, { scopeFilter, kind, filter, selected, limit: page.limit }, discovery)
			: null;
	const browseView =
		mode === "browse"
			? browseCatalogView(packages, { domain, kind, lineage, filter, selected, limit: page.limit }, discovery)
			: null;
	const selectionHidden = installedView?.selectionHidden ?? browseView?.selectionHidden ?? false;

	return (
		<>
			{installedView ? (
				<>
					<fieldset className="hub-facets">
						<legend>Scope and state</legend>
						<FacetButtons
							facets={INSTALLED_SCOPE_FILTERS.map((entry) => ({ ...entry, count: installedView.counts[entry.id] }))}
							active={scopeFilter}
							onPick={(id) => discover("scope", id === "all" ? null : id)}
						/>
						{installedView.kinds.length > 2 && (
							<FacetButtons
								facets={installedView.kinds}
								active={kind}
								onPick={(id) => discover("kind", id === "all" ? null : id)}
								prefix="kind-"
							/>
						)}
						{(scopeFilter !== "all" || kind !== "all") && (
							<button type="button" onClick={() => clearFilters(["scope", "kind"])}>
								Clear filters
							</button>
						)}
					</fieldset>
					{!installedView.visible.length && (
						<p>
							{copies.length
								? "No installed copies match these filters."
								: "No packages are installed in user or project scope yet."}
						</p>
					)}
					<p className="hub-result-count" role="status">
						{installedView.visible.length} of {copies.length} installed {copies.length === 1 ? "copy" : "copies"}
					</p>
				</>
			) : (
				browseView && (
					<>
						<fieldset className="hub-facets">
							<legend>Domain</legend>
							<FacetButtons
								facets={browseView.domains}
								active={domain}
								onPick={(id) => discover("domain", id === "all" ? null : id)}
							/>
						</fieldset>
						<fieldset className="hub-facets">
							<legend>Kind &amp; provenance</legend>
							<FacetButtons
								facets={browseView.kinds}
								active={kind}
								onPick={(id) => discover("kind", id === "all" ? null : id)}
								prefix="kind-"
							/>
							{browseView.lineages.length > 2 && (
								<FacetButtons
									facets={browseView.lineages}
									active={lineage}
									onPick={(id) => discover("lineage", id === "all" ? null : id)}
									prefix="lineage-"
								/>
							)}
							{(domain !== "all" || kind !== "all" || lineage !== "all") && (
								<button type="button" onClick={() => clearFilters(["domain", "kind", "lineage"])}>
									Clear filters
								</button>
							)}
						</fieldset>
						{!browseView.visible.length && (
							<p>
								{browseView.totalCatalog
									? "No packages match these filters."
									: "No catalog is configured and nothing is installed."}
							</p>
						)}
						<p className="hub-result-count" role="status">
							{browseView.visible.length} of {browseView.totalCatalog} packages · {browseView.installed} installed
						</p>
					</>
				)
			)}
			{selectionHidden && (
				<p className="panel-note">
					The selected item is outside these filters or is no longer available.{" "}
					<button type="button" onClick={() => discover("package", null)}>
						Clear selection
					</button>
				</p>
			)}
			{installedView ? (
				<>
					<ul className="hub-packages" ref={installedListRef}>
						{installedView.displayed.map((entry) => {
							const key = copyKey(entry.copy);
							const isSelected = selected === key || selected === entry.copy.ref;
							return (
								<InstalledCopyRow
									key={key}
									entry={entry}
									index={installedView.index}
									compact={compact}
									selected={isSelected}
									detailId={detailId}
									onToggleDetail={() => discover("package", isSelected ? null : key)}
									onReview={review}
								/>
							);
						})}
					</ul>
					{installedView.visible.length > 0 && (
						<InventoryMore
							total={installedView.visible.length}
							limit={page.limit}
							label="installed copies"
							list={installedListRef}
							onMore={page.more}
						/>
					)}
				</>
			) : (
				browseView && (
					<>
						<div ref={browseListRef}>
							{browseView.displayedGroups.map((group) => (
								<section className="hub-domain" key={group.id} aria-labelledby={`${detailId}-domain-${group.id}`}>
									<h3 className="hub-domain__heading" id={`${detailId}-domain-${group.id}`}>
										{group.label}{" "}
										<span>{group.results.length < group.total ? `${group.results.length} of ${group.total}` : group.total}</span>
									</h3>
									<ul className="hub-packages">
										{group.results.map((result) => (
											<BrowseRow
												key={result.pkg.ref}
												result={result}
												index={browseView.index}
												copyByKey={copyByKey}
												workspaceId={workspaceId}
												compact={compact}
												selectedRef={selected}
												detailId={detailId}
												onToggleRef={(ref) => discover("package", selected === ref ? null : ref)}
												onReview={review}
											/>
										))}
									</ul>
								</section>
							))}
						</div>
						{browseView.visible.length > 0 && (
							<InventoryMore
								total={browseView.visible.length}
								limit={page.limit}
								label="packages"
								list={browseListRef}
								rowSelector="ul.hub-packages > li"
								onMore={page.more}
							/>
						)}
					</>
				)
			)}
			{request && (
				<PlanDialog
					key={`${request.operation}:${request.scope}:${request.ref}`}
					client={client}
					workspaceId={workspaceId}
					request={request}
					onClose={() => setRequest(null)}
				/>
			)}
		</>
	);
}
