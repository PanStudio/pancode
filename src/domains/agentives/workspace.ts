// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Canonical workspace identity for cross-session ledger and mail sharing. Linked worktrees the main repository
 * vouches for fold into their main checkout's project key; missing, blank, or forged `.git` pointers fail closed
 * (`null`) so unrelated or untrusted directories never share workspace state.
 */
import { canonicalCheckout } from "../../core/project-root.js";

/** Maximum byte/character bound matching `SegmentHeader.workspace` validation in `segment.ts`. */
const WORKSPACE_KEY_MAX_CHARS = 1024;

/** Canonical workspace key for `cwd`, or `null` when missing, blank, oversized, or untrusted. */
export function workspaceKeyOf(cwd: string | null | undefined): string | null {
	if (cwd === null || cwd === undefined) return null;
	const trimmed = cwd.trim();
	if (trimmed.length === 0) return null;
	try {
		const checkout = canonicalCheckout(trimmed);
		if (!checkout.trusted || checkout.project.length === 0 || checkout.project.length > WORKSPACE_KEY_MAX_CHARS) {
			return null;
		}
		return checkout.project;
	} catch {
		return null;
	}
}
