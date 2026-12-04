// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { mainSessionShellSandboxed } from "../core/sandbox/main-session.js";
import type { SandboxAvailability } from "../core/sandbox/types.js";
import { isRecord } from "../core/type-guards.js";
import type { SessionPromptInputs } from "../domains/prompts/compiler.js";
import type { SessionEntry } from "../domains/session/entries.js";
import type { AutonomyLevel, YoloConfinement } from "../lib/autonomy/autonomy.js";
import { isAutonomyLevel } from "../lib/autonomy/autonomy.js";

export const POSTURE_GENERATION = "pancode_posture_generation";
export const POSTURE_UPDATE = "pancode_posture_update";

function isYoloConfinement(value: unknown): value is YoloConfinement {
	return value === "contained" || value === "unconfined";
}

export interface PostureGeneration {
	version: 1;
	origin: "host";
	id: string;
	checkpointId: string | null;
	routeKey: string;
	compiledAutonomy: AutonomyLevel;
	/** Frozen only on routes whose mid-conversation policy updates carry system authority. */
	compiledYoloConfinement?: YoloConfinement;
	memorySection: string;
	promptHash: string;
}

interface PostureUpdate {
	version: 1;
	origin: "host";
	generationId: string;
	userTurnId: string;
	autonomy: AutonomyLevel;
	yoloConfinement?: YoloConfinement;
	text: string;
}

export function readPostureUpdate(entry: SessionEntry): PostureUpdate | null {
	if (entry.kind !== "custom" || entry.customType !== POSTURE_UPDATE) return null;
	const data = entry.data;
	return isRecord(data) &&
		data.version === 1 &&
		data.origin === "host" &&
		typeof data.generationId === "string" &&
		typeof data.userTurnId === "string" &&
		isAutonomyLevel(data.autonomy) &&
		(data.yoloConfinement === undefined || isYoloConfinement(data.yoloConfinement)) &&
		typeof data.text === "string"
		? (data as unknown as PostureUpdate)
		: null;
}

export function postureCheckpoint(entries: ReadonlyArray<SessionEntry>): string | null {
	return [...entries].reverse().find((entry) => entry.kind === "compactionSummary")?.turnId ?? null;
}

/** Only posture and memory are frozen; source changes still invalidate the prompt hash (#423). */
export function readPostureGeneration(entries: ReadonlyArray<SessionEntry>): PostureGeneration | null {
	const checkpointId = postureCheckpoint(entries);
	for (const entry of [...entries].reverse()) {
		if (entry.kind !== "custom" || entry.customType !== POSTURE_GENERATION) continue;
		const data = entry.data;
		if (
			!isRecord(data) ||
			data.version !== 1 ||
			data.origin !== "host" ||
			typeof data.id !== "string" ||
			data.checkpointId !== checkpointId ||
			typeof data.routeKey !== "string" ||
			!isAutonomyLevel(data.compiledAutonomy) ||
			(data.compiledYoloConfinement !== undefined && !isYoloConfinement(data.compiledYoloConfinement)) ||
			typeof data.memorySection !== "string" ||
			typeof data.promptHash !== "string" ||
			!/^[a-f0-9]{64}$/u.test(data.promptHash)
		)
			continue;
		return data as unknown as PostureGeneration;
	}
	return null;
}

export function effectivePosture(
	entries: ReadonlyArray<SessionEntry>,
	generation: PostureGeneration,
): { autonomy: AutonomyLevel; yoloConfinement: YoloConfinement | undefined } {
	let autonomy = generation.compiledAutonomy;
	let yoloConfinement = generation.compiledYoloConfinement;
	for (const entry of entries) {
		const update = readPostureUpdate(entry);
		if (update?.generationId === generation.id) {
			autonomy = update.autonomy;
			if (update.yoloConfinement !== undefined) yoloConfinement = update.yoloConfinement;
		}
	}
	return { autonomy, yoloConfinement };
}

/** Replace frozen confinement and sandbox flags on base prompt inputs with live values for a posture delta. */
export function livePostureInputs(
	base: SessionPromptInputs,
	autonomy: AutonomyLevel,
	confinement: YoloConfinement,
	sandboxSetting: Parameters<typeof mainSessionShellSandboxed>[2],
	sandboxAvailability: (() => SandboxAvailability) | undefined,
): SessionPromptInputs {
	const { yoloConfinement: _frozenConfinement, sandbox: _frozenSandbox, ...rest } = base;
	return {
		...rest,
		...(confinement === "unconfined" ? { yoloConfinement: "unconfined" as const } : {}),
		...(sandboxAvailability && mainSessionShellSandboxed(autonomy, confinement, sandboxSetting, sandboxAvailability())
			? { sandbox: true }
			: {}),
	};
}
