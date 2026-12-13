// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { announce, composeTitle, useLiveState } from "../interaction/announcer.js";
import { readPref, writePref } from "../interaction/prefs.js";
import { destinationFor } from "../shell/shell-model.js";

/** `--paper` from client/design/brand.css, light and dark. scripts/sync-brand.mjs writes and checks these two. */
export const THEME_COLORS: Readonly<Record<"light" | "dark", string>> = {
	light: "#f6f1e6",
	dark: "#0e1113",
};

const SIDEBAR_KEY = "pancode-gui-sidebar";

/** The desktop sidebar's collapsed state. It is a per-browser preference, kept like the theme. */
export function useSidebarCollapsed(): readonly [boolean, () => void] {
	const [collapsed, setCollapsed] = useState(() => readPref(SIDEBAR_KEY) === "collapsed");
	useEffect(() => writePref(SIDEBAR_KEY, collapsed ? "collapsed" : "expanded"), [collapsed]);
	const toggle = useCallback(() => setCollapsed((current) => !current), []);
	const first = useRef(true);
	useEffect(() => {
		// A keyboard chord has no visible focus change, so the new state is announced.
		if (first.current) first.current = false;
		else announce(collapsed ? "Sidebar collapsed" : "Sidebar expanded");
	}, [collapsed]);
	return [collapsed, toggle];
}

export const SIDEBAR_ID = "desktop-navigation";

/**
 * The one writer of `document.title`. The route label and the approval marker compose in
 * `announcer.ts`, so a waiting approval is visible on a backgrounded tab without two effects
 * fighting over the same string.
 */
export function RouteFocus({ connected }: { connected: boolean }) {
	const location = useLocation(),
		previous = useRef(location.pathname);
	const { approvalPending, pageTitle } = useLiveState();
	useEffect(() => {
		const changed = previous.current !== location.pathname;
		previous.current = location.pathname;
		if (!changed) return;
		// Let an outgoing modal release the workspace before focusing the destination.
		const frame = requestAnimationFrame(() => document.getElementById("main")?.focus());
		return () => cancelAnimationFrame(frame);
	}, [location.pathname]);
	useEffect(() => {
		const section = destinationFor(location.pathname);
		document.title = composeTitle(pageTitle ?? section?.label, approvalPending, connected);
	}, [location.pathname, approvalPending, pageTitle, connected]);
	return null;
}
