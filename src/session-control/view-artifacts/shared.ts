// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { statSync } from "node:fs";
import { isRecord } from "../../core/type-guards.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import type { ArtifactProviderDeps } from "../view-artifacts.js";
import { VIEW_ARTIFACT_LINE_CAP } from "../view-artifacts.js";

export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export function parseTime(value: string | null | undefined): number {
	if (!value) return 0;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

export function safeTitle(value: string, fallback: string): string {
	const trimmed = value.replace(/\s+/g, " ").trim();
	return trimmed.length > 0 ? trimmed : fallback;
}

export function shortValue(value: string, maxLength = 12): string {
	const trimmed = value.replace(/\s+/g, " ").trim();
	if (trimmed.length <= maxLength) return trimmed;
	return trimmed.slice(0, maxLength);
}

export function maybeSizeBytes(path: string): number | undefined {
	try {
		const info = statSync(path);
		return info.isFile() ? info.size : undefined;
	} catch {
		return undefined;
	}
}

export function splitLinesCapped(text: string, path?: string, maxLines = VIEW_ARTIFACT_LINE_CAP): string[] {
	const lines = text.split(/\r?\n/);
	if (lines.length <= maxLines) return lines;
	return [...lines.slice(0, maxLines), `[truncated, open file directly${path ? `: ${path}` : ""}]`];
}

export function resultDetails(result: unknown): Record<string, unknown> | null {
	return isRecord(result) && isRecord(result.details) ? result.details : null;
}

export function messagePayload(entry: SessionEntry): Record<string, unknown> | null {
	if (entry.kind !== "message") return null;
	return isRecord(entry.payload) ? entry.payload : null;
}

export function sessionEntries(deps: ArtifactProviderDeps): ReadonlyArray<SessionEntry> {
	try {
		return deps.readSessionEntries?.() ?? [];
	} catch {
		return [];
	}
}
