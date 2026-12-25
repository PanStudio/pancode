// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { statSync } from "node:fs";
import { isRecord } from "../../core/type-guards.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { loadSessionTelemetrySourceAsync } from "../../domains/telemetry/index.js";
import type { SessionSource } from "../../domains/telemetry/read-model-sources.js";
import type { ArtifactProviderDeps } from "../view-artifacts.js";
import { VIEW_ARTIFACT_LINE_CAP } from "../view-artifacts.js";

const sessionReads = new WeakMap<ArtifactProviderDeps, Promise<SessionSource | null>>();

/**
 * The session's telemetry for the categories one listing asks together. Each needs every record, or every unreadable
 * one counted, so they share the read while it runs, and nothing holds its records afterwards (#434).
 */
export function readSessionTelemetry(deps: ArtifactProviderDeps, sessionId: string): Promise<SessionSource | null> {
	const running = sessionReads.get(deps);
	if (running) return running;
	const read = loadSessionTelemetrySourceAsync(deps.stateDir, sessionId).finally(() => sessionReads.delete(deps));
	sessionReads.set(deps, read);
	return read;
}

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
