// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { queryOptions } from "@tanstack/react-query";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";

const WHATS_NEW_EVENT = "pancode:whats-new";

/**
 * Query for GET `/api/whats-new` (#54). Without `since` it reads the newest release that carries a
 * What's new block (for Help); with `since` it reads every release newer than `since` up to the
 * running version (for the one-time upgrade dialog).
 */
export function whatsNewQuery(client: Client, since: string | null = null) {
	return queryOptions({
		queryKey: ["whats-new", since ?? "latest"],
		queryFn: () =>
			client.call(routes.whatsNew, { params: {}, query: since !== null && since.length > 0 ? { since } : {}, body: {} }),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

/** Ask the shell to open the What's new dialog for the newest release block (#54). */
export function requestWhatsNew(from?: HTMLElement | null): void {
	window.dispatchEvent(new CustomEvent<HTMLElement | null>(WHATS_NEW_EVENT, { detail: from ?? null }));
}

/** Subscribe to manual What's new requests from Help (#54). */
export function onWhatsNewRequest(listener: (from: HTMLElement | null) => void): () => void {
	const handle = (event: Event) => listener((event as CustomEvent<HTMLElement | null>).detail ?? null);
	window.addEventListener(WHATS_NEW_EVENT, handle);
	return () => window.removeEventListener(WHATS_NEW_EVENT, handle);
}
