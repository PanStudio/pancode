// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../../core/config.js";
import { mainRoute, type RouteSettingsView } from "../../core/route-layers.js";
import type { ConnectionDescriptor } from "../providers/types/connection-descriptor.js";
import { installClaudeAgentSdk, resolveClaudeAgentSdkEntry } from "./claude-sdk-install.js";
import {
	type RuntimeComponentId,
	runtimeComponentForRuntime,
	runtimeComponentInstallCommand,
	usesOperatorComponents,
} from "./components.js";
import { installCopilotSdk, resolveCopilotSdkEntry } from "./copilot-sdk-install.js";

type RuntimeComponentSettings = Readonly<
	Omit<RouteSettingsView, "connections"> & {
		connections: ReadonlyArray<Pick<ConnectionDescriptor, "id" | "runtime">>;
	}
>;

export type RuntimeComponentInspection =
	| { id: RuntimeComponentId; state: "installed"; path: string; command: string }
	| { id: RuntimeComponentId; state: "missing"; command: string; preparedPrefix?: string }
	| { id: RuntimeComponentId; state: "broken"; command: string; error: string };

interface RuntimeComponentRequirement {
	id: RuntimeComponentId;
	connections: string[];
}

interface MissingRuntimeComponent {
	id: RuntimeComponentId;
	connections: string[];
	inspection: Exclude<RuntimeComponentInspection, { state: "installed" }>;
}

/** Where post-install and upgrade report component restoration. InstallPresenter satisfies it. */
interface RuntimeComponentRestoreOutput {
	completedStep(text: string): void;
	note(text: string): void;
	warn(text: string): void;
	commandAdvice(lead: string, command: string): void;
}

interface RuntimeComponentRestoreOptions {
	dryRun?: boolean;
	/** Name what is missing without installing: a bundle install makes no network call. */
	offline?: boolean;
	settings?: RuntimeComponentSettings;
	inspect?: (id: RuntimeComponentId) => RuntimeComponentInspection;
	install?: (id: RuntimeComponentId) => Promise<string>;
	usesOperator?: () => boolean;
}

interface RuntimeComponentRestoreSummary {
	restored: RuntimeComponentId[];
	missing: MissingRuntimeComponent[];
}

/** Read-only check of whether a runtime SDK component is installed, absent, or broken on disk. */
export function inspectRuntimeComponent(id: RuntimeComponentId): RuntimeComponentInspection {
	const command = runtimeComponentInstallCommand(id);
	try {
		const entry = id === "copilot-sdk" ? resolveCopilotSdkEntry() : resolveClaudeAgentSdkEntry();
		if (entry !== null) return { id, state: "installed", path: entry, command };
		const preparedPrefix = id === "claude-sdk" ? process.env.PANCODE_CLAUDE_SDK_DIR?.trim() || undefined : undefined;
		return { id, state: "missing", command, ...(preparedPrefix !== undefined ? { preparedPrefix } : {}) };
	} catch (error) {
		return { id, state: "broken", command, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Every separate runtime component configured connections need, chat route first. */
function requiredRuntimeComponents(settings: RuntimeComponentSettings): RuntimeComponentRequirement[] {
	const grouped = new Map<RuntimeComponentId, string[]>();
	const chatConnectionId = mainRoute(settings)?.connection.trim();
	const ordered = [
		...settings.connections.filter((connection) => connection.id === chatConnectionId),
		...settings.connections.filter((connection) => connection.id !== chatConnectionId),
	];
	for (const connection of ordered) {
		const id = runtimeComponentForRuntime(connection.runtime);
		if (id === null) continue;
		const list = grouped.get(id) ?? [];
		if (!list.includes(connection.id)) list.push(connection.id);
		grouped.set(id, list);
	}
	return [...grouped.entries()].map(([id, connections]) => ({ id, connections }));
}

/** Configured runtime components that are absent or broken. */
export function missingRuntimeComponents(
	settings: RuntimeComponentSettings,
	inspect: (id: RuntimeComponentId) => RuntimeComponentInspection = inspectRuntimeComponent,
): MissingRuntimeComponent[] {
	const out: MissingRuntimeComponent[] = [];
	for (const requirement of requiredRuntimeComponents(settings)) {
		const inspection = inspect(requirement.id);
		if (inspection.state !== "installed") out.push({ ...requirement, inspection });
	}
	return out;
}

export function formatComponentConnections(connections: ReadonlyArray<string>): string {
	return `${connections.length === 1 ? "connection" : "connections"} ${connections.join(", ")}`;
}

function conciseRestoreError(error: unknown, command: string): string {
	const raw = error instanceof Error ? error.message : String(error);
	const withoutRetry = raw.replace(
		new RegExp(`\\s*\\.?\\s*Retry:\\s*${command.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\.?\\s*$`, "u"),
		"",
	);
	const lines = withoutRetry
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const summary =
		lines.find((line) => /^npm error network request\b/iu.test(line)) ??
		lines.find((line) => /^npm error code\b/iu.test(line)) ??
		lines[0] ??
		raw;
	return summary.replace(/^npm error\s+/iu, "").replace(/\.$/u, "");
}

async function installRuntimeComponent(id: RuntimeComponentId): Promise<string> {
	return id === "copilot-sdk" ? installCopilotSdk() : installClaudeAgentSdk();
}

/**
 * Restore every separate SDK component configured connections need after an install or upgrade.
 * A network or environment failure warns with the exact install command instead of aborting the install.
 */
export async function restoreConfiguredRuntimeComponents(
	out: RuntimeComponentRestoreOutput,
	options: RuntimeComponentRestoreOptions = {},
): Promise<RuntimeComponentRestoreSummary> {
	let settings = options.settings;
	if (settings === undefined) {
		try {
			settings = readSettings();
		} catch {
			// Unreadable or absent settings are handled by the settings integrity check.
			return { restored: [], missing: [] };
		}
	}
	const inspect = options.inspect ?? inspectRuntimeComponent;
	const install = options.install ?? installRuntimeComponent;
	const borrowed = options.usesOperator ?? usesOperatorComponents;
	const missing = missingRuntimeComponents(settings, inspect);
	if (missing.length === 0) return { restored: [], missing: [] };
	if (options.offline) {
		const names = missing.map(({ id, connections }) => `${id} (needed by ${formatComponentConnections(connections)})`);
		const commands = missing.map(({ inspection }) => inspection.command);
		out.warn(
			`Not restored, because a bundle install makes no network call: ${names.join(", ")}. When online, run: ${commands.join(" and ")}`,
		);
		return { restored: [], missing };
	}

	const restored: RuntimeComponentId[] = [];
	const stillMissing: MissingRuntimeComponent[] = [];
	for (const entry of missing) {
		const { id, connections, inspection } = entry;
		const who = formatComponentConnections(connections);
		const command = inspection.command;
		if (options.dryRun) {
			if (inspection.state === "broken") {
				out.warn(`Component ${id} (needed by ${who}) is broken: ${inspection.error}. Reinstall with: ${command}`);
			} else if (borrowed() || inspection.preparedPrefix !== undefined) {
				out.warn(
					`Component ${id} (needed by ${who}) is not installed${inspection.preparedPrefix ? ` in PANCODE_CLAUDE_SDK_DIR (${inspection.preparedPrefix})` : ""}. Run: ${command}`,
				);
			} else {
				out.note(`Would restore missing component ${id} (needed by ${who}): ${command}`);
			}
			stillMissing.push(entry);
			continue;
		}
		if (borrowed()) {
			out.warn(`Component ${id} (needed by ${who}) is not installed. Run: ${command}`);
			out.commandAdvice(`Install ${id} with:`, command);
			stillMissing.push(entry);
			continue;
		}
		if (inspection.state === "missing" && inspection.preparedPrefix !== undefined) {
			out.warn(
				`Component ${id} (needed by ${who}) is missing from PANCODE_CLAUDE_SDK_DIR (${inspection.preparedPrefix}). Ask its administrator to provision it, or unset PANCODE_CLAUDE_SDK_DIR and run: ${command}`,
			);
			out.commandAdvice(`Provision ${id} or unset PANCODE_CLAUDE_SDK_DIR and run:`, command);
			stillMissing.push(entry);
			continue;
		}
		out.note(
			inspection.state === "broken"
				? `Reinstalling broken ${id} component (needed by ${who})...`
				: `Restoring ${id} component (needed by ${who})...`,
		);
		try {
			await install(id);
			out.completedStep(`Restored ${id} component (needed by ${who})`);
			restored.push(id);
		} catch (error) {
			const reason = conciseRestoreError(error, command);
			out.warn(`Could not restore ${id} (needed by ${who}): ${reason}. Run: ${command}`);
			out.commandAdvice(`Install ${id} with:`, command);
			stillMissing.push(entry);
		}
	}
	return { restored, missing: stillMissing };
}
