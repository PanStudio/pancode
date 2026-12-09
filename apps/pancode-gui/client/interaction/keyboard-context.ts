// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The live half of the keyboard: which Alt side is held, whether the target takes text, the operator's
// projected overrides. The document dispatcher and the composer's own listener both match through
// `matchesShortcut`, so one chord can never mean one thing to one listener and another to the other.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";
import {
	effectiveChords,
	type Keybinding,
	type KeyboardContext,
	type KeyEventLike,
	matchesKeybinding,
	readKeyboardSettings,
	setKeyboardSettings,
	subscribeKeyboardSettings,
} from "./keybindings.js";

export const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * The Alt keys seen going down and not yet up. `KeyboardEvent.location` on the letter cannot say which
 * side is held, so each modifier's own keydown is recorded. A window that loses focus never hears the
 * keyup, so blur and hiding forget everything, and a key event with no Alt held clears a stale side.
 */
const heldAlt = new Set<"left" | "right">();
if (typeof window !== "undefined") {
	const track = (event: KeyboardEvent) => {
		const side = event.code === "AltLeft" ? "left" : event.code === "AltRight" ? "right" : null;
		if (side !== null) {
			if (event.type === "keydown") heldAlt.add(side);
			else heldAlt.delete(side);
		} else if (!event.altKey) heldAlt.clear();
	};
	// Capture on the window runs before every document and React listener that matches a chord.
	window.addEventListener("keydown", track, true);
	window.addEventListener("keyup", track, true);
	window.addEventListener("blur", () => heldAlt.clear());
	document.addEventListener("visibilitychange", () => heldAlt.clear());
}

function editable(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	if (target.isContentEditable) return true;
	if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
	return target instanceof HTMLInputElement && !["button", "checkbox", "radio", "range", "submit"].includes(target.type);
}

function liveContext(target: EventTarget | null): KeyboardContext {
	const settings = readKeyboardSettings();
	return {
		mac,
		optionAsAlt: settings.status === "ready" ? settings.projection.optionAsAlt : "auto",
		// Left wins when both are held: the operator pressed an unambiguous Alt.
		altSide: heldAlt.has("left") ? "left" : heldAlt.has("right") ? "right" : null,
		editable: editable(target),
	};
}

/** The DOM or React event shape `matchesShortcut` reads: the key fields plus where it was aimed. */
export interface ShortcutEvent extends KeyEventLike {
	readonly target: EventTarget | null;
	readonly nativeEvent?: { readonly isComposing?: boolean };
}

/**
 * True when the event fires this binding as the operator has it now: one of its effective chords,
 * with a held Alt that is a modifier rather than text in this context.
 */
export function matchesShortcut(binding: Keybinding, event: ShortcutEvent): boolean {
	const chords = effectiveChords(binding);
	if (chords.length === 0) return false;
	// React's synthetic event carries composition only on its native event.
	const composing = event.isComposing === true || event.nativeEvent?.isComposing === true;
	const probe: KeyEventLike = composing ? { ...pick(event), isComposing: true } : event;
	const context = liveContext(event.target);
	return chords.some((chord) => matchesKeybinding(chord, probe, context));
}

function pick(event: KeyEventLike): KeyEventLike {
	const { key, altKey, ctrlKey, metaKey, shiftKey, code } = event;
	return { key, altKey, ctrlKey, metaKey, shiftKey, ...(code !== undefined ? { code } : {}) };
}

/** Re-render on a change of the operator's overrides: help, the palette and hints print what works now. */
export function useKeyboardSettings() {
	return useSyncExternalStore(subscribeKeyboardSettings, readKeyboardSettings, readKeyboardSettings);
}

/**
 * Read the projection from this machine's settings report once for the app: the keyboard is the
 * operator's, even while the window drives another host. Writing a setting invalidates
 * `settings-report`, so a rebind or Option change lands here without a reload.
 */
export function useKeyboardSettingsBoot(local: Client): void {
	const report = useQuery({
		queryKey: ["settings-report", "keyboard"],
		enabled: local.signedIn,
		meta: { errorSurface: "inline" },
		queryFn: () => local.call(routes.settingsReport, { params: {}, query: {}, body: {} }),
	});
	const keyboard = report.data?.keyboard;
	const failure = report.error === null ? null : report.error.message;
	useEffect(() => {
		if (keyboard?.status === "ready") setKeyboardSettings(keyboard);
		else if (keyboard?.status === "unread") setKeyboardSettings({ status: "failed", reason: keyboard.reason });
		else if (failure !== null) setKeyboardSettings({ status: "failed", reason: failure });
	}, [keyboard, failure]);
}
