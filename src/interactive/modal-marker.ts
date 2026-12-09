// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { terminalHost } from "../core/terminal-host.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
/**
 * The outward signal that a modal overlay owns the keyboard.
 *
 * Every framed PanCode overlay captures input for as long as it is up, and until
 * now it announced that only by being on screen. An external driver feeding
 * keys into the pane, and herdr deciding whether the pane is idle, working, or
 * blocked, had to infer modality from whatever the overlay happened to draw:
 * its box title, its hint row, a footer pill. Those are per-overlay strings
 * that move on every reskin, and the tall modals cover the very rows a screen
 * scraper reads, so the signal is weakest exactly when a modal is largest.
 *
 * The marker publishes the fact out of band instead, as an OSC 0 terminal
 * title. Three properties make the title the reliable channel here:
 *
 *   1. It is not screen content. No overlay can composite over it, no
 *      transcript line can counterfeit it, and no terminal height changes
 *      whether it is readable.
 *   2. herdr already consumes it. `region = "osc_title"` is a first-class
 *      detection region (herdr `src/detect/manifest.rs`), fed from the pane's
 *      own emulator, and its rules outrank every screen rule.
 *   3. PanCode has never written a title, so the channel carries exactly one
 *      meaning and nothing else contends for it.
 *
 * The grammar is fixed and machine-first:
 *
 *   pancode                                 no modal owns the keys
 *   pancode [modal:permission-confirm]      one modal, named
 *   pancode [modal:hub-install+2]       top modal named, two more beneath it
 *
 * Nothing is written until the first modal opens, so a PanCode that never opens
 * an overlay leaves the pane's inherited title alone. From the first modal
 * onward the title toggles between the marker and the bare base, which is what
 * makes the absence of a marker a positive statement rather than an unknown.
 */

/** The write side of a terminal title. `ProcessTerminal` satisfies it structurally. */
export interface ModalMarkerSink {
	setTitle(title: string): void;
}

/** What the title reads when nothing modal owns the keyboard outside PanTerm. */
const MODAL_MARKER_BASE_TITLE = "pancode";
/** Fallback visible title when drawing directly in PanTerm without a semantic session title. */
const PANTERM_DEFAULT_TITLE = "PanCode";

/** True when PanCode draws directly into PanTerm rather than a plain terminal, automation harness, or herdr pane. */
function isDirectPanterm(): boolean {
	const host = terminalHost();
	return host.panterm !== null && host.herdr === null;
}

/**
 * Render the title for a modal stack, outermost first. Direct PanTerm windows keep a clean human title (semantic
 * session title or "PanCode") and never show `[modal:...]`; automation and herdr keep the machine marker grammar.
 */
function formatModalMarkerTitle(stack: readonly string[], sessionTitle: string | null, directPanterm: boolean): string {
	if (directPanterm) {
		return sessionTitle ?? PANTERM_DEFAULT_TITLE;
	}
	const top = stack.at(-1);
	if (top === undefined) {
		return sessionTitle ? `${MODAL_MARKER_BASE_TITLE} - ${sessionTitle}` : MODAL_MARKER_BASE_TITLE;
	}
	const beneath = stack.length - 1;
	return `${MODAL_MARKER_BASE_TITLE} [modal:${top}${beneath > 0 ? `+${beneath}` : ""}]`;
}

/** One modal's claim on the keyboard, released when the overlay goes away. */
export interface ModalMarkerHandle {
	/** Drop this modal from the stack. Idempotent; a second call is inert. */
	release(): void;
	/**
	 * Whether this modal currently owns keys. The engine's `setHidden` takes a
	 * visible overlay out of the focus order without destroying it, which is how
	 * a surface that shells out to a child process gets off the screen, so a
	 * hidden modal must stop claiming the keyboard without leaving the stack.
	 */
	setActive(active: boolean): void;
	/** Bring this modal back to the top of the stack, as `handle.focus()` does on screen. */
	raise(): void;
}

interface ModalMarkerRegistry {
	/**
	 * Push a modal. The sink is taken from the caller rather than installed at
	 * startup so the marker has no lifecycle of its own: it exists exactly when
	 * an overlay exists, and a stub terminal with no `setTitle` makes the whole
	 * mechanism inert instead of throwing.
	 */
	enter(id: string, sink?: ModalMarkerSink | null): ModalMarkerHandle;
	/** Publish a semantic session title when no modal owns the keyboard; preserves `[modal:...]` while open. */
	setSessionTitle(title: string | null, sink?: ModalMarkerSink | null): void;
	/** The ids that currently own keys, outermost first. */
	stack(): readonly string[];
}

interface ModalMarkerEntry {
	readonly id: string;
	active: boolean;
}

function createModalMarkerRegistry(): ModalMarkerRegistry {
	const entries: ModalMarkerEntry[] = [];
	let sink: ModalMarkerSink | null = null;
	let published: string | null = null;
	let sessionTitle: string | null = null;

	function activeIds(): string[] {
		return entries.filter((entry) => entry.active).map((entry) => entry.id);
	}

	function publish(): void {
		if (sink === null) return;
		const directPanterm = isDirectPanterm();
		const baseTitle = directPanterm ? PANTERM_DEFAULT_TITLE : MODAL_MARKER_BASE_TITLE;
		const title = formatModalMarkerTitle(activeIds(), sessionTitle, directPanterm);
		// Before the first marker or session title there is no stale claim to clear,
		// so the pane keeps whatever title the shell or multiplexer gave it.
		if (published === null && title === baseTitle) return;
		if (title === published) return;
		published = title;
		sink.setTitle(title);
	}

	function setSessionTitle(title: string | null, nextSink?: ModalMarkerSink | null): void {
		if (nextSink) sink = nextSink;
		const cleaned =
			title === null
				? ""
				: sanitizeCallTargetText(title)
						.replace(/\[modal:[^\]]*\]/giu, " ")
						.replace(/\p{Cc}+/gu, " ")
						.replace(/\s+/gu, " ")
						.trim();
		const next = cleaned.length > 0 ? cleaned : null;
		if (next === sessionTitle) return;
		sessionTitle = next;
		publish();
	}

	function enter(id: string, nextSink?: ModalMarkerSink | null): ModalMarkerHandle {
		if (nextSink) sink = nextSink;
		const entry: ModalMarkerEntry = { id, active: true };
		entries.push(entry);
		publish();
		let released = false;
		return {
			release(): void {
				if (released) return;
				released = true;
				const index = entries.indexOf(entry);
				if (index !== -1) entries.splice(index, 1);
				publish();
			},
			setActive(active: boolean): void {
				if (released || entry.active === active) return;
				entry.active = active;
				publish();
			},
			raise(): void {
				if (released) return;
				entry.active = true;
				const index = entries.indexOf(entry);
				if (index !== -1 && index !== entries.length - 1) {
					entries.splice(index, 1);
					entries.push(entry);
				}
				publish();
			},
		};
	}

	return { enter, setSessionTitle, stack: (): readonly string[] => activeIds() };
}

const registry = createModalMarkerRegistry();

/** Push a modal onto the process-wide stack. See {@link ModalMarkerRegistry.enter}. */
export function enterModal(id: string, sink?: ModalMarkerSink | null): ModalMarkerHandle {
	return registry.enter(id, sink);
}

/** Update the pane's OSC 0 semantic session title while preserving `[modal:...]` markers when an overlay is open. */
export function setSessionTitle(title: string | null, sink?: ModalMarkerSink | null): void {
	registry.setSessionTitle(title, sink);
}
