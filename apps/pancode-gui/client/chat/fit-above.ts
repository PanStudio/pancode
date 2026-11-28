// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * A composer menu opens upward from its button. A composer that sits high, as it does when zoomed, leaves less
 * room above than the panel's cap, so the panel is held to that room (`--room-above`) and scrolls instead of
 * running off the top of the window.
 */
export function fitAbove(details: HTMLDetailsElement, panelSelector: string): void {
	const panel = details.querySelector<HTMLElement>(panelSelector);
	if (!panel) return;
	// The panel rises from the composer box it is positioned against, not from its own button.
	const room = (panel.offsetParent ?? details).getBoundingClientRect().top - 16;
	panel.style.setProperty("--room-above", `${Math.max(96, Math.round(room))}px`);
}
