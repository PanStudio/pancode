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
	companionNotes,
	componentSentence,
	copyDetailFacts,
	copyKey,
	copyOperations,
	copyOriginSentence,
	copyState,
	copyTerminalSteps,
	desktopManaged,
	diskSentence,
	effectSentence,
	type HubCopy,
	type HubPack,
	type InstalledFilter,
	installedCatalogView,
	lineageBadge,
	missingScopes,
	type Operation,
	originSentence,
	outcomeHeadline,
	type Plan,
	packageDetailFacts,
	type Scope,
	scopeCopy,
	stepTitle,
	TERMINAL_NOTE,
	terminalSteps,
	verb,
	verifiedCatalogForCopy,
} from "./hub-plan.js";
import "./hub.css";

type Request = { operation: Operation; ref: string; scope: Scope };
type Facet = { id: string; label: string; count: number };

function FacetButtons({
	facets,
	active,
	onPick,
	prefix = "",
}: {
	facets: readonly Facet[];
	active: string;
	onPick: (id: string) => void;
	prefix?: string;
}) {
	return (
		<>
			{facets.map((facet) => (
				<button
					type="button"
					key={`${prefix}${facet.id}`}
					aria-pressed={active === facet.id}
					onClick={() => onPick(facet.id)}
				>
					{facet.label} · {facet.count}
				</button>
			))}
		</>
	);
}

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
					<dl className="hub-facts">
						{step.versions && (step.versions.from || step.versions.to) && (
							<div>
								<dt>Version</dt>
								<dd>
									{step.versions.from && step.versions.to && step.versions.from !== step.versions.to
										? `${step.versions.from} → ${step.versions.to}`
										: (step.versions.to ?? step.versions.from)}
								</dd>
							</div>
						)}
						<div>
							<dt>Writes to</dt>
							<dd>
								<code>{step.destination}</code>
							</dd>
						</div>
						{step.source && (
							<div>
								<dt>Source</dt>
								<dd>
									<code>{step.source.sourceUrl}</code>
									{step.source.sha256 && (
										<small>
											{step.source.staged ? "Staged and verified" : "Not fetched"} · sha256 {step.source.sha256.slice(0, 16)}…
											{step.source.commit ? ` · commit ${step.source.commit.slice(0, 12)}` : ""}
										</small>
									)}
									{(step.source.publisher || step.source.tier || step.source.license) && (
										<small>
											{[
												step.source.publisher ? `publisher ${step.source.publisher}` : null,
												step.source.tier ? `tier ${step.source.tier}` : null,
												step.source.license ?? null,
											]
												.filter(Boolean)
												.join(" · ")}
										</small>
									)}
								</dd>
							</div>
						)}
						{step.content && (
							<div>
								<dt>Provides</dt>
								<dd>
									{step.content.resources.length
										? step.content.resources
												.map((item) => `${item.kind} ${item.name}${item.valid ? "" : " (invalid)"}`)
												.join(", ")
										: "No components"}
									{!step.content.valid && <small>The package did not validate.</small>}
								</dd>
							</div>
						)}
						{!!step.requiredBy?.length && (
							<div>
								<dt>Required by</dt>
								<dd>{step.requiredBy.join(", ")}</dd>
							</div>
						)}
						{!!step.dependencies.requires.length && (
							<div>
								<dt>Requires</dt>
								<dd>
									{step.dependencies.requires.join(", ")}
									{!!step.dependencies.missing.length && <small>Not installed: {step.dependencies.missing.join(", ")}</small>}
									{!!step.dependencies.inactive.length && (
										<small>Installed but inactive: {step.dependencies.inactive.join(", ")}</small>
									)}
								</dd>
							</div>
						)}
						{!!step.dependents.preexisting.length && (
							<div>
								<dt>Already affected</dt>
								<dd>
									{step.dependents.preexisting
										.map((item) => `${item.ref} (${item.scope}): ${item.missing.join(", ")}`)
										.join("; ")}
								</dd>
							</div>
						)}
						{!!step.dependents.newlyBroken.length && (
							<div>
								<dt>Would break</dt>
								<dd>
									{step.dependents.newlyBroken
										.map((item) => `${item.ref} (${item.scope}): ${item.missing.join(", ")}`)
										.join("; ")}
								</dd>
							</div>
						)}
						<div>
							<dt>Recovery</dt>
							<dd>{step.recovery}</dd>
						</div>
					</dl>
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
								<dl className="hub-facts">
									<div>
										<dt>On disk</dt>
										<dd>{diskSentence(outcome)}</dd>
									</div>
									<div>
										<dt>Components</dt>
										<dd>{componentSentence(outcome)}</dd>
									</div>
									{outcome.recovery?.packageBackup && (
										<div>
											<dt>Backup kept</dt>
											<dd>
												<code>{outcome.recovery.packageBackup}</code>
											</dd>
										</div>
									)}
								</dl>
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
	workspaceId,
	compact,
	selectedRef,
	detailId,
	onToggleRef,
	onReview,
}: {
	result: BrowseResult;
	index: CompanionIndex;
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
	const badge = lineageBadge(pkg);
	const pairs = companions.length === 0 ? companionNotes(pkg, index) : [];
	return (
		<li aria-label={pkg.ref} data-selected={anySelected}>
			<div className="hub-package__identity">
				<div className="hub-package__head">
					<h3>
						{pkg.name}
						{pkg.version && <span className="version">{pkg.version}</span>}
					</h3>
					<div className="hub-badges">
						<span className="hub-badge">{pkg.kind}</span>
						{badge && (
							<span className="hub-badge hub-badge--lineage" data-lineage={badge.kind}>
								{badge.label}
							</span>
						)}
						{pkg.tier && <span className="hub-badge">{pkg.tier}</span>}
					</div>
				</div>
				<p title={pkg.description || undefined}>{pkg.description || "No description."}</p>
				<small>
					{originSentence(pkg)}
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
				<button
					type="button"
					className="hub-inspect"
					aria-expanded={selected}
					aria-controls={selected ? `${detailId}-${pkg.ref}` : undefined}
					onClick={() => onToggleRef(pkg.ref)}
				>
					{selected ? "Close details" : `Inspect ${pkg.name}`}
				</button>
			</div>
			{(!compact || anySelected) && (
				<div className="hub-package__copies">
					{!pkg.copies.length && <StatusMark tone="neutral" label="Not installed" />}
					{pkg.copies.map((copy) => {
						const state = copyState(String(copy.state));
						const scope = copy.scope as Scope;
						return (
							<div className="hub-copy" key={scope}>
								<span>
									{scopeCopy(scope)} <StatusMark tone={state.tone} label={state.label} />
								</span>
								{desktopManaged(pkg) && (
									<span className="hub-copy__actions">
										{copyOperations(String(copy.state)).map((operation) => (
											<button
												type="button"
												key={operation}
												aria-label={`${verb(operation)} the ${scope} copy of ${pkg.ref}`}
												onClick={() => onReview({ operation, ref: pkg.ref, scope })}
											>
												{verb(operation)}
											</button>
										))}
									</span>
								)}
							</div>
						);
					})}
					{pkg.kind === "extension" && (
						<details className="hub-terminal">
							<summary>Manage extension in the terminal</summary>
							<p className="panel-note">{TERMINAL_NOTE}</p>
							<ul>
								{terminalSteps(pkg, workspaceId !== null).map((step) => (
									<li key={step.command}>
										{step.label}: <code>{step.command}</code>
									</li>
								))}
							</ul>
						</details>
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
				const extBadge = lineageBadge(ext);
				const extSelected = selectedRef === ext.ref;
				return (
					<section className="hub-companion" key={ext.ref} aria-label={ext.ref}>
						<div className="hub-package__head">
							<strong>
								Optional extension: <code>{ext.ref}</code>
							</strong>
							{ext.version && <span className="version">{ext.version}</span>}
							<div className="hub-badges">
								<span className="hub-badge">{ext.kind}</span>
								{extBadge && (
									<span className="hub-badge hub-badge--lineage" data-lineage={extBadge.kind}>
										{extBadge.label}
									</span>
								)}
								{ext.tier && <span className="hub-badge">{ext.tier}</span>}
							</div>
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
							<button
								type="button"
								className="hub-inspect"
								aria-expanded={extSelected}
								aria-controls={extSelected ? `${detailId}-${ext.ref}` : undefined}
								onClick={() => onToggleRef(ext.ref)}
							>
								{extSelected ? `Close ${ext.ref} details` : `Inspect ${ext.ref}`}
							</button>
							<details className="hub-terminal">
								<summary>Manage {ext.ref} in the terminal</summary>
								<p className="panel-note">{TERMINAL_NOTE}</p>
								<ul>
									{terminalSteps(ext, workspaceId !== null).map((step) => (
										<li key={step.command}>
											{step.label}: <code>{step.command}</code>
										</li>
									))}
								</ul>
							</details>
						</div>
						{extSelected && (
							<div className="hub-package__detail" id={`${detailId}-${ext.ref}`}>
								<p>{ext.description || "No extension description supplied."}</p>
								<h4>Extension provenance &amp; consent</h4>
								<dl className="hub-facts">
									{packageDetailFacts(ext, companionNotes(ext, index)).map((fact) => (
										<div key={`${fact.label}:${fact.value}`}>
											<dt>{fact.label}</dt>
											<dd>{fact.code ? <code>{fact.value}</code> : fact.value}</dd>
										</div>
									))}
								</dl>
							</div>
						)}
					</section>
				);
			})}
			{selected && (
				<div className="hub-package__detail" id={`${detailId}-${pkg.ref}`}>
					<p>{pkg.description || "No package description supplied."}</p>
					<h4>Package provenance &amp; contents</h4>
					<dl className="hub-facts">
						{packageDetailFacts(pkg, companionNotes(pkg, index)).map((fact) => (
							<div key={`${fact.label}:${fact.value}`}>
								<dt>{fact.label}</dt>
								<dd>{fact.code ? <code>{fact.value}</code> : fact.value}</dd>
							</div>
						))}
					</dl>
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
	copy,
	index,
	compact,
	selected,
	detailId,
	onToggleDetail,
	onReview,
}: {
	copy: HubCopy;
	index: CompanionIndex;
	compact: boolean;
	selected: boolean;
	detailId: string;
	onToggleDetail: () => void;
	onReview: (input: Request) => void;
}) {
	const key = copyKey(copy);
	const state = copyState(copy.state);
	const verified = verifiedCatalogForCopy(copy, index);
	const badge = lineageBadge(verified);
	const pairs = companionNotes(
		{ kind: copy.kind, name: copy.name, ...(verified?.plugin ? { plugin: verified.plugin } : {}) },
		index,
	);
	const drifted = Boolean(copy.recordedDigest && copy.observedDigest && copy.observedDigest !== copy.recordedDigest);
	return (
		<li aria-label={key} data-selected={selected}>
			<div className="hub-package__identity">
				<div className="hub-package__head">
					<h3>
						{copy.name}
						{copy.version && <span className="version">{copy.version}</span>}
					</h3>
					<div className="hub-badges">
						<span className="hub-badge">{copy.kind}</span>
						<span className="hub-badge">{scopeCopy(copy.scope)}</span>
						{badge && (
							<span className="hub-badge hub-badge--lineage" data-lineage={badge.kind}>
								{badge.label}
							</span>
						)}
						{verified?.tier && <span className="hub-badge">{verified.tier}</span>}
						{copy.trust === "foreign" && <span className="hub-badge">foreign</span>}
					</div>
				</div>
				{verified?.description && <p title={verified.description}>{verified.description}</p>}
				<small>
					{copyOriginSentence(copy.origin)}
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
				<button
					type="button"
					className="hub-inspect"
					aria-expanded={selected}
					aria-controls={selected ? `${detailId}-${key}` : undefined}
					onClick={onToggleDetail}
				>
					{selected ? "Close details" : `Inspect ${copy.name}`}
				</button>
			</div>
			{(!compact || selected) && (
				<div className="hub-package__copies">
					<div className="hub-copy">
						<span>
							{scopeCopy(copy.scope)} <StatusMark tone={state.tone} label={state.label} />
						</span>
						{desktopManaged(copy) && (
							<span className="hub-copy__actions">
								{copyOperations(copy.state).map((operation) => (
									<button
										type="button"
										key={operation}
										aria-label={`${verb(operation)} the ${copy.scope} copy of ${copy.ref}`}
										onClick={() => onReview({ operation, ref: copy.ref, scope: copy.scope })}
									>
										{verb(operation)}
									</button>
								))}
							</span>
						)}
					</div>
					{copy.kind === "extension" && (
						<details className="hub-terminal">
							<summary>Manage extension in the terminal</summary>
							<p className="panel-note">{TERMINAL_NOTE}</p>
							<ul>
								{copyTerminalSteps(copy).map((step) => (
									<li key={step.command}>
										{step.label}: <code>{step.command}</code>
									</li>
								))}
							</ul>
						</details>
					)}
				</div>
			)}
			{selected && (
				<div className="hub-package__detail" id={`${detailId}-${key}`}>
					<h4>Installed copy facts</h4>
					<dl className="hub-facts">
						{copyDetailFacts(copy, verified, pairs).map((fact) => (
							<div key={`${fact.label}:${fact.value}`}>
								<dt>{fact.label}</dt>
								<dd>{fact.code ? <code>{fact.value}</code> : fact.value}</dd>
							</div>
						))}
					</dl>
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
	filter,
	mode,
	compact = false,
	onReview,
}: {
	client: Client;
	workspaceId: string | null;
	packages: HubPack[];
	copies?: HubCopy[];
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
	const discover = (key: string, value: string | null) => {
		if (compact) {
			setLocalDiscovery((current) => {
				const next = { ...current };
				if (value) next[key] = value;
				else delete next[key];
				return next;
			});
			return;
		}
		setSearch((current) => searchWith(current, key, value));
	};
	const clearFilters = (keys: readonly string[]) => {
		if (compact) {
			setLocalDiscovery((current) => {
				const next = { ...current };
				for (const key of keys) delete next[key];
				return next;
			});
			return;
		}
		setSearch((current) => {
			const next = new URLSearchParams(current);
			for (const key of keys) next.delete(key);
			return next;
		});
	};
	const browseListRef = useRef<HTMLDivElement>(null);
	const installedListRef = useRef<HTMLUListElement>(null);
	const page = useInventoryWindow(`${workspaceId ?? ""}:${mode}:${domain}:${kind}:${lineage}:${scopeFilter}:${filter}`);
	const [request, setRequest] = useState<Request | null>(null);
	const review = (input: Request) => {
		onReview?.();
		setRequest(input);
	};
	const installedView =
		mode === "installed"
			? installedCatalogView(copies, packages, { scopeFilter, kind, filter, selected, limit: page.limit })
			: null;
	const browseView =
		mode === "browse"
			? browseCatalogView(packages, { domain, kind, lineage, filter, selected, limit: page.limit })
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
						{installedView.displayed.map((copy) => {
							const key = copyKey(copy);
							return (
								<InstalledCopyRow
									key={key}
									copy={copy}
									index={installedView.index}
									compact={compact}
									selected={selected === key || selected === copy.ref}
									detailId={detailId}
									onToggleDetail={() => discover("package", selected === key || selected === copy.ref ? null : key)}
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
										{group.label} <span>{group.results.length}</span>
									</h3>
									<ul className="hub-packages">
										{group.results.map((result) => (
											<BrowseRow
												key={result.pkg.ref}
												result={result}
												index={browseView.index}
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
