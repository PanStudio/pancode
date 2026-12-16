// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AgentRole } from "./telemetry/enums.js";

/** Side role ids from `SIDE_ROLES` (`src/core/routes.ts`) that a surface may route through. */
export type SideSurfaceRole =
	| "memory"
	| "compaction"
	| "judge"
	| "triage"
	| "title"
	| "suggest"
	| "vision"
	| "decide"
	| "embed"
	| "comms";

/**
 * Every model call made beside the main agent names the surface that made it. The id rides `call.started` as
 * `purpose`, so a fold can split a side role by what its calls were for (memory design 4.1). Types and ids only: no
 * behaviour reads this table except attribution and surface display.
 */
export const SURFACE_IDS = [
	"memory.bank",
	"memory.correct",
	"memory.retain",
	"memory.history",
	"memory.consolidate",
	"memory.classify",
	"compaction.history",
	"compaction.split",
	"compaction.live",
	"compaction.native",
	"judge",
	"judge.screen",
	"triage",
	"title",
	"suggest",
	"prewarm",
	"keepalive",
	"vision",
	"btw",
	"draft",
	"handoff",
	"comms",
] as const;
export type SurfaceId = (typeof SURFACE_IDS)[number];
export type MemorySurfaceId = Extract<SurfaceId, `memory.${string}`>;
/** Side surfaces routed through the background memory/title/suggest model client. */
export type BackgroundSurfaceId = MemorySurfaceId | "title" | "suggest";

export interface SideSurface {
	id: SurfaceId;
	/** The journal role its calls are made under. */
	role: AgentRole;
	/** Who reads the output, in words. */
	consumer: string;
	/** The side role that routes it, or `"main"` when fixed by nature to the live main runtime. */
	routing: SideSurfaceRole | "main";
	/** True when this surface follows the live main runtime by nature and is not routable on its own. */
	fixedToMain?: true;
	/**
	 * The route runtimes that can exercise it; absent means any route can. On any other route the surface is
	 * `unsupported`, which is not the same as a surface that could have fired and did not.
	 */
	runtimes?: readonly string[];
}

const side = (
	id: SurfaceId,
	role: AgentRole,
	routing: SideSurfaceRole,
	consumer: string,
	runtimes?: readonly string[],
): SideSurface => ({ id, role, routing, consumer, ...(runtimes ? { runtimes } : {}) });

const fixedMain = (id: SurfaceId, role: AgentRole, consumer: string): SideSurface => ({
	id,
	role,
	routing: "main",
	fixedToMain: true,
	consumer,
});

export const SIDE_SURFACES: readonly SideSurface[] = [
	side("memory.bank", "memory", "memory", "restoration after a committed context fold"),
	side("memory.correct", "memory", "memory", "the session's next request, after a repeated failure"),
	side("memory.retain", "memory", "memory", "later sessions, from a completed task an evidence arm armed"),
	side("memory.history", "memory", "memory", "later sessions, from earlier sessions of the repository"),
	side("memory.consolidate", "memory", "memory", "the durable lesson store"),
	side("memory.classify", "memory", "memory", "the scope and kind of an operator statement"),
	side("compaction.history", "compaction", "compaction", "the first request after the fold"),
	side("compaction.split", "compaction", "compaction", "the first request after the fold, for a split turn"),
	side("compaction.live", "compaction", "compaction", "the first request after the fold, inside the live prefix"),
	// The provider's own compaction exists only on the Codex Responses route (`settings.context.compaction.provider`).
	side("compaction.native", "compaction", "compaction", "the first request after the provider's own fold", [
		"openai-codex",
	]),
	side("judge", "safety-judge", "judge", "the admission of the call that would have parked"),
	side("judge.screen", "system-one", "decide", "the safety judge's review of the same call"),
	side("triage", "helper", "triage", "the operator's queued steering messages"),
	side("title", "helper", "title", "the session's live title in the tab and footer"),
	side("suggest", "helper", "suggest", "the operator's next-prompt suggestions"),
	fixedMain("prewarm", "prewarm", "the first request on the warmed route"),
	fixedMain("keepalive", "keepalive", "the cache read of the session's next request"),
	side("vision", "helper", "vision", "the main request that carries the image description"),
	fixedMain("btw", "btw", "the operator's side question"),
	fixedMain("draft", "helper", "the operator's draft candidates"),
	fixedMain("handoff", "handoff", "the handoff document"),
	side("comms", "helper", "comms", "the operator's voice or phone conversation with Panos"),
];
