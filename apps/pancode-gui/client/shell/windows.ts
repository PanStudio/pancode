// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// A second window is something the operator asks for. The launcher only ever focuses the window that
// is already open, so this is the one place the app opens another.
import { machinePrefix } from "../../contracts/pages.js";

/**
 * Open a page of this app in its own window, on the machine this window shows: under /m/<id> the page is
 * that host's. The new window opens its own client with the credential this browser remembers
 * (`credentials.ts`), as a reopened window does.
 */
export function openAppWindow(path: string): void {
	const prefix = machinePrefix(window.location.pathname)?.prefix ?? "";
	window.open(`${prefix}${path}`, "_blank", `popup,noopener,width=${window.outerWidth},height=${window.outerHeight}`);
}

/** True in the installed app's own window, where no browser chrome claims its shortcuts (`Ctrl/Cmd+Shift+N`). */
export function appWindow(): boolean {
	return (
		typeof matchMedia === "function" &&
		(matchMedia("(display-mode: standalone)").matches || matchMedia("(display-mode: window-controls-overlay)").matches)
	);
}

/** How long a launch waits for this window to become the one the launcher brought forward. */
const LAUNCH_FOCUS_MS = 1_500;

/**
 * Run `act` if this is the window a launch focused. Every window hears the launch and the launcher
 * focuses one just before sending it, so that window has the focus now or gains it within a moment.
 */
export function whenFocused(act: () => void): void {
	if (document.hasFocus()) {
		act();
		return;
	}
	const settle = () => {
		clearTimeout(timer);
		window.removeEventListener("focus", arrive);
	};
	const arrive = () => {
		settle();
		act();
	};
	const timer = setTimeout(settle, LAUNCH_FOCUS_MS);
	window.addEventListener("focus", arrive);
}

/** The path a relaunch of the installed app asked for, when it is somewhere other than where the window is. */
export function launchedPath(targetUrl: string | undefined, origin: string, current: string): string | null {
	if (!targetUrl) return null;
	let target: URL;
	try {
		target = new URL(targetUrl);
	} catch {
		return null;
	}
	// A bare launch asks for the app, not its start page, so the window keeps the task it is showing.
	if (target.origin !== origin || target.pathname === "/" || target.pathname === current) return null;
	return target.pathname;
}
