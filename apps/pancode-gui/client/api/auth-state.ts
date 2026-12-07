// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Whether the server has refused this browser's launch token. A refused token never recovers on its
// own, so the shell stops retrying and asks for a fresh link instead of reading "Reconnecting…" forever.

import { useSyncExternalStore } from "react";

let rejected = false;
const listeners = new Set<() => void>();

export function markTokenRejected() {
	if (rejected) return;
	rejected = true;
	for (const listener of listeners) listener();
}
export const tokenRejected = () => rejected;
/** Runs once when the token is refused, or at once if it already was. Returns the unsubscribe. */
export function onTokenRejected(listener: () => void) {
	if (rejected) {
		listener();
		return () => {};
	}
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
export function useTokenRejected() {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		tokenRejected,
		() => false,
	);
}

/** The single-use launch ticket inside a pasted link `pancode gui` printed, or null. */
export function ticketFromLaunchInput(text: string): string | null {
	return /[#&]ticket=([\w-]{43})(?:$|[&#\s])/.exec(`${text.trim()} `)?.[1] ?? null;
}

const loopback = (hostname: string | undefined) => ["127.0.0.1", "localhost", "[::1]"].includes(hostname ?? "");
/**
 * A pasted loopback link also carries the current port, so a page on loopback follows it there instead of
 * attaching its ticket to the old origin. Any other pairing names this same server by an address this page is
 * not using (the loopback link pasted on another machine, the IP link in a page opened by name), so null: the
 * ticket is spent where the page already is.
 */
export function originFromLaunchInput(text: string, page = globalThis.location?.hostname): string | null {
	try {
		const url = new URL(text.match(/https?:\/\/[^\s]+/i)?.[0] ?? text.trim());
		return url.protocol === "http:" && loopback(url.hostname) && loopback(page) && !url.username && !url.password
			? url.origin
			: null;
	} catch {
		return null;
	}
}
