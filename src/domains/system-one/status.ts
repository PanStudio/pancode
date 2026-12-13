// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What System One will do under these settings, in the words every surface
 * shows. Pure, and it sends nothing.
 */

import type { PancodeSettings } from "../../core/config.js";
import { findBuiltinRuntimeBootMetadata } from "../../core/runtimes/boot-manifest.js";
import { type ResolvedDecideEngine, resolveDecideRoutes } from "./selection.js";

export interface RuntimeLookup {
	get(id: string): {
		readonly id: string;
		readonly decide?: unknown;
		readonly defaultCapabilities?: { readonly chat?: boolean };
	} | null;
}

/** Builtin runtimes whose defaultCapabilities declare `chat: false` (used on cold status without live runtimes). */
const COLD_NO_CHAT_RUNTIMES: ReadonlySet<string> = new Set([
	"systemone",
	"typesafe-jev",
	"llamacpp-completion",
	"llamacpp-embed",
	"llamacpp-rerank",
]);

interface StatusInput {
	readonly settings: Readonly<PancodeSettings>;
	readonly settingsOrigin?: string;
	readonly runtimes?: RuntimeLookup;
	/** Whether a runtime's key is available. Absent reads every key as present. */
	readonly hasCredential?: (runtimeId: string, envVar: string) => boolean;
	/** What this process's engines have refused to serve; a separate process cannot know. */
	readonly refusedEngines?: ReadonlyMap<string, string>;
}

interface SystemOneStatus {
	/** The resolved targets as written, or null when off/unrouted. */
	readonly use: string | null;
	readonly scope: string;
	readonly headline: string;
}

/** A bound route reaches past the tool, so every surface that says it is on says this too. */
export const SYSTEM_ONE_REACH =
	"A route that declares real probabilities also reads web and MCP results when the safety judge reviews a call, and a route answers steering triage when chat.steering.triage is on. On a hosted route, that text and consult's evidence leave the machine";

function costNote(resolved: ResolvedDecideEngine): string | null {
	if (resolved.engine.kind !== "llm") return null;
	const where = `${resolved.engine.connection}/${resolved.engine.model ?? "connection default"}`;
	return `${resolved.name} adds separate completions on ${where}. Requests pass paid-request admission and count against the session's cost ceiling.`;
}

/** The destination one route reaches, or why it cannot be used. */
function routeReading(input: StatusInput, resolved: ResolvedDecideEngine): { active: string } | { problem: string } {
	const refusal = input.refusedEngines?.get(resolved.name);
	if (refusal !== undefined) return { problem: refusal };
	const runtimeId = resolved.connection.runtime;
	const bootMeta = findBuiltinRuntimeBootMetadata(runtimeId);
	const runtime = input.runtimes?.get(runtimeId);
	if (input.runtimes !== undefined && runtime === null) {
		return { problem: `runtime '${runtimeId}' is not registered` };
	}
	if (resolved.engine.kind === "systemone") {
		const decides = runtime !== undefined && runtime !== null ? runtime.decide !== undefined : bootMeta?.decides === true;
		if (!decides) return { problem: `runtime '${runtimeId}' does not answer typed decisions` };
	} else {
		const runtimeHasChat =
			runtime?.defaultCapabilities?.chat !== undefined
				? runtime.defaultCapabilities.chat
				: !COLD_NO_CHAT_RUNTIMES.has(bootMeta?.id ?? runtimeId);
		if (!runtimeHasChat && resolved.connection.capabilities?.chat !== true) {
			return { problem: `runtime '${runtimeId}' has no chat wire` };
		}
	}
	const required = bootMeta?.credentialsEnvVar;
	if (required !== undefined && input.hasCredential?.(runtimeId, required) === false) {
		return { problem: `${required} is not set` };
	}
	const destination = `${resolved.engine.connection}/${resolved.engine.model ?? resolved.connection.defaultModel ?? "connection default"}`;
	return { active: `${resolved.name} → ${destination}` };
}

export function describeStatus(input: StatusInput): SystemOneStatus {
	const providers =
		input.runtimes !== undefined ? { getRuntime: (id: string) => (input.runtimes?.get(id) ?? null) as never } : undefined;
	const { resolution, engines } = resolveDecideRoutes(input.settings, providers, "decide", { announce: false });
	const firstOrigin = engines[0]?.origin;
	const scope =
		input.settingsOrigin ??
		(firstOrigin
			? `${firstOrigin.scope}: ${firstOrigin.key}${firstOrigin.set !== undefined ? ` in set ${firstOrigin.set}` : ""}`
			: "routes.decide");
	if (resolution.status === "off") return { use: "off", scope, headline: "off" };
	if (resolution.status === "unrouted" || engines.length === 0) {
		return { use: null, scope, headline: resolution.explanation[0] ?? "off: no engine is routed" };
	}
	const shown = engines.map((entry) => entry.name).join(", ");
	const readings = engines.map((resolved) => routeReading(input, resolved));
	const active = readings.flatMap((reading) => ("active" in reading ? [reading.active] : []));
	const problems = readings.flatMap((reading, index) =>
		"problem" in reading ? [engines.length > 1 ? `${engines[index]?.name}: ${reading.problem}` : reading.problem] : [],
	);
	const unusable = problems.join("; ");
	const headline =
		active.length === 0
			? `unavailable: ${unusable}; nothing is sent`
			: `active: the consult tool is bound to ${active.join(", then ")}${unusable.length > 0 ? `; unavailable: ${unusable}` : ""}`;
	const costs = engines.flatMap((resolved) => costNote(resolved) ?? []);
	const reach = active.length === 0 ? [] : [SYSTEM_ONE_REACH];
	return { use: shown, scope, headline: [headline, ...reach, ...costs].join(". ") };
}

/** The lines the `/usage` Health tab and `pancode systemone status` print. */
export function formatStatus(status: SystemOneStatus): string[] {
	return [`system one (experimental): ${status.headline}`, `route: ${status.use ?? "unset"} (${status.scope})`];
}
