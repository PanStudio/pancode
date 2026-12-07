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

function launchInput(text: string) {
	const link = text.trim().replace(/^\[pancode:gui\]\s+(?:From another machine:\s+)?/u, "");
	if (!/^https?:\/\/\S+$/iu.test(link)) return null;
	try {
		const url = new URL(link);
		return url.username || url.password ? null : url;
	} catch {
		return null;
	}
}

/** Read only the fragment of the single URL whose origin the form checks. */
export function ticketFromLaunchInput(text: string): string | null {
	return /^#ticket=([\w-]{43})$/u.exec(launchInput(text)?.hash ?? "")?.[1] ?? null;
}

export function originFromLaunchInput(text: string, page = globalThis.location?.hostname): string | null {
	const url = launchInput(text);
	return url?.hostname === page ? (url?.origin ?? null) : null;
}
