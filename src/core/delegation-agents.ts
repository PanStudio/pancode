// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import type { DelegationAgentConfig } from "./defaults.js";
import { interopAgentKind } from "./interop-agents.js";

/** The runtime id of an Antigravity connection: agy runs its own loop over `agy acp`, never under PanCode's. */
export const ANTIGRAVITY_RUNTIME_ID = "antigravity";

interface DelegationSettings {
	readonly connections: ReadonlyArray<{ readonly id: string; readonly runtime: string }>;
	readonly integrations: { readonly externalAgents: { readonly entries: ReadonlyArray<DelegationAgentConfig> } };
}

/** Whether `id` names a connection on the Antigravity runtime. */
export function isAntigravityConnection(settings: DelegationSettings | undefined, id: string): boolean {
	return (
		settings?.connections.some((connection) => connection.id === id && connection.runtime === ANTIGRAVITY_RUNTIME_ID) ===
		true
	);
}

/**
 * The ACP launch recipe dispatch runs for `id`: the `integrations.externalAgents` entry of that id, else, for an
 * Antigravity connection, agy's stock recipe on the user's own login (`stockAntigravityAgent`). An entry of the
 * connection's id is how an operator points the connection at another profile, env or governance.
 */
export function delegationAgentFor(
	settings: DelegationSettings | undefined,
	id: string,
): DelegationAgentConfig | undefined {
	const entry = settings?.integrations.externalAgents.entries.find((candidate) => candidate.id === id);
	if (entry !== undefined) return entry;
	if (!isAntigravityConnection(settings, id)) return undefined;
	return stockAntigravityAgent(id);
}

/**
 * agy's stock recipe for connection `id`: the user's own login at `~/.gemini/antigravity-cli`, or at the app-data
 * dir `ANTIGRAVITY_HOME` names (agy's launch environment never carries that variable, so it becomes the profile flags).
 */
export function stockAntigravityAgent(
	id: string,
	env: NodeJS.ProcessEnv = process.env,
): DelegationAgentConfig | undefined {
	const recipe = interopAgentKind("antigravity")?.acp;
	if (recipe === undefined) return undefined;
	// Read directly, not through the interop discovery switch: it names where agy itself keeps this login.
	const home = env.ANTIGRAVITY_HOME?.trim() || undefined;
	const args =
		home === undefined
			? [...recipe.args]
			: ["acp", "--gemini-dir", path.dirname(home), "--app-data-dir", path.basename(home)];
	return { id, command: recipe.command, args };
}
