// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Runtime keybinding manager. Wraps pi-tui's `KeybindingsManager` with
 * PanCode's definition table (PANCODE_KEYBINDINGS) and any user overrides loaded
 * from `settings.yaml.keybindings`. Exposes a narrow surface so the
 * interactive layer and overlays never reach into pi-tui directly:
 *
 *   - `matches(data, id)`  : replaces raw byte comparisons in the router
 *   - `getKeys(id)`        : resolved KeyId[] for a binding, for help display
 *   - `getDescription(id)` : the sentence `/help` shows
 *   - `getLabel(id)`       : the short name every other surface shows
 *   - `actionLabel(id)`    : the one spelling hints show (`Alt+M`, or `Ctrl+G M`)
 *   - `fullActionLabel(id)`: every route, for `/help` (`Alt+M · Ctrl+G M`)
 *   - `getConflicts()`     : duplicate-binding diagnostics for /settings
 *   - `hotkeyEntries()`    : ordered list for the global /help section
 *   - `overrideCount()`    : count of entries the user has customized
 *   - `invalidCount()`     : count of user entries that failed validation
 *   - `invalidBindings()`  : details for the /settings diagnostic row
 *   - `platformWarnings()` : user bindings that cannot fire in this terminal
 *
 * The manager also installs itself as pi-tui's global via `setKeybindings`
 * so editor/select components honor overrides out of the box.
 *
 * User overrides go through `validateKeybindings` first. Unmappable strings
 * (e.g. `pancode.exit: "banana"`) are dropped so they cannot silently replace
 * the default binding; they still surface through `invalidBindings()` so
 * `/settings` and the boot stderr notice can point at the offending entry.
 */

import type { PancodeSettings } from "../core/config.js";
import { GLYPH } from "../core/glyphs.js";
import { detectTerminalKeyHost, rewriteTerminalKeyInput, type TerminalKeyHost } from "../core/terminal-keys.js";
import type { PancodeKeybinding } from "../domains/config/keybindings.js";
import {
	PANCODE_APP_KEYBINDING_IDS,
	PANCODE_APP_KEYBINDINGS,
	PANCODE_KEYBINDINGS,
} from "../domains/config/keybindings.js";
import {
	getKeybindings,
	KeybindingsManager,
	matchesKey as matchesPiKey,
	setKeybindings,
} from "../engine/keybinding-registry.js";
import type { Keybinding, KeybindingConflict, KeybindingsConfig, KeyId } from "../engine/tui.js";
import { keyName } from "./theme/labels.js";

interface InvalidKeybinding {
	/** Action id the user tried to rebind. */
	id: string;
	/** The exact strings that failed validation. */
	keys: ReadonlyArray<string>;
}

interface TerminalKeySupport {
	name: string;
	supportsCsiU: boolean;
	reason: string;
	altLetterMode?: "meta" | "text";
	ideReservedKeys?: ReadonlyArray<string>;
	menuLetters?: ReadonlySet<string>;
	leaderKeys?: ReadonlyArray<KeyId>;
	hint?: string | null;
}

interface PlatformKeybindingWarning {
	id: string;
	keys: ReadonlyArray<string>;
	terminal: string;
	reason: string;
	source: "default" | "user";
	leader?: string;
	hint?: string | null;
}

interface LeaderTarget {
	key: string;
	/** More suffixes that select this row, which the menu lists once under `key`. */
	aliases?: ReadonlyArray<string>;
	id: Keybinding;
	label?: string;
	disabledReason?: string;
}

export interface PancodeKeybindingManager {
	matches(data: string, id: Keybinding): boolean;
	matchesKey(data: string, keyId: KeyId): boolean;
	getKeys(id: Keybinding): ReadonlyArray<KeyId>;
	getDescription(id: Keybinding): string;
	getLabel(id: Keybinding): string;
	readonly generation: number;
	reload(overrides: Readonly<Record<string, string | string[]>>): void;
	onReload(listener: () => void): () => void;
	isDisabled(id: Keybinding): boolean;
	actionLabel(id: Keybinding): string;
	fullActionLabel(id: Keybinding): string;
	hostHint(): string | null;
	getConflicts(): ReadonlyArray<KeybindingConflict>;
	overrideCount(): number;
	invalidCount(): number;
	invalidBindings(): ReadonlyArray<InvalidKeybinding>;
	platformWarnings(): ReadonlyArray<PlatformKeybindingWarning>;
	keyReach(id: Keybinding): {
		arrives: boolean;
		reason: string | null;
		unreachableKeys?: ReadonlyArray<{ key: KeyId; reason: string }>;
	};
	leaderTargets(): ReadonlyArray<LeaderTarget>;
	hotkeyEntries(): ReadonlyArray<{ id: Keybinding; keys: string; description: string; source: "default" | "user" }>;
}

const BASE_SPECIAL_KEYS = new Set([
	"escape",
	"esc",
	"enter",
	"return",
	"tab",
	"space",
	"backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);

const BASE_SYMBOL_KEYS = new Set([
	"`",
	"-",
	"=",
	"[",
	"]",
	"\\",
	";",
	"'",
	",",
	".",
	"/",
	"!",
	"@",
	"#",
	"$",
	"%",
	"^",
	"&",
	"*",
	"(",
	")",
	"_",
	"+",
	"|",
	"~",
	"{",
	"}",
	":",
	"<",
	">",
	"?",
]);

const MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);

/**
 * Return true when `keyId` parses to a base key that pi-tui's `matchesKey`
 * can resolve. Mirrors pi-tui's own parser: lowercase, split on `+`, accept
 * up to four distinct modifiers followed by a single base key. Does not
 * attempt to exercise pi-tui's matcher; we just reject identifiers that
 * would silently fail at match time.
 */
function canonicalKey(key: string): string {
	const parts = key.toLowerCase().split("+");
	let base = parts.pop() ?? "";
	if (base === "esc") base = "escape";
	if (base === "return") base = "enter";
	const modifiers = ["ctrl", "alt", "shift", "super"].filter((mod) => parts.includes(mod));
	return [...modifiers, base].join("+");
}

function isValidKeyId(keyId: unknown): boolean {
	if (typeof keyId !== "string" || keyId.length === 0) return false;
	const parts = keyId.toLowerCase().split("+");
	if (parts.length === 0) return false;
	const base = parts[parts.length - 1];
	if (!base) return false;
	const mods = parts.slice(0, -1);
	const seen = new Set<string>();
	for (const mod of mods) {
		if (!MODIFIERS.has(mod)) return false;
		if (seen.has(mod)) return false;
		seen.add(mod);
	}
	if (base.length === 1) {
		const ch = base.charCodeAt(0);
		const isLetter = ch >= 97 && ch <= 122;
		const isDigit = ch >= 48 && ch <= 57;
		return isLetter || isDigit || BASE_SYMBOL_KEYS.has(base);
	}
	return BASE_SPECIAL_KEYS.has(base);
}

interface ValidationResult {
	valid: KeybindingsConfig;
	invalid: ReadonlyArray<InvalidKeybinding>;
}

/**
 * Normalize and validate the raw `settings.interface.keybindings` block. Invalid
 * entries are dropped from the returned `valid` config so pi-tui keeps
 * the default binding in effect; callers render `invalid` as a diagnostic.
 */
export function validateKeybindings(raw: Readonly<Record<string, string | string[]>>): ValidationResult {
	const valid: KeybindingsConfig = {};
	const invalid: InvalidKeybinding[] = [];
	for (const [id, value] of Object.entries(raw)) {
		if (!Object.hasOwn(PANCODE_KEYBINDINGS, id)) {
			invalid.push({ id, keys: ["unknown action ID; use /help"] });
			continue;
		}
		if (typeof value === "string") {
			if (isValidKeyId(value)) {
				valid[id] = canonicalKey(value) as KeyId;
			} else {
				invalid.push({ id, keys: [value] });
			}
			continue;
		}
		if (Array.isArray(value)) {
			const accepted: KeyId[] = [];
			const rejected: string[] = [];
			for (const entry of value) {
				if (typeof entry !== "string") {
					rejected.push(String(entry));
					continue;
				}
				if (isValidKeyId(entry)) {
					accepted.push(canonicalKey(entry) as KeyId);
				} else {
					rejected.push(entry);
				}
			}
			if (accepted.length > 0 || value.length === 0) valid[id] = accepted;
			if (rejected.length > 0) invalid.push({ id, keys: rejected });
		}
	}
	return { valid, invalid };
}

/**
 * One-line stderr notice for unmappable user keybindings. We keep the
 * default binding in effect (the invalid entry is dropped before pi-tui
 * sees it); the notice points the operator at the offending ids and the
 * two places to fix them.
 */
export function formatInvalidKeybindingNotice(invalid: ReadonlyArray<InvalidKeybinding>): string {
	const count = invalid.reduce((sum, entry) => sum + entry.keys.length, 0);
	const detail = invalid.flatMap((entry) => entry.keys.map((key) => `${entry.id}="${key}"`)).join(", ");
	return `PanCode: ${count} invalid keybinding${count === 1 ? "" : "s"} in settings.yaml (defaults kept): ${detail}. Fix settings.yaml or run \`pancode doctor\`.\n`;
}

function terminalKeySupportFromHost(host: TerminalKeyHost): TerminalKeySupport {
	const isVscode = host.layers.some((layer) => layer.id === "vscode");
	return {
		name: host.name,
		supportsCsiU: host.supportsCsiU,
		reason: host.hint ?? (host.supportsCsiU ? "CSI-u capable terminal" : "CSI-u support not detected"),
		altLetterMode: host.optionTypesText ? "text" : "meta",
		...(isVscode ? { ideReservedKeys: ["ctrl+p", "shift+ctrl+p", "ctrl+l"] } : {}),
		menuLetters: host.menuLetters,
		leaderKeys: host.leaderKeys,
		hint: host.hint,
	};
}

function detectTerminalKeySupport(
	env: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> = process.env,
): TerminalKeySupport {
	return terminalKeySupportFromHost(detectTerminalKeyHost(env));
}

function keyRequiresCsiU(keyId: string): boolean {
	const parts = keyId.toLowerCase().split("+");
	if (parts.length < 3) return false;
	const base = parts[parts.length - 1] ?? "";
	const modifiers = new Set(parts.slice(0, -1));
	if (!modifiers.has("shift") || !modifiers.has("ctrl")) return false;
	if (base.length !== 1) return false;
	const code = base.charCodeAt(0);
	const isLetter = code >= 97 && code <= 122;
	const isDigit = code >= 48 && code <= 57;
	return isLetter || isDigit || BASE_SYMBOL_KEYS.has(base);
}

function normalizeBindingValue(value: KeyId | KeyId[] | undefined): string[] {
	if (value === undefined) return [];
	return (Array.isArray(value) ? value : [value]).map(String);
}

function defaultBindingValue(id: PancodeKeybinding): string[] {
	const value = PANCODE_APP_KEYBINDINGS[id].defaultKeys;
	return normalizeBindingValue(value as KeyId | KeyId[]);
}

function normalizeKeyForRisk(keyId: string): string {
	return keyId.toLowerCase().replace(/^ctrl\+shift\+/, "shift+ctrl+");
}

function altLetterBase(keyId: string): string | null {
	const parts = keyId.toLowerCase().split("+");
	if (parts.length !== 2 || parts[0] !== "alt") return null;
	const base = parts[1] ?? "";
	return base.length === 1 && base >= "a" && base <= "z" ? base : null;
}

function altLetterUsesMenu(keyId: string, support: TerminalKeySupport): boolean {
	const base = altLetterBase(keyId);
	if (base === null) return false;
	if (support.menuLetters !== undefined) return support.menuLetters.has(base);
	return support.altLetterMode === "text";
}

function terminalReservedReason(keyId: string): string | null {
	const key = normalizeKeyForRisk(keyId);
	if (key === "ctrl+s")
		return "an intermediary may intercept this chord; Node raw mode normally disables terminal flow control";
	if (key === "ctrl+z")
		return "an intermediary may intercept this chord; Node raw mode normally disables signal generation";
	return null;
}

function keyRiskReason(keyId: string, support: TerminalKeySupport): string | null {
	const key = normalizeKeyForRisk(keyId);
	if (!support.supportsCsiU && keyRequiresCsiU(key)) return `needs CSI-u; ${support.reason}`;
	if (altLetterUsesMenu(key, support)) return support.reason;
	if (support.ideReservedKeys?.map(normalizeKeyForRisk).includes(key)) return `${support.name} may reserve this chord`;
	return terminalReservedReason(key);
}

const HOST_DEFAULT_WARNING_ID = "pancode.host.defaults";

function detectPlatformKeybindingWarnings(
	userBindings: Readonly<KeybindingsConfig>,
	support: TerminalKeySupport = detectTerminalKeySupport(),
): ReadonlyArray<PlatformKeybindingWarning> {
	const warnings: PlatformKeybindingWarning[] = [];
	const hostDefaultKeys: string[] = [];
	const leaderMoved =
		support.leaderKeys !== undefined && support.leaderKeys[0] !== undefined && support.leaderKeys[0] !== "ctrl+g";
	for (const id of PANCODE_APP_KEYBINDING_IDS) {
		const userValue = userBindings[id];
		const source = userValue === undefined ? "default" : "user";
		const keys = userValue === undefined ? defaultBindingValue(id) : normalizeBindingValue(userValue);
		if (source === "default" && id === "pancode.leader" && leaderMoved) {
			hostDefaultKeys.push("ctrl+g");
			continue;
		}
		const risky = keys.filter((key) => {
			// Intercepting Ctrl-Z still performs the suspend action (#413).
			if (id === "pancode.suspend" && normalizeKeyForRisk(key) === "ctrl+z") return false;
			return keyRiskReason(key, support) !== null;
		});
		if (risky.length === 0) continue;
		const firstReason = keyRiskReason(risky[0] ?? "", support) ?? support.reason;
		if (source === "default" && risky.every((key) => altLetterUsesMenu(key, support))) {
			hostDefaultKeys.push(...risky);
			continue;
		}
		warnings.push({ id, keys: risky, terminal: support.name, reason: firstReason, source });
	}
	if (hostDefaultKeys.length > 0) {
		warnings.unshift({
			id: HOST_DEFAULT_WARNING_ID,
			keys: [...new Set(hostDefaultKeys)],
			terminal: support.name,
			reason: support.hint ?? support.reason,
			source: "default",
			leader: support.leaderKeys?.[0] ?? "ctrl+g",
			hint: support.hint ?? null,
		});
	}
	return warnings;
}

function isHostDefaultWarning(warning: PlatformKeybindingWarning): boolean {
	return warning.id === HOST_DEFAULT_WARNING_ID;
}

export function formatPlatformKeybindingNotice(warnings: ReadonlyArray<PlatformKeybindingWarning>): string {
	const hostDefault = warnings.find(isHostDefaultWarning);
	if (hostDefault && warnings.length === 1) {
		const leaderTaken = hostDefault.keys.some((key) => normalizeKeyForRisk(key) === "ctrl+g");
		const altKeys = hostDefault.keys.filter((key) => altLetterBase(key) !== null).map((key) => formatKeyLabel(key));
		const leader = formatKeyLabel(hostDefault.leader ?? "ctrl+g");
		const clauses: string[] = [];
		if (leaderTaken) clauses.push(`${hostDefault.terminal} takes Ctrl+G, so ${leader} opens the actions menu.`);
		if (altKeys.length > 0) {
			const subject = leaderTaken ? "It also takes" : `${hostDefault.terminal} takes`;
			const hintTail = hostDefault.hint ? ` ${hostDefault.hint}.` : "";
			clauses.push(
				`${subject} ${altKeys.join(", ")}; ${leader} and the same letter does the same thing, and the hints say so.${hintTail}`,
			);
		}
		return `PanCode keybinding notice: ${clauses.join(" ")}\n`;
	}
	const count = warnings.reduce((sum, entry) => sum + entry.keys.length, 0);
	const detail = warnings
		.flatMap((entry) => entry.keys.map((key) => `${entry.id}="${key}" (${entry.source}, ${entry.reason})`))
		.join(", ");
	return `PanCode keybinding notice: ${count} keybinding${count === 1 ? "" : "s"} may not fire reliably in this terminal: ${detail}. Rebind in settings.yaml or inspect /help.\n`;
}

function joinKeys(keys: ReadonlyArray<KeyId>): string {
	if (keys.length === 0) return "(unbound)";
	if (keys.length === 1) return String(keys[0]);
	return keys.join(" / ");
}

const VIEWPORT_LEADER_TARGETS: LeaderTarget[] = [
	{ key: "z", id: "tui.editor.undo" },
	{ key: "r", id: "tui.altScreen.search" },
	{ key: "p", id: "tui.altScreen.pageUp" },
	{ key: "n", id: "tui.altScreen.pageDown" },
	{ key: "home", id: "tui.altScreen.top" },
	{ key: "end", id: "tui.altScreen.bottom" },
	{ key: "", id: "tui.altScreen.previousPrompt" },
	{ key: "", id: "tui.altScreen.nextPrompt" },
];

function keybindingScope(id: string): string {
	if (id.startsWith("pancode.")) return "composer";
	if (id.startsWith("tui.select.")) return "selection";
	if (/tui.altScreen.search(Next|Previous|Close)/u.test(id)) return "search";
	if (id.startsWith("tui.altScreen.")) return "fullscreen composer";
	return "editable field";
}

function legacyKey(key: string): string {
	const canonical = canonicalKey(key);
	return (
		({ "ctrl+i": "tab", "ctrl+m": "enter", "ctrl+[": "escape", "ctrl+_": "ctrl+-" } as Record<string, string>)[
			canonical
		] ?? canonical
	);
}

/** Selection, search and editable input deliberately share delivered keys. */
function scopesOverlap(a: string, b: string): boolean {
	const left = keybindingScope(a),
		right = keybindingScope(b);
	if (left === "selection" || right === "selection") return left === right;
	if (left === "search" || right === "search") return left === right;
	if (
		(a === "pancode.exit" && b === "tui.editor.deleteCharForward") ||
		(b === "pancode.exit" && a === "tui.editor.deleteCharForward")
	)
		return false;
	return true;
}

/**
 * A fullscreen viewport key and an editor key that both keep their shipped
 * binding share it by design: pi-tui's `tui.altScreen.*` defaults shadow the
 * unmodified editor keys in fullscreen mode (PageUp scrolls the viewport, and
 * Ctrl+PageUp still pages the editor). That is a scope, not a conflict. A user
 * who rebinds either side has chosen the overlap, so it is still reported.
 */
function isShippedFullscreenShadow(inner: KeybindingsManager, a: string, b: string): boolean {
	const scopes = [keybindingScope(a), keybindingScope(b)];
	if (!scopes.includes("fullscreen composer") || !scopes.includes("editable field")) return false;
	const user = inner.getUserBindings();
	return user[a] === undefined && user[b] === undefined;
}

function effectiveConflicts(inner: KeybindingsManager): KeybindingConflict[] {
	const overlaps = (a: string, b: string): boolean => scopesOverlap(a, b) && !isShippedFullscreenShadow(inner, a, b);
	const keys = new Map<string, string[]>();
	for (const id of Object.keys(PANCODE_KEYBINDINGS) as Keybinding[]) {
		for (const key of inner.getKeys(id)) {
			const canonical = legacyKey(key);
			const ids = keys.get(canonical) ?? [];
			if (!ids.includes(id)) ids.push(id);
			keys.set(canonical, ids);
		}
	}
	return [...keys]
		.filter(
			([, ids]) => ids.length > 1 && ids.some((id, index) => ids.slice(index + 1).some((other) => overlaps(id, other))),
		)
		.map(([key, keybindings]) => ({
			key: key as KeyId,
			keybindings: keybindings.filter((id) => keybindings.some((other) => other !== id && overlaps(id, other))),
		}));
}

function buildManager(
	overrides: Readonly<Record<string, string | string[]>>,
	env: Readonly<Record<string, string | undefined>>,
	install: boolean,
	host?: TerminalKeyHost,
): PancodeKeybindingManager {
	let validated = validateKeybindings(overrides);
	// Only runtime host detection moves the leader; the shipped registry stays "ctrl+g".
	const definitions = host
		? {
				...PANCODE_KEYBINDINGS,
				"pancode.leader": { ...PANCODE_KEYBINDINGS["pancode.leader"], defaultKeys: [...host.leaderKeys] },
			}
		: PANCODE_KEYBINDINGS;
	const inner = new KeybindingsManager(definitions, validated.valid);
	if (install) setKeybindings(inner);
	let generation = 0;
	const listeners = new Set<() => void>();
	let memoInput: string | undefined;
	let memoAliased: string | null = null;
	// Manager matching applies Greek-layout aliases; a bare macOS Option character stays text.
	const aliasedInput = (data: string): string | null => {
		if (data !== memoInput) {
			memoInput = data;
			memoAliased = rewriteTerminalKeyInput(data);
		}
		return memoAliased;
	};
	const matchesWithAlias = <T>(data: string, target: T, check: (input: string, target: T) => boolean): boolean => {
		if (check(data, target)) return true;
		const aliased = aliasedInput(data);
		return aliased !== null && check(aliased, target);
	};
	const isDisabled = (id: Keybinding): boolean => {
		const value = inner.getUserBindings()[id];
		return Array.isArray(value) && value.length === 0;
	};
	const leaderTargets = (): LeaderTarget[] => {
		if (inner.getKeys("pancode.leader").length === 0) return [];
		const app = PANCODE_APP_KEYBINDING_IDS.flatMap((id) => {
			const descriptor = PANCODE_APP_KEYBINDINGS[id];
			if (!("leader" in descriptor)) return [];
			return [
				{ key: descriptor.leader, ...("leaderAlias" in descriptor ? { aliases: [descriptor.leaderAlias] } : {}), id },
			];
		});
		return [...app, ...VIEWPORT_LEADER_TARGETS].filter(({ id }) => !isDisabled(id));
	};
	const support = host ? terminalKeySupportFromHost(host) : detectTerminalKeySupport(env);
	const menuSpelling = (id: Keybinding): string | null => {
		const suffix = leaderTargets().find((entry) => entry.id === id)?.key;
		const leader = inner.getKeys("pancode.leader")[0];
		return leader && suffix ? `${formatKeyLabel(leader)} ${formatKeyLabel(suffix)}` : null;
	};
	const actionLabel = (id: Keybinding): string =>
		isDisabled(id)
			? "unbound; see /help"
			: (preferredSpelling(inner.getKeys(id), menuSpelling(id), support, id) ?? "unbound; see /help");
	const fullActionLabel = (id: Keybinding): string =>
		[
			inner
				.getKeys(id)
				.map((key) => formatKeyLabel(key))
				.join(" / "),
			menuSpelling(id) ?? "",
		]
			.filter(Boolean)
			.join(` ${GLYPH.sep} `) || "unbound; see /help";
	return {
		matches: (data, id) => matchesWithAlias(data, id, (input, action) => inner.matches(input, action)),
		matchesKey: (data, keyId) => matchesWithAlias(data, keyId, matchesPiKey),
		getKeys: (id) => inner.getKeys(id),
		getDescription: (id) => inner.getDefinition(id).description ?? "",
		getLabel: (id) => labelOf(id, inner.getDefinition(id).description ?? ""),
		getConflicts: () => effectiveConflicts(inner),
		get generation() {
			return generation;
		},
		reload(next) {
			validated = validateKeybindings(next);
			inner.setUserBindings(validated.valid);
			if (install) setKeybindings(inner);
			generation += 1;
			for (const listener of listeners) listener();
		},
		onReload(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		isDisabled,
		actionLabel,
		fullActionLabel,
		hostHint: () => host?.hint ?? null,
		overrideCount: () => Object.keys(validated.valid).length,
		invalidCount: () => validated.invalid.reduce((sum, entry) => sum + entry.keys.length, 0),
		invalidBindings: () => validated.invalid,
		platformWarnings: () => detectPlatformKeybindingWarnings(validated.valid, support),
		// Per-action reachability from existing host detection so /help marks folded default Alt keys (#59).
		keyReach: (id) => {
			const keys = inner.getKeys(id);
			if (keys.length === 0) return { arrives: true, reason: null };
			let hasReachable = false;
			const unreachableKeys: Array<{ key: KeyId; reason: string }> = [];
			for (const key of keys) {
				const risk = keyUnreachableReason(id, key, support);
				if (risk === null) {
					hasReachable = true;
				} else {
					unreachableKeys.push({ key, reason: risk });
				}
			}
			if (hasReachable) {
				return {
					arrives: true,
					reason: null,
					...(unreachableKeys.length > 0 ? { unreachableKeys } : {}),
				};
			}
			return {
				arrives: false,
				reason: unreachableKeys[0]?.reason ?? null,
				...(unreachableKeys.length > 0 ? { unreachableKeys } : {}),
			};
		},
		leaderTargets,
		hotkeyEntries: () =>
			(Object.keys(PANCODE_KEYBINDINGS) as Keybinding[]).map((id) => ({
				id,
				keys: joinKeys(inner.getKeys(id)),
				description: `${inner.getDefinition(id).description ?? ""} (${keybindingScope(id)}${isDisabled(id) ? "; disabled by user" : ""})${id === "tui.input.copy" ? "; composer Ctrl+C cancels; use native terminal clipboard" : ""}`,
				source: validated.valid[id] === undefined ? "default" : "user",
			})),
	};
}

export function createKeybindingManager(
	settings: Readonly<PancodeSettings>,
	env: Readonly<Record<string, string | undefined>> = process.env,
	host?: TerminalKeyHost,
): PancodeKeybindingManager {
	return buildManager(settings.interface.keybindings ?? {}, env, true, host);
}

/** Build a keybinding manager without installing it as the process-wide pi-tui registry. */
export function createKeybindingManagerView(
	overrides: Readonly<Record<string, string | string[]>> = {},
	env: Readonly<Record<string, string | undefined>> = {},
	host?: TerminalKeyHost,
): PancodeKeybindingManager {
	return buildManager(overrides, env, false, host);
}

/** pi-tui describes its viewport actions in renderer terms ("primary scroll view"); menus show these. */
const VIEWPORT_LABELS: Partial<Record<Keybinding, string>> = {
	"tui.altScreen.search": "Search transcript",
	"tui.altScreen.pageUp": "Page up",
	"tui.altScreen.pageDown": "Page down",
	"tui.altScreen.top": "Top",
	"tui.altScreen.bottom": "Bottom",
	"tui.altScreen.previousPrompt": "Previous prompt",
	"tui.altScreen.nextPrompt": "Next prompt",
};

function labelOf(id: Keybinding, fallback: string): string {
	if (Object.hasOwn(PANCODE_APP_KEYBINDINGS, id)) return PANCODE_APP_KEYBINDINGS[id as PancodeKeybinding].label;
	return VIEWPORT_LABELS[id] ?? fallback;
}

function keyUnreachableReason(id: Keybinding | undefined, key: KeyId, support: TerminalKeySupport): string | null {
	// Intercepting Ctrl-Z still performs the suspend action (#413).
	if (id === "pancode.suspend" && normalizeKeyForRisk(key) === "ctrl+z") return null;
	return altLetterUsesMenu(key, support) ? (support.hint ?? support.reason) : keyRiskReason(key, support);
}

/**
 * The one spelling a hint shows: the first direct key that arrives in this terminal, or the menu
 * route when no direct key arrives. A terminal that composes Option-letter as text or lacks CSI-u
 * gets a working sibling key or the menu route instead, because a hint naming a key that cannot
 * arrive teaches nothing.
 */
function preferredSpelling(
	keys: ReadonlyArray<KeyId>,
	menu: string | null,
	support: TerminalKeySupport,
	id?: Keybinding,
): string | null {
	const reachable = keys.find((key) => keyUnreachableReason(id, key, support) === null);
	if (reachable) return formatKeyLabel(reachable);
	if (menu) return menu;
	const direct = keys[0];
	return direct ? formatKeyLabel(direct) : null;
}

/**
 * The hint spelling of an action from the installed bindings: `Alt+M`, `Ctrl+G Y` for a
 * menu-only action, or null when the operator disabled it or nothing reaches it, so a hint
 * never names a key that does not work. Before PanCode installs its registry the shipped
 * defaults answer. Editor and viewport actions spell their first key.
 */
export function actionKeyLabel(
	actionId: Keybinding,
	env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
	const bindings = getKeybindings();
	const installed = bindings.getDefinition("pancode.leader") !== undefined;
	const keysOf = (id: Keybinding): ReadonlyArray<KeyId> =>
		!installed && Object.hasOwn(PANCODE_APP_KEYBINDINGS, id)
			? (defaultBindingValue(id as PancodeKeybinding) as KeyId[])
			: bindings.getKeys(id);
	const user = bindings.getUserBindings()[actionId];
	if (Array.isArray(user) && user.length === 0) return null;
	let letter = VIEWPORT_LEADER_TARGETS.find(({ id }) => id === actionId)?.key;
	if (Object.hasOwn(PANCODE_APP_KEYBINDINGS, actionId)) {
		const descriptor = PANCODE_APP_KEYBINDINGS[actionId as PancodeKeybinding];
		if ("leader" in descriptor) letter = descriptor.leader;
	}
	const leader = keysOf("pancode.leader")[0];
	const menu = leader && letter ? `${formatKeyLabel(leader)} ${formatKeyLabel(letter)}` : null;
	return preferredSpelling(keysOf(actionId), menu, detectTerminalKeySupport(env), actionId);
}

/** A modal owner's fixed Alt key has the same portable menu suffix. */
export function localActionKeyLabel(
	key: KeyId,
	env: Readonly<Record<string, string | undefined>> = process.env,
): string {
	const leader = getKeybindings().getKeys("pancode.leader")[0];
	const menu = leader ? `${formatKeyLabel(leader)} ${formatKeyLabel(key.slice(-1))}` : null;
	return preferredSpelling([key], menu, detectTerminalKeySupport(env)) ?? formatKeyLabel(key);
}

/** The canonical spelling of a KeyId for chrome hints, preserving each caller's fallback. */
export function formatKeyLabel(keyId: string | undefined, fallback = "unbound"): string {
	if (!keyId || keyId.length === 0) return fallback;
	// A bound letter is a key cap here (`Alt+G M`); a bare letter in an overlay's own hint keeps its case.
	return keyId.length === 1 ? keyId.toUpperCase() : keyName(keyId);
}
