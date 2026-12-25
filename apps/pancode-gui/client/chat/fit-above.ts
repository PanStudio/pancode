// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type RefObject, useLayoutEffect } from "react";

/**
 * A menu or palette opens upward from the composer box it is positioned against. A composer that sits high leaves
 * less room above than the panel's cap, so the panel is held to that room (`--room-above`) and scrolls instead of
 * running off the top of the window. A phone keyboard shrinks the window after the panel opened, and a low
 * window scrolls the composer itself, so both measure again.
 */
export function useFitAbove(anchor: RefObject<HTMLElement | null>, open = true): void {
	useLayoutEffect(() => {
		const element = anchor.current;
		if (!open || !element) return;
		const fit = () => {
			const room = (element.offsetParent ?? element).getBoundingClientRect().top - 16;
			element.style.setProperty("--room-above", `${Math.max(96, Math.round(room))}px`);
		};
		fit();
		const until = new AbortController();
		window.addEventListener("resize", fit, { signal: until.signal });
		window.addEventListener("scroll", fit, { capture: true, signal: until.signal });
		return () => until.abort();
	}, [anchor, open]);
}
