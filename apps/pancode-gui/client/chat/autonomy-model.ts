// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// What the autonomy control says. The engine describes its own modes with every session; this app
// repeats those words and never writes its own account of what a mode allows.

import type { Static } from "typebox";
import type { Autonomy } from "../../contracts/autonomy.js";

type AutonomyRead = Static<typeof Autonomy>;
export type AutonomyLevel = AutonomyRead["level"];

const AUTONOMY_LEVELS: readonly AutonomyLevel[] = ["default", "yolo"];
const UNDESCRIBED_MODE = "PanCode did not describe this mode.";
export const UNRECOGNIZED_MODE_NOTE =
	"PanCode reported a mode this window does not know. Change it from a terminal session.";

interface AutonomyMenu {
	/** The engine's current mode when this app does not know it; every row is then disabled. */
	unrecognized?: string;
	rows: Array<{ level: AutonomyLevel; description: string; current: boolean; disabled: boolean }>;
	/** The paragraph shown before the second press that switches to `yolo`. */
	confirmation: string;
	/** The session's level, offered as the saved default for new sessions when the two differ. */
	saveDefault?: AutonomyLevel;
	/** The paragraph shown before the second press that saves `yolo` as the default. */
	defaultConfirmation: string;
}

/** The engine's description of one mode, verbatim, or a plain statement that it sent none. */
function modeDescription(autonomy: Pick<AutonomyRead, "modes">, level: AutonomyLevel): string {
	return autonomy.modes?.find((mode) => mode.id === level)?.description ?? UNDESCRIBED_MODE;
}

/** `saved` is the default new sessions start with, when the settings can be read and saved. */
export function autonomyMenu(autonomy: AutonomyRead, saved?: AutonomyLevel): AutonomyMenu {
	const unrecognized = autonomy.unrecognized;
	const offer = unrecognized === undefined && saved !== undefined && saved !== autonomy.level;
	return {
		...(unrecognized !== undefined ? { unrecognized } : {}),
		...(offer ? { saveDefault: autonomy.level } : {}),
		rows: AUTONOMY_LEVELS.map((level) => ({
			level,
			description: modeDescription(autonomy, level),
			current: unrecognized === undefined && level === autonomy.level,
			disabled: unrecognized !== undefined,
		})),
		confirmation: `Switch this session to YOLO? ${modeDescription(autonomy, "yolo")} It lasts until the session closes.`,
		defaultConfirmation: `Start every new session in YOLO? ${modeDescription(autonomy, "yolo")} It lasts until you save Default again.`,
	};
}

export const AUTONOMY_LEVEL_META: Readonly<
	Record<AutonomyLevel, { label: string; short: string; icon: "shield" | "bolt" }>
> = {
	default: { label: "Default", short: "Default", icon: "shield" },
	yolo: { label: "YOLO", short: "YOLO", icon: "bolt" },
};

export interface AutonomyFace {
	readonly title: string;
	readonly short: string;
	readonly icon: "shield" | "bolt";
}

export function autonomyFace(level: AutonomyLevel, menu: AutonomyMenu): AutonomyFace {
	if (menu.unrecognized !== undefined) {
		return {
			title: `Mode: ${menu.unrecognized}. ${UNRECOGNIZED_MODE_NOTE}`,
			short: `Mode: ${menu.unrecognized}`,
			icon: "shield",
		};
	}
	const selected = menu.rows.find((row) => row.current);
	return {
		title: `${AUTONOMY_LEVEL_META[level].label}. ${selected?.description ?? ""}`,
		short: AUTONOMY_LEVEL_META[level].short,
		icon: AUTONOMY_LEVEL_META[level].icon,
	};
}

export interface AutonomyConfirmState {
	readonly switchYolo: boolean;
	readonly saveDefaultOffer: AutonomyLevel | undefined;
	readonly confirmDefaultYolo: boolean;
}

/**
 * Decides which confirmation or default-save prompt is active. A live switch to `yolo` clears a stale
 * session-switch prompt, and an unrecognized mode suppresses every prompt.
 */
export function autonomyConfirmState(
	level: AutonomyLevel,
	menu: AutonomyMenu,
	confirming: boolean,
	confirmingDefault: boolean,
): AutonomyConfirmState {
	const switchYolo = confirming && menu.unrecognized === undefined && level !== "yolo";
	const confirmDefaultYolo = confirmingDefault && menu.saveDefault === "yolo";
	const saveDefaultOffer = !switchYolo && !confirmDefaultYolo ? menu.saveDefault : undefined;
	return { switchYolo, saveDefaultOffer, confirmDefaultYolo };
}

/**
 * The autonomy read and the pushed session telemetry describe the same state when their level and
 * source agree. The push is then the newer of the two for the fields the read's projection does not
 * compare, so an unknown mode that clears without a level change still clears on screen.
 */
export function currentAutonomy(read: AutonomyRead, pushed: AutonomyRead | undefined): AutonomyRead {
	return pushed && pushed.level === read.level && pushed.source === read.source ? pushed : read;
}
