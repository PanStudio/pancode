// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The per-session draft registry and its browser storage keys. It sits apart from `composer-model.ts` so the task
// list can discard a deleted task's draft without pulling the composer's policy (and the slash table it reads) into
// the first-paint bundle.

import { persistAttachments } from "./attachment-drafts.js";
import type { DraftStore } from "./draft-store.js";

/** Drafts are kept per session and capped, the same way `sessionBuffer` caps projections. */
export const MAX_DRAFT_STORES = 32;
export const DRAFT_KEY = "pancode-draft:";
export const DRAFT_INDEX = "pancode-draft-index";
export const stores = new Map<string, DraftStore>();

/** The string list stored under `key` in this window's session storage; unreadable or malformed reads as empty. */
export function sessionStringList(key: string): string[] {
	try {
		const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
		return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
	} catch {
		return [];
	}
}

export function storedDraftIds(): string[] {
	return sessionStringList(DRAFT_INDEX);
}

export function discardDraftStore(id: string): void {
	stores.delete(id);
	try {
		sessionStorage.removeItem(`${DRAFT_KEY}${id}`);
		sessionStorage.setItem(DRAFT_INDEX, JSON.stringify(storedDraftIds().filter((entry) => entry !== id)));
	} catch {
		/* Deletion still removes the in-memory draft when browser storage is unavailable. */
	}
	persistAttachments(id, []);
}

export function resetDraftStores(): void {
	stores.clear();
}
