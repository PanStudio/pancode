// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { MCP_SKILL_APPROVAL_RULE_ID } from "../../core/views/approval-words.js";

/**
 * Persistent fleet routing is operator-owned. A coordinator asked to run one
 * worker on a named model once rewrote fleet.profiles and fleet.agentProfiles
 * in yolo with nobody asked; a one-off belongs on the dispatch call instead.
 */
export const FLEET_ROUTING_KEYS: ReadonlyArray<string> = [
	"fleet.default",
	"fleet.profiles",
	"fleet.agentProfiles",
	"fleet.rosters",
	"fleet.adaptiveRouting",
];

export function isFleetRoutingPath(path: string): boolean {
	return FLEET_ROUTING_KEYS.some((key) => path === key || path.startsWith(`${key}.`));
}

/** The alternative every routing refusal names, so a headless model can still finish the task. */
export const ROUTING_PIN_HINT =
	"For a one-off run, pin the worker with dispatch's per-call connection and model fields instead of saving routing.";

/** Card rule of a configure_pancode save outside fleet routing: the operator approves the exact diff. */
export const PANCODE_SETTINGS_RULE_ID = "pancode-settings";

/** Card rule of a configure_pancode save touching persistent fleet routing. */
export const FLEET_ROUTING_SETTINGS_RULE_ID = "fleet-routing-settings";

/** Card rule of a direct write, edit or shell mutation touching project PanCode settings or configuration. */
export const PROJECT_SETTINGS_CONFIRM_RULE_ID = "project-settings-confirm";

/** Card rule of a hub, archive import or extension authoring CLI mutation. */
export const HUB_CONFIRM_RULE_ID = "hub-confirm";

/**
 * Operator-only settings and configuration confirmation rules. These never
 * bypass to allow under unconfined yolo, always reach an attended operator as
 * a card in default and both yolo confinements, auto-deny when unattended, and
 * are hard-denied for dispatched workers.
 */
export const SETTINGS_CONFIRMATION_RULE_IDS: ReadonlySet<string> = new Set([
	PANCODE_SETTINGS_RULE_ID,
	FLEET_ROUTING_SETTINGS_RULE_ID,
	PROJECT_SETTINGS_CONFIRM_RULE_ID,
	HUB_CONFIRM_RULE_ID,
	MCP_SKILL_APPROVAL_RULE_ID,
]);

export function isSettingsConfirmationRule(ruleId: string | undefined): boolean {
	return ruleId !== undefined && SETTINGS_CONFIRMATION_RULE_IDS.has(ruleId);
}
