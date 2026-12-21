// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Connection data classification and the background conversation-data gate (#50).
 *
 * Price, funding and private network addresses never prove where conversation bytes go.
 * Only an explicit operator declaration (`connections[].data`) or a local-native runtime
 * on loopback serving a local model establishes a non-hosted class.
 */

import { isLoopbackUrl } from "./project-connection-urls.js";
import type { RouteScope, RouteTarget } from "./routes.js";
import { dataClassWord } from "./views/data-class-words.js";

export const DATA_CLASSES = ["yours", "no-retention", "hosted"] as const;
export type DataClass = (typeof DATA_CLASSES)[number];
export type DataDeclaration = DataClass | Readonly<Record<string, DataClass>>;

export interface DataClassFact {
	class: DataClass;
	source: "runtime" | "declared" | "default";
}

/** Ollama forwards `-cloud` and `:cloud` models to remote servers even on a loopback daemon (#50). */
export function isOllamaCloudModel(model: string | null): boolean {
	if (model === null) return false;
	const normalized = model.trim().toLowerCase();
	return normalized.endsWith("-cloud") || normalized.endsWith(":cloud");
}

/**
 * Determine where conversation bytes sent to `conn` (and `model`) go (#50).
 *
 * Precedence:
 * 1. Declared per-model map entry when `model` is a key (`declared`); an unlisted model falls through to rule 3.
 * 2. Declared connection-wide string (`declared`).
 * 3. `yours`/`runtime` only when `runtimeTier === "local-native"`, `url` is absent or loopback, and `model` is not an Ollama cloud model.
 * 4. `hosted`/`default`.
 */
export function dataClassOf(
	conn: { runtime: string; url?: string; data?: DataDeclaration },
	model: string | null,
	runtimeTier: string | undefined,
): DataClassFact {
	if (conn.data !== undefined) {
		if (typeof conn.data === "string") return { class: conn.data, source: "declared" };
		if (model !== null && Object.hasOwn(conn.data, model)) {
			const declared = conn.data[model];
			if (declared !== undefined) return { class: declared, source: "declared" };
		}
	}
	const url = conn.url?.trim();
	if (
		runtimeTier === "local-native" &&
		(!url || isLoopbackUrl(url)) &&
		!(conn.runtime === "ollama" && isOllamaCloudModel(model))
	) {
		return { class: "yours", source: "runtime" };
	}
	return { class: "hosted", source: "default" };
}

/**
 * True when `dest` is already the session's active main model: same connection id, and
 * behind a model router also the same model id so a hosted sibling never rides on main's consent (#50).
 */
export function isSessionModel(
	dest: { connectionId: string; model: string | null },
	main: RouteTarget | null,
	modelRouted: boolean,
): boolean {
	if (main === null || dest.connectionId !== main.connection) return false;
	if (!modelRouted) return true;
	return dest.model !== null && dest.model === main.model;
}

/**
 * One-question gate before background conversation work sends bytes to a destination (#50).
 * Admits (returns null) when the destination is the session's own model, classified `yours` or
 * `no-retention`, or explicitly routed by the operator (`originScope !== "default"`).
 */
export function conversationDataRefusal(input: {
	destination: { connectionId: string; model: string | null; fact: DataClassFact };
	main: RouteTarget | null;
	modelRouted: boolean;
	originScope: RouteScope;
}): string | null {
	const { destination, main, modelRouted, originScope } = input;
	if (isSessionModel(destination, main, modelRouted)) return null;
	if (destination.fact.class === "yours" || destination.fact.class === "no-retention") return null;
	if (originScope !== "default") return null;
	return `connection ${destination.connectionId} is ${dataClassWord(destination.fact)}; route the role in /routes or declare its class in connections[].data.`;
}
