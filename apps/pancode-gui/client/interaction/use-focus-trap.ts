// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Tab containment and focus restoration for dialogs, drawers and inline panels that are not a
// native `<dialog>`. The containment branch handles the case hand-rolled traps get wrong: focus that
// has escaped the container entirely is pulled back to the end Tab was heading toward.

import { type RefObject, useEffect, useRef } from "react";

export const FOCUSABLE_SELECTOR =
	'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], summary, [tabindex]:not([tabindex="-1"])';

function focusableWithin(container: HTMLElement): HTMLElement[] {
	return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
		(element) =>
			element.tabIndex >= 0 &&
			!element.matches(":disabled") &&
			!element.closest('[inert], [aria-hidden="true"]') &&
			element.checkVisibility({ visibilityProperty: true }),
	);
}

/**
 * Keep Tab inside `container`. An empty container swallows Tab and focuses itself, which is why the
 * container must carry `tabIndex={-1}`.
 */
function containTabKey(event: KeyboardEvent, container: HTMLElement): void {
	if (event.key !== "Tab") return;
	const focusable = focusableWithin(container);
	if (focusable.length === 0) {
		event.preventDefault();
		container.focus();
		return;
	}
	const first = focusable[0];
	const last = focusable.at(-1);
	if (!first || !last) return;
	const outside = document.activeElement === container || !container.contains(document.activeElement);
	if (event.shiftKey && (document.activeElement === first || outside)) {
		event.preventDefault();
		last.focus();
	} else if (!event.shiftKey && (document.activeElement === last || outside)) {
		event.preventDefault();
		first.focus();
	}
}

/**
 * Move focus into `container` on open, contain Tab while open, and return focus to whatever held it
 * when the trap closes. The restore is guarded on `isConnected` because the element that opened the
 * layer is often unmounted by the action that closed it. Pass `initial` to land somewhere other than
 * the first focusable control, which a destructive dialog should do. `returnTo` names the opener
 * when the caller knows it (a click that did not focus its button, a child that took focus on
 * mount). `owns` reports whether this trap is the innermost layer; a covered trap leaves Tab alone.
 */
export function useFocusTrap(
	container: RefObject<HTMLElement | null>,
	active: boolean,
	initial?: RefObject<HTMLElement | null>,
	options: { readonly returnTo?: HTMLElement | null | undefined; readonly owns?: () => boolean } = {},
): void {
	const latest = useRef(options);
	latest.current = options;
	useEffect(() => {
		if (!active) return;
		const opener = latest.current.returnTo ?? document.activeElement;
		const previouslyFocused = opener instanceof HTMLElement ? opener : null;
		const landing = initial?.current ?? (container.current && focusableWithin(container.current)[0]);
		(landing ?? container.current)?.focus();
		const onKeyDown = (event: KeyboardEvent) => {
			if (latest.current.owns && !latest.current.owns()) return;
			if (container.current) containTabKey(event, container.current);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			restoreFocus(previouslyFocused);
		};
	}, [container, active, initial]);
}

/**
 * Return focus to `opener` once the layer it opened has gone. The shell marks the page behind a layer
 * `inert`, and it drops that attribute only on the render after the layer's cleanup runs. Calling
 * `focus()` inside a still-inert subtree does nothing and leaves focus on `<body>`, so the restore
 * waits a frame for inert to clear and tries again if it has not. A layer opened from nothing (a
 * global chord with no focus) returns to `fallback`, the message box or the main region rather than
 * leaving focus on `<body>`. Focus that something else already took, such as a menu a command opened
 * or a newer dialog, is left where it is.
 */
function restoreFocus(opener: HTMLElement | null, fallback?: RefObject<HTMLElement | null>, tries = 3): void {
	requestAnimationFrame(() => {
		const active = document.activeElement;
		if (active && active !== document.body) return;
		const target =
			opener?.isConnected && opener !== document.body
				? opener
				: (fallback?.current ??
					document.querySelector<HTMLElement>(".composer__field:not(:disabled)") ??
					document.getElementById("main"));
		target?.focus();
		if (tries > 0 && document.activeElement !== target) restoreFocus(opener, fallback, tries - 1);
	});
}

/**
 * Show a native `<dialog>` as a modal for as long as its component is mounted. React takes the dialog
 * out of the page before this cleanup runs, and a dialog closed outside the page returns focus to
 * nothing, so the restore is done here. An empty message box holds no work to return to: `resume`,
 * the control that brings a hidden dialog back, comes before it.
 */
export function useModalDialog(
	dialog: RefObject<HTMLDialogElement | null>,
	resume: RefObject<HTMLElement | null>,
): void {
	useEffect(() => {
		const active = document.activeElement;
		const opener =
			active instanceof HTMLElement && !(active instanceof HTMLTextAreaElement && active.value.trim() === "")
				? active
				: null;
		const node = dialog.current;
		node?.showModal();
		return () => {
			node?.close();
			restoreFocus(opener, resume);
		};
	}, [dialog, resume]);
}
