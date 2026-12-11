// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The hub: one full-screen browser over every component and package this
 * machine can see.
 *
 * Five categories, two modes and one selected scope. Browse lists install
 * targets, Installed lists what actually exists here, and the selected scope is
 * the copy every management key acts on. All three are drawn on a status row
 * that survives a narrow terminal, because they decide what the next keystroke
 * does and an operator should never have to remember them.
 *
 * The browser reads and reviews. It never writes: every managed change goes
 * through a plan the operator sees first, and the outcome that comes back
 * separates the write, the resources and the session refresh.
 */

import { onPresentationTierChange } from "../../core/presentation-tier.js";
import type {
	HubCategory,
	HubCopyInspection,
	HubInventory,
	HubInventoryOptions,
	HubOperation,
} from "../../domains/hub/index.js";
import { type HubPairs, inspectHubCopy, readHubInventory, readHubPairs } from "../../domains/hub/index.js";
import type { applyHubImport, planHubImport } from "../../domains/interop/index.js";
import type { PluginScope } from "../../domains/plugins/types.js";
import type { OverlayHandle, TUI } from "../../engine/tui.js";
import type { NoticeLevel } from "../command-output.js";
import { GLYPH } from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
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
	selectForCategory,
} from "./hub-model.js";
import type { openHubImportOverlay, openHubReviewOverlay } from "./hub-review.js";
import { HUB_TABS, isHubTab } from "./hub-tabs.js";
import { refWords } from "./hub-words.js";
import { type ListOverlayHandle, openListOverlay } from "./list-overlay.js";
import type { ListOverlayItem, ListOverlayTab } from "./list-overlay-model.js";

const HUB_TITLE = "Hub";

/** @internal exported for contract tests */
const HUB_EMPTY_BROWSE =
	"No installable packs of this kind. Components that are already loaded are listed under Installed.";
const HUB_EMPTY_BROWSE_REMEDY =
	"b shows loaded components in Installed. Register a pack with pancode hub register <path>, import one with /hub import <path>, or press o to adopt from another local agent.";
/** @internal exported for contract tests */
const HUB_EMPTY_INSTALLED = "Nothing of this kind is installed or loaded in this project or for your user.";
const HUB_EMPTY_INSTALLED_REMEDY = "b shows installable packs.";
const HUB_READ_FAILED_REMEDY = "R reads the hub again; n opens the notices.";

export interface HubOverlayDeps {
	/** The package lifecycle. Plans are reviewed before anything is written. */
	lifecycle: HubActionPort;
	setEditorText: (text: string) => void;
	notice: (level: NoticeLevel, text: string) => void;
	onClose: () => void;
	/** Category the browser opens on. */
	initialTab?: HubCategory;
	initialMode?: HubMode;
	initialScope?: PluginScope;
	/** A package ref or resource key to select on open, from `/hub inspect <ref>`. */
	focus?: string;
	/** An operation to review immediately on the focused row, from `/hub install <ref>`. */
	intent?: HubOperation;
	/** A path or URL to import, from `/hub import <path-or-url>`. */
	importSource?: string;
	cwd?: string;
	/** Opens the `/fleet run` approval preview for an installed playbook. */
	openFleetRun?: (name: string) => void;
	/** Opens the local-agent discovery and adoption surface. Never called on open. */
	openImport?: () => void;
	/** Injectable for tests; defaults to the shared inventory read. */
	readInventory?: (options: HubInventoryOptions) => HubInventory;
	/** Injectable for tests; defaults to the shared explicit copy inspection. */
	inspectCopy?: (ref: string, options: { cwd?: string; scope?: PluginScope }) => HubCopyInspection;
	/** Injectable for tests; defaults to the framed review overlay. */
	openReview?: typeof openHubReviewOverlay;
	/** Injectable for tests; defaults to the live terminal width. */
	columns?: () => number;
	/** Injectable for tests; defaults to the framed import review. */
	openImportReview?: typeof openHubImportOverlay;
	/** Injectable for tests; defaults to the shared full-screen list overlay. */
	openList?: typeof openListOverlay;
	/** Injectable for tests; defaults to `planHubImport`. */
	planImport?: typeof planHubImport;
	/** Injectable for tests; defaults to `applyHubImport`. */
	applyImport?: typeof applyHubImport;
	/**
	 * Injectable for tests; defaults to one microtask, so the host has assigned
	 * this overlay's handle before an opening intent puts another one on screen.
	 */
	scheduleInitial?: (run: () => void) => void;
}

/**
 * Whether the copy `e` would act on is enabled, or undefined when the row has
 * no copy to act on. A browse row carries its copies' states, not their flags,
 * and a damaged state hides disabled, so the flag comes from the copy itself.
 */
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

function pickScopeFrom(scopes: Iterable<string>): PluginScope | null {
	const seen = new Set(scopes);
	return seen.has("user") ? "user" : seen.has("project") ? "project" : null;
}

/**
 * Choose the initial scope when the caller did not pin one: if the opened
 * category only has copies in project scope, open on project instead of
 * defaulting to an empty user scope.
 */
function defaultHubScope(inv: HubInventory, category: HubCategory): PluginScope {
	const categoryPackages = selectForCategory(inv, { category, mode: "browse" }).packages;
	return (
		pickScopeFrom([
			...categoryPackages.flatMap((record) => record.copies.map((copy) => copy.scope)),
			...inv.resources.flatMap((resource) => (resource.kind === category && resource.owner ? [resource.owner.scope] : [])),
		]) ?? "user"
	);
}

export function openHubOverlay(tui: TUI, deps: HubOverlayDeps): OverlayHandle {
	const cwd = deps.cwd ?? process.cwd();
	const read = deps.readInventory ?? readHubInventory;
	const inspect = deps.inspectCopy ?? inspectHubCopy;
	const columns = deps.columns ?? (() => (typeof process.stdout.columns === "number" ? process.stdout.columns : 100));

	const view: HubView = {
		category: deps.initialTab ?? "plugin",
		mode: deps.initialMode ?? "browse",
		scope: deps.initialScope ?? "user",
	};

	let closed = false;

	/**
	 * One inventory read per rebuild, shared by all five tabs.
	 *
	 * The loaders enumerate their roots for collision precedence whichever kind
	 * is asked for, so reading once and projecting per category costs one pass
	 * instead of five.
	 */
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
	/** Pairing is a hint beside the inventory; a read that fails shows no pairing rather than failing the list. */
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
	let tabSetsSkin = skinEpoch();
	const tabSets = new Map<HubCategory, { set: HubRowSet; items: ListOverlayItem[] }>();
	const invalidate = (): void => {
		inventoryCache = null;
		pairsCache = undefined;
		inspectionCache = null;
		tabSets.clear();
	};

	if (deps.initialScope === undefined && deps.intent !== "install" && deps.importSource === undefined) {
		view.scope = defaultHubScope(inventory(), view.category);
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
			// A failed inspection is this package's problem, said once as a notice;
			// it is not a hub read failure, which would paint every empty tab red.
			deps.notice("error", `${refWords(member.ref)}: ${error instanceof Error ? error.message : String(error)}`);
			view.member = undefined;
			return undefined;
		}
	};

	/** Rows for one category, cached per inventory/mode/scope/tier outside member drill-in. */
	let rowSet: HubRowSet = { items: [], subjects: new Map(), notices: 0, truncated: false };
	const cachedCategorySet = (category: HubCategory): { set: HubRowSet; items: ListOverlayItem[] } => {
		const epoch = skinEpoch();
		if (epoch !== tabSetsSkin) {
			tabSetsSkin = epoch;
			tabSets.clear();
		}
		const cached = tabSets.get(category);
		if (cached !== undefined) return cached;
		const scoped: HubView = { ...view, category, member: undefined };
		const set = buildHubRows({
			inventory: selectForCategory(inventory(), scoped),
			catalog: inventory(),
			view: scoped,
			pairs: pairs(),
			...(failure ? { failure } : {}),
		});
		const items = set.items.filter((item) => set.subjects.get(item.id)?.kind !== "notice");
		const entry = { set, items };
		tabSets.set(category, entry);
		return entry;
	};
	const rowsFor = (category: HubCategory): ListOverlayItem[] => {
		if (category === view.category && view.member) {
			const scoped: HubView = { ...view, category };
			const set = buildHubRows({
				inventory: selectForCategory(inventory(), scoped),
				catalog: inventory(),
				view: scoped,
				pairs: pairs(),
				inspection: inspection(),
				...(failure ? { failure } : {}),
			});
			rowSet = set;
			return set.items.filter((item) => set.subjects.get(item.id)?.kind !== "notice");
		}
		const entry = cachedCategorySet(category);
		if (category === view.category) rowSet = entry.set;
		return entry.items;
	};

	/** How many packages a tab lists outside any drill-in, the count its tab states while its rows are members. */
	const packageCount = (category: HubCategory): number => {
		const { set } = cachedCategorySet(category);
		return set.items.length - set.notices;
	};

	const tabs: ListOverlayTab[] = HUB_TABS.map((tab) => ({
		id: tab.id,
		label: tab.label,
		items: () => rowsFor(tab.id),
		countLabel: (count) => {
			const unit = view.member && tab.id === view.category ? "member" : view.mode === "browse" ? "pack" : "entry";
			return `${count} ${count === 1 ? unit : unit === "entry" ? "entries" : `${unit}s`}`;
		},
		count: (rows) => (view.member && tab.id === view.category ? packageCount(tab.id) : rows.length),
	}));

	// eslint-disable-next-line prefer-const -- the action closures need the handle they are opened from.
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
	const { manage, importSource, openNotices } = modals;

	/** Fill the composer, or open the surface a playbook's use actually leads to. */
	const use = (item: ListOverlayItem | undefined): void => {
		const subject = selected(item);
		if (!subject) return;
		if (subject.kind !== "component") {
			deps.notice("info", "Only a loaded component has a use action; press Enter to open a pack's members.");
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
	/** Enter: open what this row contains. A package opens its members, never its own tab. */
	const open = (item: ListOverlayItem): void => {
		const subject = selected(item);
		if (!subject) return;
		if (subject.kind === "package") {
			const here = subject.record.copies.find((copy) => copy.scope === view.scope) ?? subject.record.copies[0];
			if (!here) {
				handle.openDetail();
				// Said once per package while the hub is open: a second Enter on the
				// same row repeated the same line into the transcript and told nothing new.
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

	/**
	 * The keys the selected row actually offers.
	 *
	 * A footer is a promise. An available package that is not installed here has
	 * nothing to remove, and advertising `r` on it while hiding `i` told the
	 * operator the opposite of the truth. Each entry below is present only when
	 * the row under the cursor would accept that key; the reasons for the absent
	 * ones are in the detail pane.
	 */
	const hints = (selected: ListOverlayItem | undefined): Array<{ key: string; verb: string }> => {
		const subject = selected ? rowSet.subjects.get(selected.id) : undefined;
		if (!subject || subject.kind === "notice") return [];
		const actions = hubRowActions(subject, view);
		// A narrowing footer drops from the left, so the keys go up in value from
		// left to right: the reviews first, then the key that opens the row, then
		// use, which is what a component is for.
		const entries: Array<{ key: string; verb: string }> = [];
		if (actions.install) entries.push({ key: "i", verb: "install" });
		if (actions.enable)
			entries.push({
				key: "e",
				verb: subjectEnabled(subject, view.scope, inventory().copies) === false ? "enable" : "disable",
			});
		if (actions.update) entries.push({ key: "u", verb: "update" });
		if (actions.remove) entries.push({ key: "x", verb: "remove" });
		// Enter is named only where it opens a package's members; a pane is Tab's,
		// and at split width Enter on a component did nothing while the rail said detail.
		if (actions.open) entries.push({ key: "Enter", verb: "detail" });
		if (actions.use) entries.push({ key: "v", verb: "use" });
		return entries;
	};

	handle = (deps.openList ?? openListOverlay)(tui, {
		markerId: "hub",
		title: HUB_TITLE,
		items: [],
		tabs,
		// Always explicit: the list defaults to its first tab, which is Skills, while
		// this view's category defaults to Plugins. Letting those disagree drew one
		// tab's rows under another tab's name and pointed every action at the wrong
		// category.
		activeTabId: view.category,
		onTabChange: (tabId) => {
			if (isHubTab(tabId)) view.category = tabId;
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
		// A read that failed is drawn as the error it is, not as an empty hub.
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
		// The status row names b, s and n with their key caps at every width from
		// 48 columns, so the footer may give them up before a row's own keys.
		globalHints: [
			{ key: "b", verb: "browse/installed", short: "view" },
			{ key: "s", verb: "user/project", short: "scope" },
			{ key: "n", verb: "notices" },
			// `o` adopts from another local agent; a path is imported only by command, so a footer wide enough to spell
			// every entry in full names that command too (FX-14). A narrowing footer spells every entry short, and there `o`
			// takes no more room than the `[o] import` it replaced, so it drops where it always did.
			{ key: "o", verb: `adopt ${GLYPH.sep} /hub import <path>`, short: "adopt" },
			{ key: "r", verb: "refresh" },
		],
		globalActions: {
			n: openNotices,
			b: () => {
				view.mode = view.mode === "browse" ? "installed" : "browse";
				view.member = undefined;
				redraw();
			},
			s: () => {
				view.scope = view.scope === "user" ? "project" : "user";
				deps.notice("info", `Hub actions now select ${view.scope} scope.`);
				redraw();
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
		},
		onClose: deps.onClose,
	});

	// The narrow layout opens with the selected inspector visible. Tab retains
	// its existing toggle; wide layouts already draw detail beside the list.
	handle.toggleDetail();

	// The rows and the pane are bounded by the tier, so a tier change while
	// the hub is open rebuilds them in place, keeping the cursor and the filter.
	const unsubscribeTier = onPresentationTierChange(() => {
		if (!closed) {
			tabSets.clear();
			handle.refreshTabs();
		}
	});

	/**
	 * What `/hub <verb> <ref>` asked for, run after the caller has this
	 * handle.
	 *
	 * A review opened during construction would be assigned to the host's
	 * overlay slot and then immediately overwritten by the browser's own handle,
	 * which is how a modal ends up on screen with nothing routing keys to it.
	 * Deferring one turn keeps the two assignments in order.
	 */
	const start = (): void => {
		if (closed) return;
		if (deps.importSource) {
			// `/hub import` asked for a review, not the browser: a source that cannot be planned closes the hub, so the
			// error it printed is not covered by a browse screen nobody asked for (tui-verify 13).
			if (!importSource(deps.importSource)) deps.onClose();
			return;
		}
		if (!deps.focus) return;
		const target = [...rowSet.subjects.entries()].find(([id, subject]) => {
			if (subject.kind === "component") return subject.resource.key === deps.focus || subject.resource.name === deps.focus;
			if (subject.kind === "package") return subject.record.ref === deps.focus || subject.record.name === deps.focus;
			if (subject.kind === "copy") return subject.copy.ref === deps.focus || subject.copy.name === deps.focus;
			return id === deps.focus;
		});
		if (!target) {
			deps.notice(
				"warn",
				`${deps.focus} is not in this category. Use the arrow keys for another category, / to search, or a typed kind:name reference.`,
			);
			return;
		}
		handle.selectById(target[0]);
		if (deps.intent) manage(deps.intent, { id: target[0], label: "" });
	};
	(deps.scheduleInitial ?? queueMicrotask)(start);

	return {
		...handle,
		hide(): void {
			closed = true;
			unsubscribeTier();
			// A pending review dies with the browser that opened it, and its staged
			// source is released rather than left behind in the temp tree.
			modals.releaseChild();
			handle.hide();
		},
	};
}
