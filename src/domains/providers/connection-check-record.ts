// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The answered setup check: setup sent one short chat request to a connection and
 * the model answered it. The next process reads it so a route setup just
 * proved does not open as "not checked yet". Disposable machine state beside
 * the model snapshots; a record for another identity, or an old one, is
 * ignored. Reading never creates the cache root.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { telemetryRunsDirectory, telemetrySessionsDirectory } from "../../core/telemetry/paths.js";
import { pancodeCacheDir, pancodeCachePath, resolvePancodeDirs } from "../../core/xdg.js";
import { readConnectionModelSnapshot } from "./connection-model-cache.js";
import { listRulesOutModel } from "./model-discovery.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";

const CONNECTION_CHECK_TTL_MS = 24 * 60 * 60 * 1_000;

interface ConnectionCheckRecord {
	version: 1;
	connectionId: string;
	runtimeId: string;
	url: string | null;
	model: string;
	answeredAt: string;
	latencyMs: number;
}

type Identity = Pick<ConnectionDescriptor, "id" | "runtime" | "url">;

function checkPath(connectionId: string, cacheDir: string): string {
	return join(cacheDir, "provider-connection-checks", `${sha256Hex(connectionId).slice(0, 24)}.json`);
}

/** Best effort: a failed write leaves the connection unchecked, which is what it was. */
export function recordConnectionCheck(
	connection: Identity,
	model: string,
	latencyMs: number,
	options: { cacheDir?: string; nowMs?: number } = {},
): boolean {
	const record: ConnectionCheckRecord = {
		version: 1,
		connectionId: connection.id,
		runtimeId: connection.runtime,
		url: connection.url ?? null,
		model,
		answeredAt: new Date(options.nowMs ?? Date.now()).toISOString(),
		latencyMs: Math.max(0, Math.round(latencyMs)),
	};
	try {
		safeResourceWrite(
			checkPath(connection.id, options.cacheDir ?? pancodeCacheDir()),
			`${JSON.stringify(record, null, 2)}\n`,
			{
				encoding: "utf8",
				durable: false,
			},
		);
		return true;
	} catch {
		return false;
	}
}

/** A fresh record for exactly this connection identity, or null. */
export function readConnectionCheck(
	connection: Identity,
	options: { cacheDir?: string; nowMs?: number } = {},
): ConnectionCheckRecord | null {
	const path = checkPath(connection.id, options.cacheDir ?? pancodeCachePath());
	if (!existsSync(path)) return null;
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as Partial<ConnectionCheckRecord>;
		if (value.version !== 1 || value.connectionId !== connection.id || value.runtimeId !== connection.runtime)
			return null;
		if ((value.url ?? null) !== (connection.url ?? null)) return null;
		if (typeof value.model !== "string" || typeof value.answeredAt !== "string") return null;
		const at = Date.parse(value.answeredAt);
		const now = options.nowMs ?? Date.now();
		if (!Number.isFinite(at) || at > now || now - at >= CONNECTION_CHECK_TTL_MS) return null;
		return {
			version: 1,
			connectionId: value.connectionId,
			runtimeId: value.runtimeId,
			url: value.url ?? null,
			model: value.model,
			answeredAt: value.answeredAt,
			latencyMs: typeof value.latencyMs === "number" ? value.latencyMs : 0,
		};
	} catch {
		return null;
	}
}

/**
 * What this home's files already say about a chat route, for the setup status: a fresh list that lacks the model, and
 * a home where no turn ever ran, so nothing can have answered. Whatever is old, unread or inconclusive is left out.
 */
export function recordedRouteFacts(
	connection: ConnectionDescriptor,
	model: string | undefined,
): { modelOffered?: false; answered?: false } {
	const listed = readConnectionModelSnapshot(connection)?.models ?? [];
	const { state } = resolvePancodeDirs();
	const traces = [
		checkPath(connection.id, pancodeCachePath()),
		telemetryRunsDirectory(state),
		telemetrySessionsDirectory(state),
	];
	return {
		...(model !== undefined && listRulesOutModel(connection, listed, model) ? { modelOffered: false } : {}),
		...(traces.some((path) => existsSync(path)) ? {} : { answered: false }),
	};
}
