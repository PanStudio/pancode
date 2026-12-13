// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "./config.js";
import { semanticUsable } from "./config.js";
import { DATA_CLASSES, dataClassOf } from "./data-class.js";
import { parseReplyLanguage } from "./reply-language.js";
import { detachRouteLayers, mainRoute } from "./route-layers.js";
import { parseRouteTable } from "./routes.js";
import { redactedUpstreamProxy } from "./sandbox/egress/policy.js";
import { getAtPath, setAtPath } from "./session-routing.js";
import {
	SETTINGS_AREA_GROUPS,
	type SettingsAreaId,
	settingsAreaForPath,
	settingsPlacementForPath,
	settingsPlacementForRow,
} from "./settings-areas.js";
import { SETTINGS_COPY } from "./settings-copy.js";
import { SettingsValidationError } from "./settings-issues.js";
import {
	SETTINGS_LEAVES,
	type SettingsLeafNode,
	type SettingsLeafPath,
	settingsChangeKind,
	settingsLeaf,
} from "./settings-schema.js";
import { validateSettings } from "./settings-validate.js";
import { dataClassWord } from "./views/data-class-words.js";

export { DATA_CLASSES, dataClassOf, dataClassWord };

/**
 * The runtime facts a settings edit is checked against. Providers owns the runtime registry, so each editor passes
 * `settingsRuntimeFacts()` from domains/providers/settings-facts.ts.
 */
export interface SettingsRuntimeFacts {
	/** True when the runtime, registered or built in, is a local native runtime. */
	localNative(runtimeId: string): boolean;
	/** True when the runtime is registered and can only serve worker dispatch, not chat or memory. */
	workerOnly(runtimeId: string): boolean;
}

/** Accepted settings can still be inactive on the configured route (#432). */
export function settingInactiveNote(
	path: string,
	settings: Readonly<PancodeSettings>,
	facts: SettingsRuntimeFacts,
): string | null {
	if (path === "context.semantic.enabled" && settings.context.semantic.enabled && !semanticUsable(settings))
		return "Inactive until routes.embed and context.semantic.assetIdentity are pinned with pancode semantic configure.";
	if (path === "chat.prewarm" && settings.chat.prewarm) {
		const mainConnection = mainRoute(settings)?.connection ?? null;
		const connection = settings.connections.find((entry) => entry.id === mainConnection);
		const localNative = connection ? facts.localNative(connection.runtime) : false;
		if (!localNative && !(connection?.runtime === "litellm" && connection.cache?.deployment))
			return "Inactive on this chat route; prompt pre-warm requires a local native runtime or a declared LiteLLM cache deployment.";
	}
	return null;
}

/**
 * The settings path a Settings Center row edits. A guided row's id is its path; a raw row is `setting.<path>`, so it
 * never collides with the guided row for the same collection.
 */
export function settingsPathForRow(id: string): string {
	return id.startsWith("setting.") ? id.slice("setting.".length) : id;
}

export interface SettingControl {
	path: string;
	label: string;
	description: string;
	help?: string | undefined;
	choices?: readonly string[] | undefined;
	presets?: readonly string[];
	valueHelp?: Readonly<Record<string, string>>;
	labels?: Readonly<Record<string, string>>;
	kind: "boolean" | "number" | "string" | "list" | "json";
	optional: boolean;
	readOnly: boolean;
	/** Has a `/settings` row (hand-written or generated). A leaf without it lives only in the file. */
	menu?: true;
}

function controlFor(path: SettingsLeafPath, node: SettingsLeafNode): SettingControl {
	const copy = SETTINGS_COPY[path];
	const flags = node.flags ?? [];
	const raw = node.default;
	const kind: SettingControl["kind"] = flags.includes("structured")
		? "json"
		: Array.isArray(raw)
			? "list"
			: node.check.type === "int" || node.check.type === "num" || typeof raw === "number"
				? "number"
				: typeof raw === "boolean"
					? "boolean"
					: "string";
	return {
		path,
		label: copy?.label ?? path,
		description: copy?.description ?? `Configure ${path}. Changes are validated against PanCode's settings schema.`,
		help: copy?.help,
		choices: node.check.type === "enum" ? (node.shown ?? node.check.choices) : undefined,
		...(node.presets ? { presets: node.presets } : {}),
		...(copy?.values ? { valueHelp: copy.values } : {}),
		...(node.labels ? { labels: node.labels } : {}),
		kind,
		optional: raw === null || node.optional === true,
		readOnly: flags.includes("readOnly"),
		...(flags.includes("menu") ? { menu: true as const } : {}),
	};
}

/**
 * The shared UI catalog, one control per schema leaf in schema order with optional leaves last; it creates no new
 * persisted keys. A leaf without the `menu` flag stays valid in settings.yaml, `config inspect` and `configure`,
 * and is reached in /settings through "Edit settings file".
 */
export const SETTING_CONTROLS: readonly SettingControl[] = [
	...SETTINGS_LEAVES.filter(({ node }) => node.optional !== true),
	...SETTINGS_LEAVES.filter(({ node }) => node.optional === true),
]
	.filter(({ node }) => !node.flags?.includes("noControl"))
	.map(({ path, node }) => controlFor(path, node));

/** One area's complete control catalog, in its group order and then catalog order, as configure and the GUI list it. */
export function orderedAreaControls(area: SettingsAreaId): Array<{ group: string; control: SettingControl }> {
	return orderSettingsEntries(
		area,
		SETTING_CONTROLS.filter((control) => settingsAreaForPath(control.path) === area),
		(control) => control.path,
	).map((control) => ({ group: settingsPlacementForPath(control.path).group, control }));
}

/**
 * Interactive counterpart of `orderSettingsEntries`: rows are ordered by their
 * area's group sequence, then by the control catalog, so guided actions and live
 * entries stay beside the controls they represent.
 */
export function orderAreaEntries<T>(
	area: SettingsAreaId,
	entries: readonly T[],
	rowFor: (entry: T) => { id: string; path: string },
): T[] {
	const groups = SETTINGS_AREA_GROUPS[area];
	controlIndex ??= firstIndexByPath(SETTING_CONTROLS.map((control) => control.path));
	const catalog = controlIndex;
	return sortByRank(entries, (entry) => {
		const { id, path } = rowFor(entry);
		const group = groups.indexOf(settingsPlacementForRow(id, path).group);
		return [group < 0 ? groups.length : group, catalogRank(catalog, path, SETTING_CONTROLS.length)];
	});
}

/** Guided actions and live collection entries, keyed by setting path, stay beside the controls they represent. */
export function orderSettingsEntries<T>(
	area: SettingsAreaId,
	entries: readonly T[],
	pathFor: (entry: T) => string,
): T[] {
	const groups = SETTINGS_AREA_GROUPS[area];
	controlIndex ??= firstIndexByPath(SETTING_CONTROLS.map((control) => control.path));
	const catalog = controlIndex;
	return sortByRank(entries, (entry) => {
		const path = pathFor(entry);
		const group = path ? groups.indexOf(settingsPlacementForPath(path).group) : -1;
		return [group < 0 ? groups.length : group, catalogRank(catalog, path, SETTING_CONTROLS.length)];
	});
}

let controlIndex: ReadonlyMap<string, number> | undefined;

function firstIndexByPath(paths: readonly string[]): Map<string, number> {
	const index = new Map<string, number>();
	paths.forEach((path, at) => {
		if (!index.has(path)) index.set(path, at);
	});
	return index;
}

/** The first catalog control at the path or at any dotted ancestor of it; `missing` when none is listed. */
function catalogRank(index: ReadonlyMap<string, number>, path: string, missing: number): number {
	let rank = missing;
	for (let end = path.length; end > 0; end = path.lastIndexOf(".", end - 1)) {
		const at = index.get(path.slice(0, end));
		if (at !== undefined && at < rank) rank = at;
	}
	return rank;
}

/** A stable sort that ranks each entry once; a comparator that ranks per comparison cost /settings a frame. */
function sortByRank<T>(entries: readonly T[], rank: (entry: T) => readonly [number, number]): T[] {
	return entries
		.map((entry) => ({ entry, rank: rank(entry) }))
		.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1])
		.map(({ entry }) => entry);
}

/** `routes.<key>`: one entry of `routes` (a role, group, `use`, or `task.<job>`), the single-route edit configure_pancode offers. */
export function routeKeyOf(path: string): string | null {
	if (!path.startsWith("routes.")) return null;
	const key = path.slice("routes.".length);
	if (
		!key ||
		key !== key.trim() ||
		/\s/u.test(key) ||
		key === "__proto__" ||
		key === "constructor" ||
		key === "prototype"
	)
		return null;
	return key;
}

/** Matches the `SettingWrite.path` maxLength contract so oversized connection ids are marked read-only. */
const MAX_SETTING_WRITE_PATH_LENGTH = 200;

/** `connections.<id>.data`: one connection's data class declaration (`yours`, `no-retention`, `hosted`, or a per-model map). */
function connectionDataIdOf(path: string): string | null {
	if (!path.startsWith("connections.") || !path.endsWith(".data")) return null;
	if (path.length > MAX_SETTING_WRITE_PATH_LENGTH) return null;
	const id = path.slice("connections.".length, -".data".length);
	if (
		!id ||
		id !== id.trim() ||
		/\s/u.test(id) ||
		id.includes(".") ||
		id === "__proto__" ||
		id === "constructor" ||
		id === "prototype"
	)
		return null;
	return id;
}

export function settingControl(path: string): SettingControl | undefined {
	const routeKey = routeKeyOf(path);
	if (routeKey !== null) {
		const description =
			routeKey === "use"
				? "Active route set name; blank clears routes.use."
				: routeKey.startsWith("task.")
					? `Agent id for ${routeKey}; blank clears the task route.`
					: `Route for ${routeKey} as connection/model[:thinking], off, main, or JSON array/object; blank clears it.`;
		return {
			path,
			label: `Route ${routeKey}`,
			description,
			kind: "string",
			optional: true,
			readOnly: false,
		};
	}
	const connDataId = connectionDataIdOf(path);
	if (connDataId !== null) {
		return {
			path,
			label: `${connDataId} data class`,
			description:
				SETTINGS_COPY["connections[].data"]?.description ?? "Where conversation bytes sent to this connection go.",
			kind: "string",
			optional: true,
			readOnly: false,
			choices: DATA_CLASSES,
		};
	}
	return SETTING_CONTROLS.find((control) => control.path === path);
}

export const REDACTED_PROXY_PATH = "safety.egress.upstreamProxy";

/** True when a setting value carries credentials that no display or prefill may show. */
export function hasRedactedControlCredentials(path: string, value: unknown): boolean {
	if (path !== REDACTED_PROXY_PATH || typeof value !== "string") return false;
	return redactedUpstreamProxy(value) !== value;
}

export function formatControlValue(value: unknown, path?: string): string {
	if (path === REDACTED_PROXY_PATH && typeof value === "string") return redactedUpstreamProxy(value);
	return value === undefined || value === null
		? "(automatic)"
		: typeof value === "object"
			? JSON.stringify(value)
			: String(value);
}

function parseControlValue(control: SettingControl, text: string): unknown {
	const input = text.trim();
	if (control.readOnly)
		throw new Error("This value is recorded by its dedicated confirmation flow; it cannot be edited here.");
	if (connectionDataIdOf(control.path) !== null) {
		if (!input) return undefined;
		if (input.startsWith("{")) return JSON.parse(input);
		if (!(DATA_CLASSES as readonly string[]).includes(input))
			throw new Error(`Choose one of: ${DATA_CLASSES.join(", ")}, or a JSON map of model id to data class.`);
		return input;
	}
	if (!input && control.optional) return settingsLeaf(control.path)?.optional ? undefined : null;
	if (control.choices && !control.choices.includes(input))
		throw new Error(`Choose one of: ${control.choices.join(", ")}.`);
	if (control.kind === "boolean") {
		if (input !== "true" && input !== "false") throw new Error("Choose true or false.");
		return input === "true";
	}
	if (control.kind === "number") {
		const value = input ? Number(input) : Number.NaN;
		if (!Number.isFinite(value)) throw new Error("Enter a finite number.");
		return value;
	}
	if (control.path === "fleet.concurrency") {
		if (input === "auto") return "auto";
		const value = Number(input);
		if (!Number.isSafeInteger(value) || value < 1) throw new Error("Use auto or a positive whole number.");
		return value;
	}
	if (control.path === "chat.replyLanguage") {
		const parsed = parseReplyLanguage(input);
		if (!parsed.ok) throw new Error(parsed.reason);
		return parsed.tag;
	}
	if (control.kind === "json") return JSON.parse(input);
	if (control.kind === "list")
		return input
			? input
					.split(",")
					.map((value) => value.trim())
					.filter(Boolean)
			: [];
	return text;
}

/** Validate the whole proposed configuration so cross-field constraints are honored by both editors. */
export function applyControlValue(
	settings: PancodeSettings,
	path: string,
	text: string,
	_facts: SettingsRuntimeFacts,
): void {
	const control = settingControl(path);
	if (!control) throw new Error(`Unknown settings control: ${path}`);
	const candidate = structuredClone(settings);
	const value = parseControlValue(control, text);
	const routeKey = routeKeyOf(path);
	const connDataId = connectionDataIdOf(path);
	if (routeKey !== null) {
		if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
			delete candidate.routes[routeKey];
		} else {
			let entryValue: unknown = value;
			if (typeof value === "string") {
				const trimmed = value.trim();
				if (trimmed.startsWith("[") || trimmed.startsWith("{")) entryValue = JSON.parse(trimmed);
				else entryValue = trimmed;
			}
			const parsed = parseRouteTable({ [routeKey]: entryValue });
			if (parsed.issues.length > 0) throw new Error(parsed.issues[0]?.message ?? `Invalid route for ${routeKey}`);
			candidate.routes[routeKey] = entryValue as PancodeSettings["routes"][string];
		}
	} else if (connDataId !== null) {
		const entry = candidate.connections.find((connection) => connection.id === connDataId);
		if (!entry) throw new Error(`Unknown connection: ${connDataId}`);
		if (value === undefined || value === null) delete entry.data;
		else entry.data = value as NonNullable<PancodeSettings["connections"][number]["data"]>;
	} else setAtPath(candidate, path, value);
	const result = validateSettings(candidate);
	if (result.issues.length) throw new SettingsValidationError(result.issues);
	if (
		path === "chat.modelPicker.favorites" &&
		JSON.stringify(value) !== JSON.stringify(result.settings.chat.modelPicker.favorites)
	)
		throw new Error("Use connection-id/model-id favorites from an existing connection.");
	if (routeKey !== null) {
		settings.routes = result.settings.routes;
		detachRouteLayers(settings);
	} else if (connDataId !== null) {
		settings.connections = result.settings.connections;
	} else {
		setAtPath(settings, path, getAtPath(candidate, path));
		if (path === "routes" || path === "routeSets") detachRouteLayers(settings);
	}
}

export function controlInstructions(control: SettingControl, surface: "configure" | "settings" = "configure"): string {
	const fractional =
		control.path === "context.compaction.threshold" ||
		control.path === "context.workingSet.target" ||
		control.path === "context.workingSet.rearmFraction";
	let entry = "";
	if (control.kind === "json") entry = "Enter JSON for this collection.";
	else if (control.kind === "list") entry = "Enter comma-separated values; clear the field for an empty list.";
	else if (control.path === "fleet.concurrency") entry = "Enter auto or a positive whole number.";
	else if (control.path === "chat.replyLanguage") entry = "Enter a BCP 47 language tag, such as el, en, or pt-BR.";
	else if (control.path === "fleet.worktrees.root")
		entry = "Enter disk, tmpfs for memory storage, auto, or an absolute directory.";
	else if (fractional) entry = "Enter a fraction, such as 0.6 for 60%.";
	else if (control.path.endsWith("Ms")) entry = "Enter milliseconds; 1000 means one second.";
	else if (control.path.endsWith("Bytes")) entry = "Enter bytes; 1024 means one KB.";
	else if (control.path === "interface.frameRate")
		entry = "Enter a whole number from 1 to 1000, matching your display's refresh rate.";
	else if (control.kind === "number") entry = "Enter a number; invalid values leave the setting unchanged.";
	return [
		control.description,
		control.help,
		...Object.entries(control.valueHelp ?? {})
			.filter(([value]) => value !== "*")
			.map(([value, help]) => `${value === "" ? "blank" : value}: ${help}`),
		settingsChangeKind(control.path) === "restartRequired"
			? "Takes effect in the next session."
			: settingsChangeKind(control.path) === "hotReload"
				? "A running session can apply this immediately."
				: "Used by the next relevant request, dispatch, or explicit open.",
		entry,
		control.optional ? "Clear the field to use the automatic/default behavior." : "",
		surface === "configure" ? `Open /settings ${settingsAreaForPath(control.path)} to change this in chat.` : "",
	]
		.filter(Boolean)
		.join("\n");
}
