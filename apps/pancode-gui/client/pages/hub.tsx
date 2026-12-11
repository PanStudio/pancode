// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useId, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import { type Client, emptyInput } from "../api/client.js";
import { Facts } from "../design/facts.js";
import { PanelEmpty, PanelHeading } from "../design/panel.js";
import { emptyState, PANELS } from "../design/panel-model.js";
import { RetryAlert } from "../design/run-inspection.js";
import { StatusMark } from "../design/status.js";
import { InventoryMore } from "../interaction/InventoryMore.js";
import { useInventoryWindow } from "../interaction/use-inventory-window.js";
import { useRevealCurrent } from "../interaction/use-reveal-current.js";
import { liveSearchWith, useSearchDraft } from "../shell/use-search-draft.js";
import { HubCatalog } from "./hub-catalog.js";
import {
	type Agent,
	agentCard,
	HUB_VIEWS,
	type HubViewTab,
	hubContextCopy,
	hubEntries,
	hubSectionRead,
	hubSource,
	hubViewTabLabel,
	hubVisible,
	INSTALLED_SECTIONS,
	type InstalledSection,
	installedSectionLabel,
	type Resource,
	resourceDetails,
	skillCard,
	tabAfterKey,
} from "./hub-model.js";
import { browseDiscoveryCount } from "./hub-plan.js";
import { useWorkspaceSelection, WorkspacePicker } from "./workspace-selection.js";
import "./settings.css";

function ResourceBody({ collection, value }: { collection: string; value: unknown }) {
	const detail = resourceDetails(collection, value);
	return (
		<>
			<p>{detail.explanation}</p>
			<CardFacts facts={detail.facts} />
			{!!detail.notes.length && (
				<ul>
					{detail.notes.map((note) => (
						<li key={note}>{note}</li>
					))}
				</ul>
			)}
			<details>
				<summary>Source and configuration</summary>
				<Facts
					value={value}
					order={["availability", "reason", "source", "owner", "origin", "path"]}
					hide={["key", "name", "description"]}
				/>
			</details>
		</>
	);
}

function CardFacts({ facts }: { facts: { label: string; value: string; absent?: true }[] }) {
	return (
		<dl className="facts">
			{facts.map((fact) => (
				<div className="fact" key={fact.label}>
					<dt>{fact.label}</dt>
					<dd data-tone={fact.absent ? "absent" : undefined}>{fact.value}</dd>
				</div>
			))}
		</dl>
	);
}

function AgentBody({ agent }: { agent: Agent }) {
	const card = agentCard(agent);
	return (
		<>
			<CardFacts facts={card.facts} />
			{!!card.skills.length && (
				<div className="hub-bound">
					<span>Bound skills</span>
					<ul className="fact__chips">
						{card.skills.map((skill) => (
							<li key={skill}>{skill}</li>
						))}
					</ul>
				</div>
			)}
			<details>
				<summary>Declared tool surfaces · {card.tools.length}</summary>
				{card.tools.length ? (
					<ul className="fact__chips">
						{card.tools.map((tool) => (
							<li key={tool}>{tool}</li>
						))}
					</ul>
				) : (
					<PanelEmpty>This agent declares no tool surface.</PanelEmpty>
				)}
			</details>
			<p className="panel-note">{card.footer.join(" · ")}</p>
			<details>
				<summary>Source and configuration</summary>
				<Facts value={agent} hide={["id", "name", "description", "skills", "tools"]} />
			</details>
		</>
	);
}

function SkillBody({ skill }: { skill: Resource }) {
	const card = skillCard(skill);
	return (
		<>
			<StatusMark tone={card.reachable ? "success" : "neutral"} label={card.mark} />
			<p>{card.reach}</p>
			{skill.reason && <p className="panel-note">{skill.reason}</p>}
			<CardFacts facts={card.facts} />
			<p className="panel-note">{card.footer.join(" · ")}</p>
			<details>
				<summary>Source and configuration</summary>
				<Facts
					value={skill}
					order={["availability", "reason", "source", "owner", "origin", "path"]}
					hide={["key", "name", "description"]}
				/>
			</details>
		</>
	);
}

const SECTION_PURPOSE: Record<InstalledSection, string> = {
	Packages:
		"Installed copies for you and this project, including disabled, overridden, untrusted, damaged, and catalog-removed copies.",
	Skills: "Reusable procedures resolved for this workspace and whether PanCode can load them.",
	Agents: "Specialists PanCode can assign work to, with their declared tools, skills, and budgets.",
	Prompts: "Saved starting points for conversations and common tasks.",
	Playbooks: "Saved workflows the fleet runs across steps or specialists.",
	Extensions: "Installed extensions and their admission state. Consent and lifecycle stay in the terminal.",
	Verifiers: "Checks PanCode discovered for this workspace. Viewing this list does not run them.",
};

export function HubPage({
	client,
	compact = false,
	workspaceId,
	onReview,
}: {
	client: Client;
	compact?: boolean;
	workspaceId?: string | undefined;
	onReview?: (() => void) | undefined;
}) {
	const selection = useWorkspaceSelection(client);
	const id = workspaceId ?? selection.id;
	const [search, setSearch] = useSearchParams();
	const [localDiscovery, setLocalDiscovery] = useState<{
		view: HubViewTab;
		section: InstalledSection;
		q: string;
	}>({ view: "Browse", section: "Packages", q: "" });
	const activeView: HubViewTab = compact
		? localDiscovery.view
		: (HUB_VIEWS.find((name) => name.toLowerCase() === search.get("view")) ?? "Browse");
	const activeSection: InstalledSection = compact
		? localDiscovery.section
		: (INSTALLED_SECTIONS.find((name) => name.toLowerCase() === search.get("section")) ?? "Packages");
	const filter = compact ? localDiscovery.q : (search.get("q") ?? "");
	const tabId = useId();
	const viewBar = useRevealCurrent<HTMLDivElement>(activeView);
	const list = useRef<HTMLDivElement>(null);
	const page = useInventoryWindow(`${id ?? ""}:${activeView}:${activeSection}:${filter}`);
	const searchBox = useSearchDraft(filter, (query) => {
		if (compact) {
			setLocalDiscovery((current) => ({ ...current, q: query }));
			return;
		}
		const next = liveSearchWith("q", query);
		next.set("view", activeView.toLowerCase());
		if (activeView === "Installed") next.set("section", activeSection.toLowerCase());
		setSearch(next, { replace: true });
	});
	const switchView = (view: HubViewTab, section: InstalledSection = activeSection, query = "", replace = false) => {
		if (compact) {
			setLocalDiscovery({ view, section, q: query });
			return;
		}
		setSearch(
			(current) => {
				const next = new URLSearchParams(current);
				next.set("view", view.toLowerCase());
				if (view === "Installed") next.set("section", section.toLowerCase());
				else next.delete("section");
				if (query) next.set("q", query);
				else next.delete("q");
				if (view !== activeView || section !== activeSection) {
					for (const key of ["package", "domain", "kind", "lineage", "scope"]) next.delete(key);
				}
				return next;
			},
			{ replace },
		);
	};
	const resolved = !!workspaceId || (!selection.workspaces.isPending && !selection.missing);
	const context = hubContextCopy(!!id);
	const inventory = useQuery({
		queryKey: ["hub", id],
		enabled: resolved,
		queryFn: () =>
			id ? client.call(routes.hub, { ...emptyInput, params: { id } }) : client.call(routes.installationHub, emptyInput),
	});
	const agents = useQuery({
		queryKey: ["hub-agents", id],
		enabled: resolved && activeView === "Installed",
		queryFn: () =>
			id
				? client.call(routes.hubAgents, { ...emptyInput, params: { id } })
				: client.call(routes.installationHubAgents, emptyInput),
	});
	const extensions = useQuery({
		queryKey: ["hub-extensions", id],
		enabled: resolved && activeView === "Installed",
		queryFn: () =>
			id
				? client.call(routes.hubExtensions, { ...emptyInput, params: { id } })
				: client.call(routes.installationHubExtensions, emptyInput),
	});
	const verifiers = useQuery({
		queryKey: ["hub-verifiers", id],
		enabled: !!id && activeView === "Installed",
		queryFn: () => client.call(routes.hubVerifiers, { ...emptyInput, params: { id } }),
	});
	const entries = hubEntries({
		resources: inventory.data?.resources,
		agents: agents.data?.agents,
		extensions: extensions.data?.extensions,
		checks: verifiers.data?.checks,
	});
	const reads = { inventory, agents, extensions, verifiers };
	const source = activeView === "Browse" ? inventory : reads[hubSource(activeSection)];
	const showResources = activeView === "Installed" && activeSection !== "Packages";
	const visible = showResources ? hubVisible(activeSection, entries, filter) : [];
	const browseCount = inventory.data ? browseDiscoveryCount(inventory.data.packages) : undefined;
	const installedCount = inventory.data?.copies.length;
	const tabs = useRef(new Map<HubViewTab, HTMLButtonElement>());
	const onTabKey = (event: KeyboardEvent) => {
		const next = tabAfterKey(HUB_VIEWS, activeView, event.key);
		if (!next) return;
		event.preventDefault();
		switchView(next, activeSection, "");
		tabs.current.get(next)?.focus();
	};
	return (
		<section className="hub-page">
			{!compact && <PanelHeading panel={PANELS.hub} level={1} />}
			{!workspaceId && <WorkspacePicker selection={selection} purpose="installation" />}
			{!compact && <p>{context.intro}</p>}
			<div ref={viewBar} className="settings-tabs" role="tablist" aria-label="Hub views" onKeyDown={onTabKey}>
				{HUB_VIEWS.map((name) => (
					<button
						type="button"
						role="tab"
						key={name}
						id={`${tabId}-hub-view-${name}`}
						aria-selected={activeView === name}
						aria-controls={`${tabId}-hub-panel`}
						tabIndex={activeView === name ? 0 : -1}
						ref={(node) => {
							if (node) tabs.current.set(name, node);
							else tabs.current.delete(name);
						}}
						onClick={() => switchView(name, activeSection, "")}
					>
						{hubViewTabLabel(
							name,
							{
								loaded: !!inventory.data,
								failed: inventory.isError,
								totalPackages: browseCount,
								installedPackages: installedCount,
							},
							resolved,
						)}
					</button>
				))}
			</div>
			<div role="tabpanel" id={`${tabId}-hub-panel`} aria-labelledby={`${tabId}-hub-view-${activeView}`}>
				{!compact && <h2>{activeView === "Browse" ? "Browse packages by domain" : `Installed · ${activeSection}`}</h2>}
				{!compact && (
					<p>
						{activeView === "Browse"
							? "Skills, plugins, and extensions grouped by what they help you do. Changes are planned first, shown to you, and only then applied."
							: SECTION_PURPOSE[activeSection]}
					</p>
				)}
				{activeView === "Installed" && (
					<fieldset className="hub-facets">
						<legend className="sr-only">Installed sections</legend>
						{INSTALLED_SECTIONS.map((section) => {
							const query = reads[hubSource(section)];
							return (
								<button
									type="button"
									key={section}
									aria-pressed={activeSection === section}
									onClick={() => switchView("Installed", section, "")}
								>
									{installedSectionLabel(
										section,
										{ loaded: !!query.data, failed: query.isError, installedPackages: installedCount, entries },
										{ workspace: !!id, resolved },
									)}
								</button>
							);
						})}
					</fieldset>
				)}
				<label className="settings-filter">
					Search {activeView === "Browse" ? "packages" : activeSection.toLowerCase()}
					<input
						type="search"
						value={searchBox.value}
						onChange={searchBox.onChange}
						placeholder={
							activeView === "Browse" ? "Domain, name, provenance, component, or description" : "Name, description, or source"
						}
					/>
				</label>
				{activeView === "Installed" && activeSection === "Verifiers" && !id && resolved && (
					<PanelEmpty>Verifiers are the checks of one project. Open a project to discover its checks.</PanelEmpty>
				)}
				{source.isPending && (activeView === "Browse" ? resolved : hubSectionRead(activeSection, !!id, resolved)) && (
					<p role="status">Reading {activeView === "Browse" ? "catalog" : activeSection.toLowerCase()}…</p>
				)}
				{source.error && <RetryAlert retry={() => void source.refetch()}>{source.error.message}</RetryAlert>}
				{inventory.data && Object.values(inventory.data.truncated).some(Boolean) && (
					<PanelEmpty>
						This inventory is incomplete. Search and filters cover only the records returned by the server.
					</PanelEmpty>
				)}
				{activeView === "Installed" && activeSection === "Verifiers" && verifiers.data && (
					<>
						{verifiers.data.discovery === "blocked" && (
							<p role="status">
								Check discovery is blocked: {verifiers.data.blockedBy}. {verifiers.data.rejection} {verifiers.data.rejectedAt}
							</p>
						)}
						{verifiers.data.checksTruncated && <PanelEmpty>{emptyState.bounded("checks", "Later")}</PanelEmpty>}
						{!!verifiers.data.diagnosticCount && (
							<p>
								{verifiers.data.diagnosticCount} discovery{" "}
								{verifiers.data.diagnosticCount === 1 ? "diagnostic was" : "diagnostics were"} reported.
							</p>
						)}
					</>
				)}
				{activeView === "Browse" && inventory.data && (
					<HubCatalog
						key={`browse:${id ?? ""}`}
						client={client}
						workspaceId={id || null}
						packages={inventory.data.packages}
						filter={filter}
						mode="browse"
						compact={compact}
						onReview={onReview}
					/>
				)}
				{activeView === "Installed" && activeSection === "Packages" && inventory.data && (
					<HubCatalog
						key={`installed:${id ?? ""}`}
						client={client}
						workspaceId={id || null}
						packages={inventory.data.packages}
						copies={inventory.data.copies}
						filter={filter}
						mode="installed"
						compact={compact}
						onReview={onReview}
					/>
				)}
				{showResources && source.data && !visible.length && (
					<PanelEmpty>
						{filter ? (
							<>
								No matches. Try a different search.{" "}
								<button type="button" onClick={() => switchView("Installed", activeSection, "")}>
									Clear search
								</button>
							</>
						) : (
							emptyState.emptyStore(activeSection.toLowerCase().replace(/s$/u, ""), context.where)
						)}
					</PanelEmpty>
				)}
				{showResources && source.data && (
					<p className="hub-result-count" role="status">
						{visible.length} of {entries[activeSection].length} {activeSection.toLowerCase()} · {context.inventory}
					</p>
				)}
				{showResources && (
					<div className="hub-resources" ref={list} data-searching={filter ? "" : undefined}>
						{visible.slice(0, page.limit).map((row) => (
							<article className="hub-resource" key={row.id}>
								<div className="hub-resource__identity">
									<h3>{row.name}</h3>
									<p>{row.description}</p>
									<small>{row.state}</small>
								</div>
								<details className="hub-resource__details">
									<summary>Inspect {row.name}</summary>
									{row.agent ? (
										<AgentBody agent={row.agent} />
									) : row.skill ? (
										<SkillBody skill={row.skill} />
									) : (
										<ResourceBody collection={activeSection} value={row.detail} />
									)}
								</details>
							</article>
						))}
					</div>
				)}
				{showResources && visible.length > 0 && (
					<InventoryMore
						total={visible.length}
						limit={page.limit}
						label={activeSection.toLowerCase()}
						list={list}
						onMore={page.more}
					/>
				)}
				{!!inventory.data?.diagnostics.length && (
					<details className="trace-panel">
						<summary>Hub discovery notes</summary>
						<ul>
							{inventory.data.diagnostics.map((message) => (
								<li key={message}>{message}</li>
							))}
						</ul>
					</details>
				)}
			</div>
		</section>
	);
}
