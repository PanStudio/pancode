// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AgentRole } from "./telemetry/enums.js";

/** Side role ids from `SIDE_ROLES` (`src/core/routes.ts`) that a surface may route through. */
export type SideSurfaceRole = "memory" | "compaction" | "judge" | "triage" | "title" | "vision" | "decide" | "embed";

/**
 * Every model call made beside the main agent names the surface that made it. The id rides `call.started` as
 * `purpose`, so a fold can split a side role by what its calls were for (memory design 4.1). Types and ids only: no
 * behaviour reads this table except attribution and surface display.
 */
export const SURFACE_IDS = [
	"memory.observe",
	"memory.reflect",
	"memory.bank",
	"memory.correct",
	"memory.lesson",
	"memory.retain",
	"memory.history",
	"memory.classify",
	"compaction.history",
	"compaction.split",
	"compaction.live",
	"compaction.native",
	"judge",
	"judge.screen",
	"triage",
	"prewarm",
	"keepalive",
	"vision",
	"btw",
	"draft",
	"handoff",
] as const;
export type SurfaceId = (typeof SURFACE_IDS)[number];
export type MemorySurfaceId = Extract<SurfaceId, `memory.${string}`>;

/** Surfaces fixed by nature to the live main runtime and not independently routable. */
export const FIXED_MAIN_SURFACES: ReadonlySet<SurfaceId> = new Set(["prewarm", "keepalive", "btw", "draft", "handoff"]);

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

export const SIDE_SURFACES: readonly SideSurface[] = [
	{
		id: "memory.observe",
		role: "memory",
		routing: "memory",
		consumer: "the compaction that substitutes prepared observations",
	},
	{
		id: "memory.reflect",
		role: "memory",
		routing: "memory",
		consumer: "the observation journal once its ready batches exceed its budget",
	},
	{ id: "memory.bank", role: "memory", routing: "memory", consumer: "restoration after a committed context fold" },
	{
		id: "memory.correct",
		role: "memory",
		routing: "memory",
		consumer: "the session's next request, after a repeated failure",
	},
	{
		id: "memory.lesson",
		role: "memory",
		routing: "memory",
		consumer: "later sessions, from a live turn-end or idle lesson pass",
	},
	{ id: "memory.retain", role: "memory", routing: "memory", consumer: "later sessions, from a completed task" },
	{
		id: "memory.history",
		role: "memory",
		routing: "memory",
		consumer: "later sessions, from earlier sessions of the repository",
	},
	{ id: "memory.classify", role: "memory", routing: "memory", consumer: "the scope and kind of an operator statement" },
	{ id: "compaction.history", role: "compaction", routing: "compaction", consumer: "the first request after the fold" },
	{
		id: "compaction.split",
		role: "compaction",
		routing: "compaction",
		consumer: "the first request after the fold, for a split turn",
	},
	{
		id: "compaction.live",
		role: "compaction",
		routing: "compaction",
		consumer: "the first request after the fold, inside the live prefix",
	},
	{
		id: "compaction.native",
		role: "compaction",
		routing: "compaction",
		consumer: "the first request after the provider's own fold",
		// The provider's own compaction exists only on the Codex Responses route (`settings.context.compaction.provider`).
		runtimes: ["openai-codex"],
	},
	{ id: "judge", role: "safety-judge", routing: "judge", consumer: "the admission of the call that would have parked" },
	{ id: "judge.screen", role: "system-one", routing: "decide", consumer: "the safety judge's review of the same call" },
	{ id: "triage", role: "helper", routing: "triage", consumer: "the operator's queued steering messages" },
	{
		id: "prewarm",
		role: "prewarm",
		routing: "main",
		fixedToMain: true,
		consumer: "the first request on the warmed route",
	},
	{
		id: "keepalive",
		role: "keepalive",
		routing: "main",
		fixedToMain: true,
		consumer: "the cache read of the session's next request",
	},
	{ id: "vision", role: "helper", routing: "vision", consumer: "the main request that carries the image description" },
	{ id: "btw", role: "btw", routing: "main", fixedToMain: true, consumer: "the operator's side question" },
	{ id: "draft", role: "helper", routing: "main", fixedToMain: true, consumer: "the operator's draft candidates" },
	{ id: "handoff", role: "handoff", routing: "main", fixedToMain: true, consumer: "the handoff document" },
];
