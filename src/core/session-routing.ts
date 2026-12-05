// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session-owned live routing state.
 *
 * Saved settings (settings.yaml) are defaults shared by every PanCode process.
 * Live routing for a running session — active orchestrator connection/model/
 * thinking, the fleet default used by /run, and the configured model-cycle scope list —
 * is owned by the process that is running the session. Each process seeds its
 * routing from saved settings at boot and afterwards reads everything through
 * an effective view: the shared snapshot (connections, theme, safety, retry, …)
 * with the session's routing fields overlaid.
 *
 * Interactive routing changes update the session state first (immediate
 * effect in this session) and write through to saved settings so new sessions
 * inherit them. External writes to settings.yaml — another PanCode session, the
 * CLI, an editor — update the shared snapshot and therefore the defaults, but
 * never redirect a running session's routing.
 */

import type { PancodeSettings } from "./config.js";
import type { PresetBody, PresetSlot } from "./presets.js";
import { parseSlotRoute, presetModelRef, presetRoute } from "./presets.js";
import { keepConnectionOrigins } from "./project-connection-urls.js";
import { isRecord } from "./type-guards.js";

type SessionThinkingLevel = PancodeSettings["chat"]["thinkingLevel"];

interface SessionRoutingConnection {
	connection: string | null;
	model: string | null;
	thinkingLevel: SessionThinkingLevel;
}

export interface SessionRoutingState {
	/** The session's active preset: `--preset`, `/preset`, or the saved `presets.use`. */
	preset: string | null;
	orchestrator: SessionRoutingConnection;
	background: Pick<SessionRoutingConnection, "connection" | "model">;
	workersDefault: SessionRoutingConnection;
	scope: string[];
}

export interface EffectiveMemoryRoute {
	connection: string | null;
	model: string | null;
	source: "dedicated" | "chat";
}

/** Keep an unset memory route live-bound to chat rather than pinning its boot-time model. */
export function resolveMemoryRoute(settings: Readonly<PancodeSettings>): EffectiveMemoryRoute {
	const connection = settings.context.memory.connection?.trim() || null;
	const model = settings.context.memory.model?.trim() || null;
	return connection === null && model === null
		? { connection: settings.chat.connection, model: settings.chat.model, source: "chat" }
		: { connection, model, source: "dedicated" };
}

/**
 * Partial routing update. Only the fields present are applied to the session
 * state and written through to saved settings, so a Shift+Tab in one session
 * never clobbers a default model another session saved a minute earlier.
 */
export interface RoutingPatch {
	preset?: string | null;
	orchestrator?: Partial<SessionRoutingConnection>;
	background?: Partial<Pick<SessionRoutingConnection, "connection" | "model">>;
	workersDefault?: Partial<SessionRoutingConnection>;
	scope?: string[];
}

function connectionFrom(source: {
	connection: string | null;
	model: string | null;
	thinkingLevel: SessionThinkingLevel;
}): SessionRoutingConnection {
	return {
		connection: source.connection ?? null,
		model: source.model ?? null,
		thinkingLevel: source.thinkingLevel ?? "off",
	};
}

/** A slot's route from the named preset, or the saved leaf when the preset leaves the slot unset. */
function slotOrLeaf(
	saved: Readonly<PancodeSettings>,
	preset: string | null,
	slot: PresetSlot,
	leaf: { connection: string | null; model: string | null; thinkingLevel: SessionThinkingLevel },
): SessionRoutingConnection {
	const route = presetRoute({ presets: { ...saved.presets, use: preset } }, slot);
	if (route === null) return connectionFrom(leaf);
	const model = route.model ?? saved.connections.find((entry) => entry.id === route.connection)?.defaultModel ?? null;
	return { connection: route.connection, model, thinkingLevel: route.thinkingLevel ?? leaf.thinkingLevel ?? "off" };
}

/** The routing a preset gives a session: its chat, memory and workers slots, the saved leaves for any it leaves unset. */
function presetRoutingPatch(
	saved: Readonly<PancodeSettings>,
	preset: string | null,
): Omit<SessionRoutingState, "scope"> {
	const memory = slotOrLeaf(saved, preset, "memory", { ...saved.context.memory, thinkingLevel: "off" });
	return {
		preset,
		orchestrator: slotOrLeaf(saved, preset, "chat", saved.chat),
		background: { connection: memory.connection, model: memory.model },
		workersDefault: slotOrLeaf(saved, preset, "workers", saved.fleet.default),
	};
}

/** Seed from settings whose leaves already carry the preset's routes (`applyRouteOverlay`). */
export function seedSessionRouting(saved: Readonly<PancodeSettings>): SessionRoutingState {
	return {
		preset: saved.presets.use,
		orchestrator: connectionFrom(saved.chat),
		background: { connection: saved.context.memory.connection, model: saved.context.memory.model },
		workersDefault: connectionFrom(saved.fleet.default),
		scope: [...saved.chat.modelPicker.cycleSet],
	};
}

/**
 * Effective settings view: the shared snapshot with the session's routing
 * overlaid. Everything that resolves a chat or dispatch connection, and every UI
 * surface that displays routing, must read through this view.
 */
export function applySessionRouting(saved: Readonly<PancodeSettings>, routing: SessionRoutingState): PancodeSettings {
	const view = structuredClone(saved) as PancodeSettings;
	keepConnectionOrigins(saved.connections, view.connections);
	view.chat.connection = routing.orchestrator.connection;
	view.chat.model = routing.orchestrator.model;
	view.chat.thinkingLevel = routing.orchestrator.thinkingLevel;
	view.context.memory.connection = routing.background.connection;
	view.context.memory.model = routing.background.model;
	view.fleet.default.connection = routing.workersDefault.connection;
	view.fleet.default.model = routing.workersDefault.model;
	view.fleet.default.thinkingLevel = routing.workersDefault.thinkingLevel;
	view.chat.modelPicker.cycleSet = [...routing.scope];
	view.presets.use = routing.preset;
	applyPresetSideRoutes(view);
	return view;
}

/**
 * Settings with the active preset's routes on the leaves their readers take. The one resolver every reader outside the
 * session view uses (doctor, setup, auth, onboarding, the headless and boot route checks), so none reads a bare leaf.
 */
export function presetLeaves(settings: Readonly<PancodeSettings>): PancodeSettings {
	const next = structuredClone(settings) as PancodeSettings;
	const routed = presetRoutingPatch(next, next.presets.use);
	Object.assign(next.chat, routed.orchestrator);
	Object.assign(next.context.memory, routed.background);
	Object.assign(next.fleet.default, routed.workersDefault);
	applyPresetSideRoutes(next);
	return next;
}

/**
 * The active preset's judge, triage and compaction slots onto the leaves their features read, in place. These have no
 * session state of their own: the preset is their only source when it sets them, the saved leaf otherwise.
 */
function applyPresetSideRoutes(view: PancodeSettings): void {
	const judge = presetRoute(view, "judge");
	if (judge) Object.assign(view.safety.judge, { connection: judge.connection, model: judge.model });
	const triage = presetRoute(view, "triage");
	if (triage) {
		Object.assign(view.chat.steering.triage, { connection: triage.connection, model: triage.model });
		if (triage.thinkingLevel) view.chat.steering.triage.thinkingLevel = triage.thinkingLevel;
	}
	const compaction = presetModelRef(view, "compaction");
	if (compaction) view.context.compaction.model = compaction;
}

export function applyRoutingPatch(routing: SessionRoutingState, patch: RoutingPatch): void {
	if (patch.preset !== undefined) routing.preset = patch.preset;
	if (patch.orchestrator) Object.assign(routing.orchestrator, patch.orchestrator);
	if (patch.background) Object.assign(routing.background, patch.background);
	if (patch.workersDefault) Object.assign(routing.workersDefault, patch.workersDefault);
	if (patch.scope) routing.scope = [...patch.scope];
}

/**
 * Move the live route, then persist it; a persist that throws puts the route
 * back before rethrowing. A global save can be refused after the route has
 * moved (a higher-precedence project leaf, an unreadable settings.yaml), and
 * without the rollback the session kept running on a route nothing saved while
 * the caller reported the failure. `onChange` runs after each move so derived
 * projections follow both the change and its rollback.
 */
export function commitRoutingPatch(
	routing: SessionRoutingState,
	patch: RoutingPatch,
	persist: () => void,
	onChange: () => void,
): void {
	const prior = structuredClone(routing);
	applyRoutingPatch(routing, patch);
	onChange();
	try {
		persist();
	} catch (error) {
		applyRoutingPatch(routing, prior);
		onChange();
		throw error;
	}
}

interface RoutingGestureDeps {
	/** The level Shift+Tab steps to from the active route's current one. */
	nextThinkingLevel(): SessionThinkingLevel;
	/** The next entry of the scoped model cycle, or null when the cycle is empty. */
	nextScopedConnection(direction: "forward" | "backward"): { connection: string; model: string | null } | null;
	apply(patch: RoutingPatch, scope: "session" | "global"): void;
}

interface RoutingGestures {
	cycleThinking(): void;
	cycleScopedModel(direction: "forward" | "backward"): boolean;
}

/**
 * Keyboard routing gestures (the Shift+Tab thinking cycle and the scoped model
 * cycle) are a change of mind inside one session, so they move only that
 * session's live route. They used to write through to settings.yaml on every
 * press, which made a keystroke in one project the model and thinking level
 * every other project booted on next. Saving a default stays a deliberate act
 * of the scope dialog and /settings.
 */
export function createRoutingGestures(deps: RoutingGestureDeps): RoutingGestures {
	return {
		cycleThinking(): void {
			deps.apply({ orchestrator: { thinkingLevel: deps.nextThinkingLevel() } }, "session");
		},
		cycleScopedModel(direction): boolean {
			const next = deps.nextScopedConnection(direction);
			if (!next) return false;
			deps.apply({ orchestrator: { connection: next.connection, model: next.model } }, "session");
			return true;
		},
	};
}

/** The route a session last recorded running on; see domains/session/resumed-route.ts. */
export interface ResumedRoute {
	connection: string | null;
	model: string | null;
	/** Present when the session recorded its initial thinking level or a change. */
	thinkingLevel?: SessionThinkingLevel;
	/** The selection the route clamped to `thinkingLevel`, when the newest thinking row recorded one (bt-37). */
	thinkingSelection?: SessionThinkingLevel;
}

interface ResumedRoutingPlan {
	/** Session-scoped patch that puts the live route back on the session's own; null when nothing moves. */
	patch: RoutingPatch | null;
	/** Operator-facing line when the recorded route can no longer be restored. */
	notice: string | null;
}

/**
 * Plan the live-route change that resuming a session implies. The saved
 * default in settings.yaml is whatever some session last saved, possibly in
 * another project, so a resumed session that took it would silently continue
 * on a model it never ran on. The plan restores the session's recorded route
 * instead, field by field: `pinned.route` and `pinned.thinking` mark what an
 * explicit CLI flag already chose, and a recorded connection that is no longer
 * configured keeps the current route and says so rather than failing the turn.
 */
export function planResumedRouting(
	route: ResumedRoute,
	settings: Readonly<PancodeSettings>,
	pinned: { route?: boolean; thinking?: boolean } = {},
	defaultThinkingLevel: SessionThinkingLevel = settings.chat.thinkingLevel ?? "off",
): ResumedRoutingPlan {
	const orchestrator: Partial<SessionRoutingConnection> = {};
	let notice: string | null = null;
	if (pinned.route !== true && route.connection !== null && route.model !== null) {
		const current = { connection: settings.chat.connection ?? null, model: settings.chat.model ?? null };
		if (!settings.connections.some((entry) => entry.id === route.connection)) {
			const kept =
				current.connection === null ? "the current route" : `${current.connection}/${current.model ?? "(no model)"}`;
			notice = `resumed session ran on ${route.connection}/${route.model}, which is no longer configured; continuing on ${kept}.`;
		} else if (route.connection !== current.connection || route.model !== current.model) {
			orchestrator.connection = route.connection;
			orchestrator.model = route.model;
		}
	}
	// A ledger without a thinking row records no intent; use the configured default,
	// never the thinking level of the conversation being left (AUD-3 finding 2).
	const thinkingLevel = route.thinkingLevel ?? defaultThinkingLevel;
	const liveThinking = settings.chat.thinkingLevel ?? "off";
	// The live selection is the one the route clamped last time: the same route clamps it the same way, so the
	// session keeps the source live named and its next request rebuilds byte-identical.
	if (pinned.thinking !== true && thinkingLevel !== liveThinking && route.thinkingSelection !== liveThinking) {
		orchestrator.thinkingLevel = thinkingLevel;
	}
	return { patch: Object.keys(orchestrator).length > 0 ? { orchestrator } : null, notice };
}

/**
 * Session-local overrides for the non-routing settings surface (autonomy,
 * budget, compaction, retry, …). Routing has its own dedicated state above;
 * everything else a session changes "for this session only" lives here as a
 * sparse map of dotted config paths to values. The /settings overlay edits one
 * leaf at a time and every editable id equals its config path, so the keys are
 * always object paths (never array indices). A value of `undefined` represents
 * "delete this optional leaf in the effective view" (e.g. clearing
 * compaction.model).
 */
export type SessionOverrides = Map<string, unknown>;

/** True for the dotted paths owned by the session routing state (never overrides). */
export function isRoutingPath(path: string): boolean {
	return ROUTING_PATHS.has(path);
}

const ROUTING_PATHS = new Set<string>([
	"presets.use",
	"chat.connection",
	"chat.model",
	"chat.thinkingLevel",
	"context.memory.connection",
	"context.memory.model",
	"fleet.default.connection",
	"fleet.default.model",
	"fleet.default.thinkingLevel",
	"chat.modelPicker.cycleSet",
]);

/** Read a leaf from a settings blob by dotted object path. Missing ⇒ undefined. */
export function getAtPath(source: Readonly<PancodeSettings>, path: string): unknown {
	let cursor: unknown = source;
	for (const key of path.split(".")) {
		if (cursor === null || typeof cursor !== "object") return undefined;
		cursor = (cursor as Record<string, unknown>)[key];
	}
	return cursor;
}

/**
 * Set (or, when `value === undefined`, delete) a leaf on a settings blob by
 * dotted object path. Intermediate objects must already exist — every editable
 * id targets a leaf under a known schema object, so this never has to create
 * containers.
 */
export function setAtPath(target: PancodeSettings, path: string, value: unknown): void {
	const keys = path.split(".");
	const last = keys.pop();
	if (last === undefined) return;
	let cursor: Record<string, unknown> = target as unknown as Record<string, unknown>;
	for (const key of keys) {
		const nextCursor = cursor[key];
		if (nextCursor === null || typeof nextCursor !== "object") return;
		cursor = nextCursor as Record<string, unknown>;
	}
	if (value === undefined) delete cursor[last];
	else cursor[last] = value;
}

/**
 * Effective non-routing view: the shared snapshot with the session's overrides
 * applied. Returns the base untouched when there are no overrides so the common
 * (no session-only edits) path stays allocation-free.
 */
export function applyOverrides(base: Readonly<PancodeSettings>, overrides: SessionOverrides): PancodeSettings {
	if (overrides.size === 0) return base as PancodeSettings;
	const view = structuredClone(base) as PancodeSettings;
	keepConnectionOrigins(base.connections, view.connections);
	for (const [path, value] of overrides) setAtPath(view, path, value);
	return view;
}

/**
 * Write a route change onto the active preset's slot, so the template stays the one place its routes live; onto the
 * saved leaf only when no preset is active.
 */
function writeRoute(
	settings: PancodeSettings,
	preset: string | null,
	slot: PresetSlot,
	patch: Partial<SessionRoutingConnection>,
	leaf: { connection: string | null; model: string | null },
): void {
	if (preset === null) {
		Object.assign(leaf, patch);
		return;
	}
	// With a preset active, a save lands in its slot, created from the saved leaf when the slot was unset.
	const existing = settings.presets[preset];
	const body = (isRecord(existing) ? existing : {}) as PresetBody;
	settings.presets[preset] = body;
	const text = body[slot];
	const route = (text === undefined ? null : parseSlotRoute(text)) ?? { ...leaf, thinkingLevel: null };
	const connection = patch.connection === undefined ? route.connection : patch.connection;
	const model = patch.model === undefined ? route.model : patch.model;
	const thinking = patch.thinkingLevel ?? route.thinkingLevel;
	if (connection === null) delete body[slot];
	else body[slot] = `${connection}${model ? `/${model}` : ""}${thinking ? `:${thinking}` : ""}`;
}

/** Write-through of a routing patch onto a (cloned) saved-settings blob; `preset` is the session's active preset. */
export function mergeRoutingPatchIntoSettings(
	settings: PancodeSettings,
	patch: RoutingPatch,
	preset: string | null = settings.presets.use,
): void {
	// Choosing a preset saves the choice; its routes already live in the preset.
	if (patch.preset !== undefined) {
		settings.presets.use = patch.preset;
		return;
	}
	if (patch.orchestrator) writeRoute(settings, preset, "chat", patch.orchestrator, settings.chat);
	if (patch.background) writeRoute(settings, preset, "memory", patch.background, settings.context.memory);
	if (patch.workersDefault) writeRoute(settings, preset, "workers", patch.workersDefault, settings.fleet.default);
	if (patch.scope) settings.chat.modelPicker.cycleSet = [...patch.scope];
}

/**
 * Build the routing patch for a single /settings edit, keyed by its config-path
 * id and read from the supplied (already-changed) settings blob. Used by the
 * scoped /settings commit instead of a live diff: a session-only apply moves the
 * routing state first, which would zero out a subsequent diff and make a global
 * save no-op. Only the touched fields are included, so a global save never
 * rewrites routing fields the operator did not change. Connection and model travel
 * as a pair in both directions: changing a connection carries its rebased model,
 * and changing a model carries the connection it was picked on, because a model
 * merged alone into settings.yaml lands beside whatever connection the file holds
 * and names a route that was never chosen. Returns null for non-routing ids.
 */
export function routingPatchForId(
	path: string,
	settings: Readonly<PancodeSettings>,
	saved: Readonly<PancodeSettings> = settings,
): RoutingPatch | null {
	switch (path) {
		case "presets.use":
			return presetRoutingPatch(saved, settings.presets.use);
		case "chat.connection":
			return { orchestrator: { connection: settings.chat.connection, model: settings.chat.model } };
		case "chat.model":
			return { orchestrator: { connection: settings.chat.connection, model: settings.chat.model } };
		case "chat.thinkingLevel":
			return { orchestrator: { thinkingLevel: settings.chat.thinkingLevel } };
		case "context.memory.connection":
			return { background: { connection: settings.context.memory.connection, model: settings.context.memory.model } };
		case "context.memory.model":
			return { background: { connection: settings.context.memory.connection, model: settings.context.memory.model } };
		case "fleet.default.connection":
			return { workersDefault: { connection: settings.fleet.default.connection, model: settings.fleet.default.model } };
		case "fleet.default.model":
			return { workersDefault: { connection: settings.fleet.default.connection, model: settings.fleet.default.model } };
		case "fleet.default.thinkingLevel":
			return { workersDefault: { thinkingLevel: settings.fleet.default.thinkingLevel } };
		case "chat.modelPicker.cycleSet":
			return { scope: [...settings.chat.modelPicker.cycleSet] };
		default:
			return null;
	}
}

function diffConnection(
	prev: { connection: string | null; model: string | null; thinkingLevel: SessionThinkingLevel },
	next: { connection: string | null; model: string | null; thinkingLevel: SessionThinkingLevel },
): Partial<SessionRoutingConnection> | null {
	const out: Partial<SessionRoutingConnection> = {};
	if ((prev.connection ?? null) !== (next.connection ?? null)) out.connection = next.connection ?? null;
	if ((prev.model ?? null) !== (next.model ?? null)) out.model = next.model ?? null;
	if ((prev.thinkingLevel ?? "off") !== (next.thinkingLevel ?? "off")) out.thinkingLevel = next.thinkingLevel ?? "off";
	return Object.keys(out).length > 0 ? out : null;
}

function scopeEquals(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
	return a.length === b.length && a.every((entry, idx) => entry === b[idx]);
}

/**
 * Field-level diff of the routing surface between two settings blobs. Used to
 * absorb routing edits made through whole-settings writers (the /settings
 * overlay) into the session state without letting unrelated edits persist the
 * session's routing as new defaults.
 */
export function diffRouting(
	prev: Readonly<PancodeSettings>,
	next: Readonly<PancodeSettings>,
	// A preset switch reads the saved leaves: the effective view already carries the previous preset's routes.
	saved: Readonly<PancodeSettings> = next,
): RoutingPatch | null {
	if (prev.presets.use !== next.presets.use) return presetRoutingPatch(saved, next.presets.use);
	const patch: RoutingPatch = {};
	const orchestrator = diffConnection(prev.chat, next.chat);
	if (orchestrator) patch.orchestrator = orchestrator;
	const background = diffConnection(
		{ ...prev.context.memory, thinkingLevel: "off" },
		{ ...next.context.memory, thinkingLevel: "off" },
	);
	if (background) patch.background = background;
	const workersDefault = diffConnection(prev.fleet.default, next.fleet.default);
	if (workersDefault) patch.workersDefault = workersDefault;
	if (!scopeEquals(prev.chat.modelPicker.cycleSet, next.chat.modelPicker.cycleSet))
		patch.scope = [...next.chat.modelPicker.cycleSet];
	return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * Replace `target`'s routing fields with `source`'s. Applied before
 * persisting a whole-settings blob that was derived from the effective view,
 * so a /settings edit to, say, retry.maxRetries does not silently rewrite the
 * saved routing defaults with this session's live routing.
 */
export function restoreRoutingFields(target: PancodeSettings, source: Readonly<PancodeSettings>): void {
	target.presets.use = source.presets.use;
	target.safety.judge.connection = source.safety.judge.connection;
	target.safety.judge.model = source.safety.judge.model;
	target.chat.steering.triage = structuredClone(source.chat.steering.triage);
	if (source.context.compaction.model === undefined) delete target.context.compaction.model;
	else target.context.compaction.model = source.context.compaction.model;
	target.chat.connection = source.chat.connection;
	target.chat.model = source.chat.model;
	target.chat.thinkingLevel = source.chat.thinkingLevel;
	target.context.memory.connection = source.context.memory.connection;
	target.context.memory.model = source.context.memory.model;
	target.fleet.default.connection = source.fleet.default.connection;
	target.fleet.default.model = source.fleet.default.model;
	target.fleet.default.thinkingLevel = source.fleet.default.thinkingLevel;
	target.chat.modelPicker.cycleSet = [...source.chat.modelPicker.cycleSet];
}

const ROUTING_FIELD_LABELS: ReadonlyArray<{
	field: string;
	label: string;
	read: (settings: Readonly<PancodeSettings>) => unknown;
}> = [
	{ field: "presets.use", label: "preset", read: (s) => s.presets.use },
	{ field: "chat.connection", label: "chat connection", read: (s) => s.chat.connection ?? null },
	{ field: "chat.model", label: "chat model", read: (s) => s.chat.model ?? null },
	{ field: "chat.thinkingLevel", label: "chat thinking", read: (s) => s.chat.thinkingLevel ?? "off" },
	{ field: "context.memory.connection", label: "memory connection", read: (s) => s.context.memory.connection ?? null },
	{ field: "context.memory.model", label: "memory model", read: (s) => s.context.memory.model ?? null },
	{ field: "fleet.default.connection", label: "fleet connection", read: (s) => s.fleet.default.connection ?? null },
	{ field: "fleet.default.model", label: "fleet model", read: (s) => s.fleet.default.model ?? null },
	{
		field: "fleet.default.thinkingLevel",
		label: "fleet thinking",
		read: (s) => s.fleet.default.thinkingLevel ?? "off",
	},
	{
		field: "chat.modelPicker.cycleSet",
		label: "Scoped model cycle set",
		read: (s) => s.chat.modelPicker.cycleSet.join(","),
	},
];

/**
 * Given the changed paths from a settings reload, return the human labels of
 * routing fields whose saved value now differs from the session's effective
 * routing. A session's own write-through produces no divergence (the changed
 * fields carry the session's values), so a non-empty result means another
 * writer — a second session, the CLI, or a manual edit — moved the defaults
 * out from under this session.
 */
function externalRoutingDivergence(
	changedPaths: ReadonlyArray<string>,
	saved: Readonly<PancodeSettings>,
	effective: Readonly<PancodeSettings>,
): string[] {
	const labels: string[] = [];
	for (const entry of ROUTING_FIELD_LABELS) {
		const touched = changedPaths.some((path) => path === entry.field || path.startsWith(`${entry.field}.`));
		if (!touched) continue;
		if (entry.read(saved) !== entry.read(effective)) labels.push(entry.label);
	}
	return labels;
}

interface RoutingChangeNotice {
	kind: "external-divergence" | "active-connection-removed";
	level: "info" | "warning";
	text: string;
}

/**
 * The two advisory notices a running session emits when an external writer
 * moves settings.yaml underneath it. One helper feeds every surface — the TUI
 * notification center and the ACP session ledger — so the wording cannot
 * drift. `commandHints` appends the interactive remedies (/settings, /model,
 * Alt+M), which only make sense where a user can type slash commands.
 */
export function routingChangeNotices(
	changedPaths: ReadonlyArray<string>,
	saved: Readonly<PancodeSettings>,
	effective: Readonly<PancodeSettings>,
	options?: { commandHints?: boolean },
): RoutingChangeNotice[] {
	const notices: RoutingChangeNotice[] = [];
	const diverged = externalRoutingDivergence(changedPaths, saved, effective);
	if (diverged.length > 0) {
		const hint = options?.commandHints ? " Change live routing via /settings or /model." : "";
		notices.push({
			kind: "external-divergence",
			level: "info",
			text: `settings.yaml changed (${diverged.join(", ")}). This session keeps its routing; new sessions use the saved defaults.${hint}`,
		});
	}
	const activeConnection = effective.chat.connection;
	const connectionsTouched = changedPaths.some((path) => path === "connections" || path.startsWith("connections."));
	if (activeConnection && connectionsTouched && !saved.connections.some((entry) => entry.id === activeConnection)) {
		const hint = options?.commandHints ? " (/model)" : "";
		notices.push({
			kind: "active-connection-removed",
			level: "warning",
			text: `active connection '${activeConnection}' was removed from settings.yaml; chat turns will fail until you pick a new connection${hint}.`,
		});
	}
	return notices;
}
