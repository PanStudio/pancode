// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The hub: one full-screen browser with a domain-first Browse view for
 * installable packages and a separate Installed view for installed copies and
 * usable components. Every lifecycle change goes through a plan review before
 * anything is written.
 */

import { onPresentationTierChange } from "../../core/presentation-tier.js";
import { HUB_DOMAINS, HUB_LINEAGE_KINDS, hubDomainLabel, hubLineageLabel } from "../../core/views/hub-words.js";
import type {
	HubCategory,
	HubCopyInspection,
	HubDomain,
	HubInventory,
	HubInventoryOptions,
	HubLineageKind,
	HubOperation,
} from "../../domains/hub/index.js";
import { type HubPairs, inspectHubCopy, readHubInventory, readHubPairs } from "../../domains/hub/index.js";
import type { applyHubImport, planHubImport } from "../../domains/interop/index.js";
import type { PluginScope } from "../../domains/plugins/types.js";
import type { OverlayHandle, TUI } from "../../engine/tui.js";
import type { NoticeLevel } from "../command-output.js";
import { GLYPH } from "../theme/index.js";
import type { HubActionPort } from "./hub-actions.js";
import { createHubModalFlows } from "./hub-modals.js";
import {
	buildHubRows,
	type HubMode,
	type HubRowSet,
	type HubRowSubject,
	type HubView,
	hubRowActions,
	hubStatusLine,
	hubUseInvocation,
} from "./hub-model.js";
import type { openHubImportOverlay, openHubReviewOverlay } from "./hub-review.js";
import { refWords } from "./hub-words.js";
import { type ListOverlayHandle, openListOverlay } from "./list-overlay.js";
import type { ListOverlayItem, ListOverlayTab } from "./list-overlay-model.js";

const HUB_TITLE = "Hub";
const SELECTOR_CYCLE: ReadonlyArray<HubCategory | undefined> = [
	undefined,
	"skill",
	"plugin",
	"extension",
	"agent",
	"prompt",
	"playbook",
];

const HUB_EMPTY_BROWSE = "No installable packages match the current filters.";
const HUB_EMPTY_BROWSE_REMEDY =
	"Press d, f or l to adjust filters, b for Installed, register a local package with pancode hub register <path>, import one with /hub import <path>, or press o to adopt from another local agent.";
const HUB_EMPTY_INSTALLED =
	"Nothing matching the current filter is installed or loaded in this project or for your user.";
const HUB_EMPTY_INSTALLED_REMEDY = "Press b to browse installable packages by domain, or f to adjust the filter.";
const HUB_READ_FAILED_REMEDY = "Press r to read the hub again; n opens the notices.";

export interface HubOverlayDeps {
	lifecycle: HubActionPort;
	setEditorText: (text: string) => void;
	notice: (level: NoticeLevel, text: string) => void;
	onClose: () => void;
	initialMode?: HubMode;
	initialSelector?: HubCategory;
	initialDomain?: HubDomain;
	initialScope?: PluginScope;
	/** A package ref or resource key to select on open, from `/hub inspect <ref>`. */
	focus?: string;
	/** An operation to review immediately on the focused row, from `/hub install <ref>`. */
	intent?: HubOperation;
	/** A path or URL to import, from `/hub import <path-or-url>`. */
	importSource?: string;
	cwd?: string;
	openFleetRun?: (name: string) => void;
	openImport?: () => void;
	readInventory?: (options: HubInventoryOptions) => HubInventory;
	inspectCopy?: (ref: string, options: { cwd?: string; scope?: PluginScope }) => HubCopyInspection;
	openReview?: typeof openHubReviewOverlay;
	columns?: () => number;
	openImportReview?: typeof openHubImportOverlay;
	openList?: typeof openListOverlay;
	planImport?: typeof planHubImport;
	applyImport?: typeof applyHubImport;
	scheduleInitial?: (run: () => void) => void;
}

function subjectEnabled(
	subject: HubRowSubject,
	scope: PluginScope,
	copies: HubInventory["copies"],
): boolean | undefined {
	if (subject.kind === "copy") return subject.copy.enabled;
	if (subject.kind === "member") return subject.owner.enabled;
	if (subject.kind === "component") return true;
	if (subject.kind === "package") {
		const here = subject.record.copies.find((copy) => copy.scope === scope);
		if (here === undefined) return undefined;
		const copy = copies.find((item) => item.ref === subject.record.ref && item.scope === scope);
		return copy?.enabled ?? here.state !== "disabled";
	}
	return undefined;
}

function defaultHubScope(inv: HubInventory, focus?: string, intent?: HubOperation): PluginScope {
	// Resolve an unpinned scope from the focused target's installed copy before falling back across the whole inventory.
	if (focus && intent !== "install") {
		const copyMatches = inv.copies.filter((copy) => copy.ref === focus || copy.name === focus);
		const targetScopes =
			copyMatches.length > 0
				? copyMatches
				: inv.resources.flatMap((resource) =>
						(resource.key === focus || resource.name === focus) && resource.owner
							? [{ scope: resource.owner.scope, effective: resource.availability === "available" }]
							: [],
					);
		if (targetScopes.length > 0) {
			const effective = targetScopes.find((entry) => entry.effective)?.scope;
			if (effective) return effective;
			return targetScopes.some((entry) => entry.scope === "user") ? "user" : (targetScopes[0]?.scope ?? "user");
		}
	}
	const scopes = new Set<string>([
		...inv.copies.map((copy) => copy.scope),
		...inv.resources.flatMap((resource) => (resource.owner ? [resource.owner.scope] : [])),
	]);
	return scopes.has("user") ? "user" : scopes.has("project") ? "project" : "user";
}

function cycleNext<T>(values: ReadonlyArray<T>, current: T): T {
	const index = values.indexOf(current);
	return values[(index + 1) % values.length] as T;
}

function findFocusRow(set: HubRowSet, focus: string, scope: PluginScope): string | undefined {
	let fallback: string | undefined;
	for (const [id, subject] of set.subjects.entries()) {
		if (subject.kind === "copy" && (subject.copy.ref === focus || subject.copy.name === focus)) {
			if (subject.copy.scope === scope) return id;
			fallback ??= id;
		} else if (subject.kind === "package" && (subject.record.ref === focus || subject.record.name === focus)) {
			return id;
		} else if (subject.kind === "component" && (subject.resource.key === focus || subject.resource.name === focus)) {
			if (subject.resource.owner?.scope === scope) return id;
			fallback ??= id;
		} else if (id === focus) {
			return id;
		}
	}
	return fallback;
}

export function openHubOverlay(tui: TUI, deps: HubOverlayDeps): OverlayHandle {
	const cwd = deps.cwd ?? process.cwd();
	const read = deps.readInventory ?? readHubInventory;
	const inspect = deps.inspectCopy ?? inspectHubCopy;
	const columns = deps.columns ?? (() => (typeof process.stdout.columns === "number" ? process.stdout.columns : 100));

	const view: HubView = {
		mode: deps.initialMode ?? "browse",
		scope: deps.initialScope ?? "user",
		...(deps.initialSelector ? { selector: deps.initialSelector } : {}),
		...(deps.initialDomain ? { domain: deps.initialDomain } : {}),
	};

	let closed = false;
	let inventoryCache: HubInventory | null = null;
	let pairsCache: HubPairs | null | undefined;
	let inspectionCache: { ref: string; scope?: PluginScope; inspection: HubCopyInspection } | null = null;
	let failure: string | undefined;

	const inventory = (): HubInventory => {
		if (inventoryCache) return inventoryCache;
		try {
			inventoryCache = read({ cwd });
			failure = undefined;
		} catch (error) {
			failure = `The hub read failed: ${error instanceof Error ? error.message : String(error)}`;
			inventoryCache = {
				version: 1,
				generatedAt: new Date().toISOString(),
				cwd,
				audience: "operator",
				packages: [],
				copies: [],
				resources: [],
				diagnostics: [],
				truncated: { packages: false, copies: false, resources: false },
			};
		}
		return inventoryCache;
	};

	const pairs = (): HubPairs | undefined => {
		if (pairsCache === undefined) {
			try {
				pairsCache = readHubPairs({ cwd });
			} catch {
				pairsCache = null;
			}
		}
		return pairsCache ?? undefined;
	};

	const invalidate = (): void => {
		inventoryCache = null;
		pairsCache = undefined;
		inspectionCache = null;
	};

	if (deps.initialScope === undefined && deps.intent !== "install" && deps.importSource === undefined) {
		view.scope = defaultHubScope(inventory(), deps.focus, deps.intent);
	}

	const inspection = (): HubCopyInspection | undefined => {
		const member = view.member;
		if (!member) return undefined;
		if (inspectionCache && inspectionCache.ref === member.ref && inspectionCache.scope === member.scope)
			return inspectionCache.inspection;
		try {
			const result = inspect(member.ref, { cwd, ...(member.scope ? { scope: member.scope } : {}) });
			inspectionCache = { ref: member.ref, ...(member.scope ? { scope: member.scope } : {}), inspection: result };
			return result;
		} catch (error) {
			deps.notice("error", `${refWords(member.ref)}: ${error instanceof Error ? error.message : String(error)}`);
			view.member = undefined;
			return undefined;
		}
	};

	let rowSet: HubRowSet = { items: [], subjects: new Map(), notices: 0, truncated: false };
	const rowsFor = (mode: HubMode): ListOverlayItem[] => {
		const scoped: HubView = { ...view, mode, ...(mode !== view.mode ? { member: undefined } : {}) };
		const set = buildHubRows({
			inventory: inventory(),
			view: scoped,
			pairs: pairs(),
			...(mode === view.mode && view.member ? { inspection: inspection() } : {}),
			...(failure ? { failure } : {}),
		});
		if (mode === view.mode) rowSet = set;
		return set.items.filter((item) => set.subjects.get(item.id)?.kind !== "notice");
	};

	const baseCount = (mode: HubMode): number => {
		const set = buildHubRows({
			inventory: inventory(),
			view: { ...view, mode, member: undefined },
			pairs: pairs(),
			...(failure ? { failure } : {}),
		});
		return set.items.length - set.notices;
	};

	const tabs: ListOverlayTab[] = (
		[
			{ id: "browse", label: "Browse" },
			{ id: "installed", label: "Installed" },
		] as const
	).map((tab) => ({
		id: tab.id,
		label: tab.label,
		items: () => rowsFor(tab.id),
		countLabel: (count) => {
			const unit = view.member && tab.id === view.mode ? "member" : tab.id === "browse" ? "package" : "entry";
			return `${count} ${count === 1 ? unit : unit === "entry" ? "entries" : `${unit}s`}`;
		},
		count: (rows) => (view.member && tab.id === view.mode ? baseCount(tab.id) : rows.length),
	}));

	let handle: ListOverlayHandle;

	const selected = (item: ListOverlayItem | undefined): HubRowSubject | undefined =>
		item ? rowSet.subjects.get(item.id) : undefined;

	const redraw = (keepSelection?: string): void => {
		if (closed) return;
		invalidate();
		handle.refreshTabs();
		if (keepSelection) handle.selectById(keepSelection);
	};

	const modals = createHubModalFlows({
		tui,
		cwd,
		view,
		lifecycle: deps.lifecycle,
		notice: deps.notice,
		columns,
		...(deps.openReview ? { openReview: deps.openReview } : {}),
		...(deps.openImportReview ? { openImportReview: deps.openImportReview } : {}),
		...(deps.openList ? { openList: deps.openList } : {}),
		...(deps.planImport ? { planImport: deps.planImport } : {}),
		...(deps.applyImport ? { applyImport: deps.applyImport } : {}),
		isClosed: () => closed,
		getHandle: () => handle,
		getRowSet: () => rowSet,
		selected,
		redraw,
	});
	const { manage, manageRef, importSource, openNotices } = modals;

	const use = (item: ListOverlayItem | undefined): void => {
		const subject = selected(item);
		if (!subject) return;
		if (subject.kind !== "component") {
			deps.notice("info", "Only a loaded component has a use action; press Enter to inspect a package's members.");
			return;
		}
		const actions = hubRowActions(subject, view);
		if (!actions.use) {
			deps.notice("warn", actions.reasons[0] ?? `${subject.resource.name} is not usable in this state.`);
			return;
		}
		if (subject.resource.kind === "playbook") {
			deps.openFleetRun?.(subject.resource.name);
			return;
		}
		const invocation = hubUseInvocation(subject.resource.kind, subject.resource.name);
		if (!invocation) return;
		deps.setEditorText(invocation);
		deps.onClose();
	};

	const toldNotInstalled = new Set<string>();
	const open = (item: ListOverlayItem): void => {
		const subject = selected(item);
		if (!subject) return;
		if (subject.kind === "package") {
			const here = subject.record.copies.find((copy) => copy.scope === view.scope) ?? subject.record.copies[0];
			if (!here) {
				handle.openDetail();
				if (!toldNotInstalled.has(subject.record.ref)) {
					toldNotInstalled.add(subject.record.ref);
					const next = hubRowActions(subject, view).install ? " Press i to review an install." : "";
					deps.notice(
						"info",
						`The ${refWords(subject.record.ref)} is not installed here; its catalog hints describe what it says it contains.${next}`,
					);
				}
				return;
			}
			view.member = { ref: subject.record.ref, scope: here.scope };
		} else if (subject.kind === "copy") {
			view.member = { ref: subject.copy.ref, scope: subject.copy.scope };
		} else {
			return;
		}
		inspectionCache = null;
		handle.refreshTabs();
	};

	const status = (width: number): string =>
		hubStatusLine(
			view,
			{ rows: rowSet.items.length - rowSet.notices, notices: rowSet.notices, truncated: rowSet.truncated },
			width,
		);

	const hints = (item: ListOverlayItem | undefined): Array<{ key: string; verb: string }> => {
		const subject = item ? rowSet.subjects.get(item.id) : undefined;
		if (!subject || subject.kind === "notice") return [];
		const actions = hubRowActions(subject, view);
		const entries: Array<{ key: string; verb: string }> = [];
		if (actions.install) entries.push({ key: "i", verb: "install" });
		if (actions.enable)
			entries.push({
				key: "e",
				verb: subjectEnabled(subject, view.scope, inventory().copies) === false ? "enable" : "disable",
			});
		if (actions.update) entries.push({ key: "u", verb: "update" });
		if (actions.remove) entries.push({ key: "x", verb: "remove" });
		if (actions.open) entries.push({ key: "Enter", verb: "members" });
		if (actions.companion) entries.push({ key: "c", verb: "extension" });
		if (actions.use) entries.push({ key: "v", verb: "use" });
		return entries;
	};

	handle = (deps.openList ?? openListOverlay)(tui, {
		markerId: "hub",
		title: HUB_TITLE,
		items: [],
		tabs,
		activeTabId: view.mode,
		onTabChange: (tabId) => {
			if (tabId === "browse" || tabId === "installed") view.mode = tabId;
			view.member = undefined;
			inspectionCache = null;
		},
		filterable: true,
		explicitSearch: true,
		fullScreen: true,
		layout: "split",
		emptyMessage: () => (view.mode === "browse" ? HUB_EMPTY_BROWSE : HUB_EMPTY_INSTALLED),
		emptyRemedy: () =>
			failure ? HUB_READ_FAILED_REMEDY : view.mode === "browse" ? HUB_EMPTY_BROWSE_REMEDY : HUB_EMPTY_INSTALLED_REMEDY,
		emptyError: () => failure,
		status,
		onBack: {
			active: () => view.member !== undefined,
			back: () => {
				view.member = undefined;
				inspectionCache = null;
				handle.refreshTabs();
			},
		},
		globalHints: [
			{ key: "b", verb: "browse/installed", short: "view" },
			{ key: "s", verb: "user/project", short: "scope" },
			{ key: "d", verb: "domain" },
			{ key: "f", verb: "filter" },
			{ key: "l", verb: "provenance" },
			{ key: "n", verb: "notices" },
			{ key: "o", verb: `adopt ${GLYPH.sep} /hub import <path>`, short: "adopt" },
			{ key: "r", verb: "refresh" },
		],
		globalActions: {
			n: openNotices,
			b: () => {
				view.mode = view.mode === "browse" ? "installed" : "browse";
				view.member = undefined;
				inspectionCache = null;
				handle.setActiveTab(view.mode);
			},
			s: () => {
				view.scope = view.scope === "user" ? "project" : "user";
				deps.notice("info", `Hub actions now select ${view.scope} scope.`);
				redraw();
			},
			d: () => {
				if (view.mode !== "browse") {
					deps.notice("info", "Domain filtering applies to Browse; press b to switch to Browse.");
					return;
				}
				const catalog = inventory().packages.filter((record) => record.catalogOrigin !== "installed");
				const available = HUB_DOMAINS.filter((domain) => catalog.some((record) => record.category === domain));
				view.domain = cycleNext<HubDomain | undefined>([undefined, ...available], view.domain);
				deps.notice("info", view.domain ? `Domain filter: ${hubDomainLabel(view.domain)}.` : "Showing all domains.");
				handle.refreshTabs();
			},
			f: () => {
				view.selector = cycleNext(SELECTOR_CYCLE, view.selector);
				deps.notice("info", view.selector ? `Filter: ${view.selector}.` : "Showing all kinds and components.");
				handle.refreshTabs();
			},
			l: () => {
				if (view.mode !== "browse") {
					deps.notice("info", "Provenance filtering applies to Browse; press b to switch to Browse.");
					return;
				}
				const catalog = inventory().packages.filter((record) => record.catalogOrigin !== "installed");
				const available = HUB_LINEAGE_KINDS.filter((kind) => catalog.some((record) => record.lineage?.kind === kind));
				view.lineage = cycleNext<HubLineageKind | undefined>([undefined, ...available], view.lineage);
				deps.notice(
					"info",
					view.lineage ? `Provenance filter: ${hubLineageLabel(view.lineage)}.` : "Showing all provenance.",
				);
				handle.refreshTabs();
			},
			o: () => {
				if (!deps.openImport) {
					deps.notice("warn", "Adopting from other agents is unavailable in this session.");
					return;
				}
				deps.notice(
					"info",
					"Adopt reviews another local agent's resources before anything is written. To import a path, run /hub import <path>.",
				);
				deps.openImport();
			},
			r: () => {
				redraw();
				deps.notice("info", "The hub re-read from disk.");
			},
		},
		hints,
		onSelect: open,
		actions: {
			v: use,
			i: (item) => manage("install", item),
			u: (item) => manage("update", item),
			x: (item) => manage("remove", item),
			e: (item) => {
				const subject = selected(item);
				manage(subject && subjectEnabled(subject, view.scope, inventory().copies) === false ? "enable" : "disable", item);
			},
			c: (item) => {
				const subject = selected(item);
				const companion =
					subject?.kind === "package" && subject.companions?.length === 1 ? subject.companions[0] : undefined;
				if (!companion) return;
				const here = companion.copies.find((copy) => copy.scope === view.scope);
				if (!here) {
					manageRef("install", companion.ref, item.id);
					return;
				}
				view.mode = "installed";
				view.selector = "extension";
				view.member = undefined;
				handle.setActiveTab("installed");
				const target = findFocusRow(rowSet, companion.ref, view.scope);
				if (target) handle.selectById(target);
			},
		},
		onClose: deps.onClose,
	});

	handle.toggleDetail();

	const unsubscribeTier = onPresentationTierChange(() => {
		if (!closed) handle.refreshTabs();
	});

	const start = (): void => {
		if (closed) return;
		if (deps.importSource) {
			if (!importSource(deps.importSource)) deps.onClose();
			return;
		}
		if (!deps.focus) return;
		let targetId = findFocusRow(rowSet, deps.focus, view.scope);
		// A companion extension folded into its plugin's Browse row stays directly addressable via extension selector.
		if (!targetId && view.mode === "browse" && deps.focus.startsWith("extension:")) {
			view.selector = "extension";
			view.domain = undefined;
			view.lineage = undefined;
			handle.refreshTabs();
			targetId = findFocusRow(rowSet, deps.focus, view.scope);
		}
		if (!targetId) {
			const other: HubMode = view.mode === "browse" ? "installed" : "browse";
			view.mode = other;
			view.domain = undefined;
			view.selector = undefined;
			view.lineage = undefined;
			handle.setActiveTab(other);
			targetId = findFocusRow(rowSet, deps.focus, view.scope);
		}
		if (!targetId) {
			deps.notice(
				"warn",
				`${deps.focus} was not found in Browse or Installed. Use / to search or a typed kind:name reference.`,
			);
			return;
		}
		handle.selectById(targetId);
		if (deps.intent) manage(deps.intent, { id: targetId, label: "" });
	};
	(deps.scheduleInitial ?? queueMicrotask)(start);

	return {
		...handle,
		hide(): void {
			closed = true;
			unsubscribeTier();
			modals.releaseChild();
			handle.hide();
		},
	};
}
