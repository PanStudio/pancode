// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import { getAtPath } from "../../core/session-routing.js";
/** buildSettingItems: every row the settings center lists, with the routes and System 1 rows. */
import {
	formatControlValue,
	hasRedactedControlCredentials,
	SETTING_CONTROLS,
	settingControl,
	settingInactiveNote,
} from "../../core/settings-controls.js";
import { settingsLeaf } from "../../core/settings-schema.js";
import { settingsRuntimeFacts } from "../../domains/providers/settings-facts.js";
import { fleetHostSettingsSubmenu } from "./fleet-host-settings.js";
import type { BuildSettingItemsOptions, SettingsCenterItem } from "./settings-center-model.js";
import { formatThreshold } from "./settings-change-plan.js";
import { connectionRows, fleetEndpointRows, fleetHostRows } from "./settings-connection-rows.js";
import {
	delegationAgentsAffordance,
	editTextSubmenu,
	scopedModelsSubmenu,
	selectListSubmenu,
	textInputSubmenu,
} from "./settings-editors.js";
import {
	commonControlItem,
	connectionAddCta,
	connectionUrlCta,
	maintenanceRows,
	settingItem,
} from "./settings-item-rows.js";

export function buildSettingItems(
	settings: Readonly<PancodeSettings>,
	options?: BuildSettingItemsOptions,
): SettingsCenterItem[] {
	const live = options?.getSettings ?? ((): Readonly<PancodeSettings> => settings);
	const scopeList = settings.chat.modelPicker.cycleSet ?? [];
	const scopeText = scopeList.length > 0 ? scopeList.join(", ") : "(empty)";
	const compaction = settings.context.compaction;
	const escalation = settings.fleet.permissions.escalation;
	const safetyLimits = settings.safety.limits;
	const fleetLimits = settings.fleet.limits;
	const hub = settings.integrations.hub;
	const favorites = settings.chat.modelPicker.favorites;
	const agents = settings.integrations.externalAgents?.entries ?? [];
	const keybindingCount = Object.keys(settings.interface.keybindings ?? {}).length;
	const items: SettingsCenterItem[] = [
		...maintenanceRows(),
		settingItem("safety.autonomy", settings.safety.autonomy, {}),
		settingItem("fleet.permissions.mode", settings.fleet.permissions.mode, {}),
		settingItem("fleet.permissions.escalation.timeoutMs", String(escalation.timeoutMs), {}),
		settingItem("fleet.permissions.escalation.fallback", escalation.fallback, {}),
		settingItem(
			"integrations.externalAgents.defaults.toolGovernance",
			settings.integrations.externalAgents.defaults.toolGovernance,
			{},
		),
		settingItem("integrations.hub.trustProjectImports", String(settings.integrations.hub.trustProjectImports), {}),
		settingItem("safetyNet", "always on", {
			affordance: "tuned in .pancode/safety.yaml",
			readOnly: true,
		}),
		settingItem("context.memory.enabled", String(settings.context.memory.enabled), {}),
		settingItem("context.memory.cadenceToolCalls", String(settings.context.memory.cadenceToolCalls), {}),
		settingItem("context.memory.trajectorySteps", String(settings.context.memory.trajectorySteps), {}),
		settingItem("context.memory.maxOutputTokens", String(settings.context.memory.maxOutputTokens), {}),
		settingItem("context.memory.timeoutMs", String(settings.context.memory.timeoutMs), {}),
		settingItem("chat.prewarm", String(settings.chat.prewarm), {}),
		settingItem("fleet.retry.maxRetries", String(settings.fleet.retry.maxRetries), {}),
		settingItem("fleet.staggerSharedPrefix", String(settings.fleet.staggerSharedPrefix), {}),
		settingItem("fleet.retry.routeCooldownMs", String(settings.fleet.retry.routeCooldownMs), {}),
		...fleetHostRows(
			options?.getFleetHosts?.() ?? [],
			options?.onFleetSettingsChanged
				? {
						text: textInputSubmenu,
						pick: selectListSubmenu,
						refresh: () => options.requestRefresh?.(),
						changed: options.onFleetSettingsChanged,
					}
				: undefined,
		),
		...fleetHostActionRows(settings, options),
		...fleetEndpointRows(options?.providers),
		settingItem("fleet.history.journal", String(settings.fleet.history.journal), {}),
		settingItem("connections", "", {
			description: "Live inference connection inventory and routing roles.",
			affordance: "column heading",
			readOnly: true,
			presentationKind: "group-header",
			valueSegments: [],
		}),
		...connectionRows(settings, options),
		connectionAddCta(),
		connectionUrlCta(),
		settingItem("chat.modelPicker.cycleSet", scopeText, {
			submenu: scopedModelsSubmenu(scopeList, options?.providers),
			affordance: "opens provider-backed checklist",
		}),
		settingItem("chat.modelPicker.recentLimit", String(settings.chat.modelPicker.recentLimit), {}),
		settingItem("chat.modelPicker.favorites", favorites.length > 0 ? `${favorites.length} pinned` : "(none)", {}),
		settingItem("safety.meteredCalls", settings.safety.meteredCalls, {}),
		settingItem("safety.limits.sessionCostUsd", String(settings.safety.limits.sessionCostUsd), {}),
		settingItem("chat.maxOutputTokens", String(settings.chat.maxOutputTokens), {}),
		settingItem("context.toolResultMaxBytes", String(settings.context.toolResultMaxBytes), {}),
		settingItem("fleet.concurrency", String(settings.fleet.concurrency), {}),
		settingItem("safety.limits.chatToolCallsPerTurn", String(safetyLimits.chatToolCallsPerTurn), {}),
		settingItem("fleet.limits.toolCallsPerRun", String(fleetLimits.toolCallsPerRun), {}),
		settingItem("fleet.history.maxRuns", String(settings.fleet.history.maxRuns), {}),
		settingItem("safety.limits.readBytesPerCall", String(safetyLimits.readBytesPerCall), {}),
		settingItem("safety.limits.observationBytesPerTurn", String(safetyLimits.observationBytesPerTurn), {}),
		settingItem("fleet.limits.internalRunTimeoutMs", String(fleetLimits.internalRunTimeoutMs), {}),
		...contextAndRetryRows(settings),
		...interfaceAndSafetyReviewRows(settings),
		settingItem(
			"integrations.providerPackages",
			settings.integrations.providerPackages.length > 0 ? settings.integrations.providerPackages.join(", ") : "(none)",
			{
				submenu: editTextSubmenu("Provider packages", "Restart PanCode to load changes.", "No extra packages"),
				editValue: settings.integrations.providerPackages.join(", "),
				affordance: "opens picker",
			},
		),
		settingItem(
			"integrations.git.commitAttribution",
			settings.integrations.git.commitAttribution ? "enabled" : "disabled",
			{
				values: ["enabled", "disabled"],
			},
		),
		settingItem("integrations.git.commitAuthor", settings.integrations.git.commitAuthor, {}),
		settingItem("context.compaction.systemPrompt", compaction.systemPrompt ?? "(built-in)", {
			submenu: editTextSubmenu("Summary instructions", undefined, "Use built-in instructions"),
			editValue: compaction.systemPrompt ?? "",
			affordance: "opens picker",
		}),
		settingItem(
			"integrations.externalAgents.defaults.connectTimeoutMs",
			String(settings.integrations.externalAgents.defaults.connectTimeoutMs),
			{},
		),
		settingItem(
			"integrations.externalAgents.defaults.turnTimeoutMs",
			String(settings.integrations.externalAgents.defaults.turnTimeoutMs),
			{},
		),
		settingItem(
			"integrations.externalAgents.defaults.permissionTimeoutMs",
			String(settings.integrations.externalAgents.defaults.permissionTimeoutMs),
			{},
		),
		settingItem("interface.keybindings", keybindingCount > 0 ? `${keybindingCount} override(s)` : "(defaults)", {}),
		settingItem("integrations.externalAgents.entries", agents.length > 0 ? `${agents.length} agent(s)` : "(none)", {
			...delegationAgentsAffordance(agents, options?.getInteropProposals?.() ?? []),
		}),
		settingItem("integrations.hub.catalog", hub.catalog ?? "(config directory)", {
			submenu: editTextSubmenu("Hub catalog location", undefined, "Use the default location"),
			affordance: "opens picker",
			editValue: hub.catalog ?? "",
		}),
		settingItem("integrations.hub.remote", hub.remote ?? "(local only)", {
			submenu: editTextSubmenu("Hub remote", undefined, "Keep the hub local"),
			affordance: "opens picker",
			editValue: hub.remote ?? "",
		}),
		// Confirming a remote from the settings row would be the trust record
		// confirming itself, so this row reports what the confirm flow wrote.
		settingItem("integrations.hub.confirmedRemote", hub.confirmedRemote ?? "(unconfirmed)", {
			affordance: "set by `pancode hub` on confirmation",
			readOnly: true,
		}),
		settingItem("integrations.hub.sync", String(hub.sync), {}),
	];
	return finalizeSettingItems(items, settings, live);
}

function fleetHostActionRows(
	_settings: Readonly<PancodeSettings>,
	options: BuildSettingItemsOptions | undefined,
): SettingsCenterItem[] {
	return [
		...(options?.onFleetSettingsChanged
			? [
					settingItem("fleet.hosts.add", "Add SSH host", {
						label: "Add SSH host",
						description: "Add a remote worker host with guided SSH setup and project verification.",
						presentationKind: "action",
						submenu: fleetHostSettingsSubmenu("add", {
							text: textInputSubmenu,
							pick: selectListSubmenu,
							refresh: () => options.requestRefresh?.(),
							changed: options.onFleetSettingsChanged,
						}),
						affordance: "opens guided setup",
					}),
					settingItem("fleet.hosts.discover", "Find my machines", {
						label: "Find my machines",
						description: "Find your own computers from Tailscale and SSH config before adding remote worker hosts.",
						presentationKind: "action",
						submenu: fleetHostSettingsSubmenu("discover", {
							text: textInputSubmenu,
							pick: selectListSubmenu,
							refresh: () => options.requestRefresh?.(),
							changed: options.onFleetSettingsChanged,
						}),
						affordance: "opens machine list",
					}),
					settingItem("fleet.hosts.phone", "Use PanCode from a phone", {
						label: "Use PanCode from a phone",
						description: "Turn on the background app's Tailscale address and show a one-time sign-in QR code.",
						presentationKind: "action",
						submenu: fleetHostSettingsSubmenu("phone", {
							text: textInputSubmenu,
							pick: selectListSubmenu,
							refresh: () => options.requestRefresh?.(),
							changed: options.onFleetSettingsChanged,
						}),
						affordance: "opens phone setup",
					}),
				]
			: []),
	];
}

function contextAndRetryRows(settings: Readonly<PancodeSettings>): SettingsCenterItem[] {
	const compaction = settings.context.compaction;
	const workingSet = settings.context.workingSet;
	const retry = settings.chat.retry;
	return [
		settingItem("context.compaction.auto", String(compaction.auto), {}),
		settingItem("context.compaction.threshold", formatThreshold(compaction.threshold), {}),
		settingItem("context.compaction.maxTokens", String(compaction.maxTokens ?? ""), {}),
		settingItem("context.compaction.provider", compaction.provider ?? "off", {}),
		settingItem("context.workingSet.enabled", String(workingSet.enabled), {}),
		settingItem("context.workingSet.policy", workingSet.policy, {}),
		settingItem("context.workingSet.profile", workingSet.profile, {}),
		settingItem("context.workingSet.target", formatThreshold(workingSet.target, "0.6"), {}),
		settingItem("context.workingSet.protectLastTurns", String(workingSet.protectLastTurns), {}),
		settingItem("context.workingSet.protectLastSteps", String(workingSet.protectLastSteps), {}),
		settingItem("context.workingSet.minEvictableTokens", String(workingSet.minEvictableTokens), {}),
		settingItem("context.workingSet.rearmFraction", formatThreshold(workingSet.rearmFraction, "0.1"), {}),
		settingItem("chat.retry.enabled", String(retry.enabled), {}),
		settingItem("chat.retry.maxRetries", String(retry.maxRetries), {}),
		settingItem("chat.retry.baseDelayMs", String(retry.baseDelayMs), {}),
		settingItem("chat.retry.maxDelayMs", String(retry.maxDelayMs), {}),
		settingItem("chat.retry.streamStallMs", String(retry.streamStallMs), {}),
		settingItem("chat.retry.firstTokenStallMs", String(retry.firstTokenStallMs), {}),
	];
}

function interfaceAndSafetyReviewRows(settings: Readonly<PancodeSettings>): SettingsCenterItem[] {
	const terminal = settings.interface;
	const watchdog = settings.safety.review;
	return [
		settingItem("interface.terminalProgress", String(terminal.terminalProgress), {}),
		settingItem("interface.outputDetail", terminal.outputDetail, {}),
		settingItem("interface.mode", terminal.mode, {}),
		settingItem("interface.frameRate", String(terminal.frameRate), {}),
		settingItem("interface.fullscreenScrollbar", terminal.fullscreenScrollbar, {}),
		settingItem("interface.smoothStreaming", terminal.smoothStreaming, {}),
		settingItem("interface.desktopNotifications", String(terminal.desktopNotifications), {}),
		settingItem("interface.home", terminal.home, {}),
		settingItem("safety.review.enabled", String(watchdog.enabled), {}),
		// An unset cadence renders its absence: the watchdog fires at turn end only. Submitting an empty value clears it.
		settingItem(
			"safety.review.cadenceToolCalls",
			watchdog.cadenceToolCalls === undefined ? "(turn end only)" : String(watchdog.cadenceToolCalls),
			{
				editValue: watchdog.cadenceToolCalls === undefined ? "" : String(watchdog.cadenceToolCalls),
			},
		),
	];
}

function finalizeSettingItems(
	items: SettingsCenterItem[],
	settings: Readonly<PancodeSettings>,
	live: () => Readonly<PancodeSettings>,
): SettingsCenterItem[] {
	for (const item of items) {
		const control = settingControl(item.configPath);
		if (control && item.presentationKind === "setting") {
			item.label = control.label;
			item.description = control.description;
		}
		if (
			control?.kind === "number" ||
			item.configPath === "fleet.concurrency" ||
			["chat.modelPicker.favorites", "interface.keybindings"].includes(item.id)
		) {
			if (control) {
				const replacement = commonControlItem(control, live);
				const value = getAtPath(settings, control.path);
				Object.assign(item, replacement, {
					id: item.id,
					section: item.section,
					currentValue: formatControlValue(value, control.path),
					editValue:
						value == null || hasRedactedControlCredentials(control.path, value)
							? ""
							: control.kind === "list"
								? (value as string[]).join(", ")
								: typeof value === "object"
									? JSON.stringify(value)
									: String(value),
				});
				// Object.assign keeps the hand row's old steps; left in place, Space previewed values Enter ignored.
				if (!replacement.values) delete item.values;
			}
		}
	}
	const listed = items.filter((item) => !settingsLeaf(item.configPath)?.flags?.includes("offMenu"));
	const paths = new Set(items.map((item) => item.configPath));
	return [
		...listed,
		...SETTING_CONTROLS.filter((control) => control.menu === true && !paths.has(control.path)).map((control) => {
			const item = commonControlItem(control, live);
			const value = getAtPath(settings, control.path);
			item.currentValue = formatControlValue(value, control.path);
			item.editValue =
				value == null || hasRedactedControlCredentials(control.path, value)
					? ""
					: control.kind === "list"
						? (value as string[]).join(", ")
						: typeof value === "object"
							? JSON.stringify(value)
							: String(value);
			return item;
		}),
	].map((item) => {
		const note = settingInactiveNote(item.configPath, settings, settingsRuntimeFacts());
		if (note) item.description += ` ${note}`;
		if (item.configPath === "safety.autonomy") item.description += ` ${yoloAcceptanceNote(settings)}`;
		return item;
	});
}

/** The acceptance records left the menu; the autonomy row still says what they hold and where. */
function yoloAcceptanceNote(settings: Readonly<PancodeSettings>): string {
	const yolo = settings.safety.yoloAccepted ? "accepted" : "not yet accepted";
	const unconfined = settings.safety.yoloUnconfinedAccepted ? "accepted" : "not accepted";
	return `YOLO is ${yolo}; unconfined YOLO is ${unconfined}.`;
}
