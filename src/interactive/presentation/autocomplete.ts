// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** The presentation's autocomplete stage: the composer's slash command and argument completion sources. */

import { existsSync } from "node:fs";
import { peekHarnessProfile } from "../../core/harness-profile.js";
import { targetWithDefaultModel } from "../../core/route-layers.js";
import { formatRouteTarget, parseRouteTable } from "../../core/routes.js";
import { formatRouteSetAutocompleteDescription } from "../../core/views/route-set-preview.js";
import { listPlaybooks } from "../../domains/agents/playbook.js";
import { isUserVisibleAgent } from "../../domains/agents/spec.js";
import { homeMapFolderCompletions } from "../../domains/context/index.js";
import { mcpPromptSlashRows } from "../../domains/hub/submit-expansion.js";
import { thinkingLevelDisplayWord } from "../../domains/providers/index.js";
import type { FileReferenceCompletionSource } from "../file-reference-completion.js";
import { createFileReferenceCompletionSource } from "../file-reference-completion.js";
import { resolveThinkingCapability } from "../interactive-slash-runtime.js";
import { mcpPromptArgumentSource, mcpReferenceSource } from "../mcp-completion.js";
import type {
	CompletionValue,
	createSlashCommandAutocompleteProvider,
	PromptCommandTemplate,
} from "../slash-autocomplete.js";
import { GLYPH } from "../theme/index.js";
import type { PresentationScope } from "./scope.js";

/** How long one prompt, skill, or playbook listing serves later keystrokes. */
const COMPLETION_CACHE_TTL_MS = 2_000;
const LIVE_RUN_STATUSES: ReadonlySet<string> = new Set(["enqueued", "running", "cancelling", "retrying"]);

function runAge(settledAtMs: number | undefined): string {
	if (settledAtMs === undefined) return "";
	const minutes = Math.max(0, Math.round((Date.now() - settledAtMs) / 60_000));
	if (minutes < 60) return ` ${GLYPH.sep} ${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? ` ${GLYPH.sep} ${hours}h ago` : ` ${GLYPH.sep} ${Math.round(hours / 24)}d ago`;
}

type AutocompleteProvider = ReturnType<typeof createSlashCommandAutocompleteProvider>;

export function createPresentationAutocomplete(scope: PresentationScope) {
	const { deps, factories, getCwd } = scope;
	const { dispatchBoardStore } = scope.panelsStage;
	const { notify } = scope.factsStage;
	const { editor } = scope.editorStage;
	let promptCompletions: { cwd: string; at: number; items: ReadonlyArray<PromptCommandTemplate> } | undefined;
	let skillCompletions: { cwd: string; at: number; items: CompletionValue[] } | undefined;
	let playbookCompletions: { cwd: string; at: number; items: CompletionValue[] } | undefined;
	let pathSource: { cwd: string; source: FileReferenceCompletionSource } | undefined;
	/** The removed workspace already announced, so the notice shows once and not per keystroke. */
	let goneCwd: string | undefined;
	const unsubscribePlugins =
		typeof deps.bus?.subscribe === "function"
			? deps.bus.subscribe("plugin.reloaded", () => {
					promptCompletions = undefined;
					skillCompletions = undefined;
				})
			: undefined;
	const settingKeys = (record: Readonly<Record<string, unknown>> | undefined, description: string): CompletionValue[] =>
		Object.keys(record ?? {}).map((key) => ({ id: key, value: key, label: key, description }));
	const runValues = (finishedOnly: boolean): CompletionValue[] =>
		dispatchBoardStore
			.rows()
			.filter((row) => !finishedOnly || !LIVE_RUN_STATUSES.has(row.status))
			.slice()
			.sort((a, b) => (b.settledAtMs ?? 0) - (a.settledAtMs ?? 0))
			.map((row) => ({
				id: row.runId,
				value: row.runId,
				label: row.runId,
				description: `${row.agentId} ${GLYPH.sep} ${row.status}${runAge(row.settledAtMs)}`,
			}));
	const autocomplete: AutocompleteProvider = factories.createAutocomplete({
		isTurnInFlight: () => deps.chat.turnPhase().kind !== "idle",
		commandCounts: () => peekHarnessProfile().profile.features,
		// Completion runs per keystroke and only names templates, so it reads the
		// committed plugin snapshot with the same short memo as skills and playbooks;
		// submitting one verifies its tree first.
		promptTemplates: () => {
			const cwd = getCwd();
			const now = Date.now();
			let templates: ReadonlyArray<PromptCommandTemplate>;
			if (promptCompletions?.cwd === cwd && now - promptCompletions.at < COMPLETION_CACHE_TTL_MS) {
				templates = promptCompletions.items;
			} else {
				if (goneCwd !== cwd && !existsSync(cwd)) {
					goneCwd = cwd;
					notify(
						"warning",
						`The workspace directory no longer exists, so completion lists built-in commands only; restart PanCode in an existing directory (${cwd}).`,
						"workspace:missing",
					);
				}
				templates = deps.resources?.promptsForDisplay(cwd).items ?? [];
				promptCompletions = { cwd, at: now, items: templates };
			}
			return deps.mcpSubmit ? [...templates, ...mcpPromptSlashRows(deps.mcpSubmit, templates)] : templates;
		},
		...(deps.mcpSubmit
			? {
					promptArguments: mcpPromptArgumentSource(deps.mcpSubmit),
					fileReferenceSource: mcpReferenceSource(
						deps.mcpSubmit,
						createFileReferenceCompletionSource({ basePath: process.cwd() }),
					),
				}
			: {}),
		...(deps.extensionCommands ? { extensionCommands: deps.extensionCommands } : {}),
		...(deps.commandHidden ? { hidden: deps.commandHidden } : {}),
		completionSources: {
			agents: async () => {
				const fleet = (deps.agents?.listSpecs() ?? []).filter(isUserVisibleAgent).map((agent) => ({
					id: agent.id,
					value: agent.id,
					label: agent.id,
					description: agent.description,
				}));
				// External agents follow, marked; a name a fleet agent already owns takes `acp:` to reach them.
				const taken = new Set(fleet.map((row) => row.id));
				const external = (deps.getSettings?.().integrations.externalAgents.entries ?? []).map((entry) => {
					const value = taken.has(entry.id) ? `acp:${entry.id}` : entry.id;
					return { id: value, value, label: value, description: `external ${GLYPH.sep} ${entry.command}` };
				});
				return [...fleet, ...external];
			},
			connections: async () =>
				deps.providers.list().map(({ connection, reason }) => ({
					id: connection.id,
					value: connection.id,
					label: connection.id,
					description: reason,
				})),
			models: async () =>
				deps.providers.list().flatMap(({ connection, discoveredModels, discoveredModelLabels }) =>
					[
						...new Set([
							...(connection.defaultModel ? [connection.defaultModel] : []),
							...(connection.wireModels ?? []),
							...discoveredModels,
						]),
					].map((model) => ({
						id: `${connection.id}/${model}`,
						value: model,
						label: discoveredModelLabels?.[model] ?? model,
						description: connection.id,
					})),
				),
			// Runs per keystroke while `/skill <name>` is typed. It only names skills, so
			// it skips the tree digest, and the short memo spares a large catalog a rescan
			// per key. A skill added or reloaded shows within COMPLETION_CACHE_TTL_MS.
			skills: async () => {
				const cwd = getCwd();
				const now = Date.now();
				if (skillCompletions?.cwd === cwd && now - skillCompletions.at < COMPLETION_CACHE_TTL_MS)
					return skillCompletions.items;
				const items = (deps.resources?.skillsForDisplay(cwd).items ?? []).map((skill) => ({
					id: skill.name,
					value: skill.name,
					label: skill.name,
					description: skill.description,
				}));
				skillCompletions = { cwd, at: now, items };
				return items;
			},
			tasks: async ({ subcommand }) =>
				(deps.userTasks?.snapshot() ?? [])
					.filter((task) =>
						subcommand === "hand"
							? task.status === "open" || task.status === "handed"
							: subcommand === "unblock"
								? task.status === "blocked"
								: subcommand === "reorder" ||
									task.status === "open" ||
									task.status === "handed" ||
									task.status === "picked" ||
									task.status === "blocked",
					)
					.map((task) => ({
						id: task.id,
						value: task.id,
						label: task.title,
						description: task.status,
					})),
			"thinking-levels": async () => {
				const settings = deps.getSettings?.();
				if (!settings) return [];
				const thinking = resolveThinkingCapability(deps.providers, settings);
				// What the route runs, not what the setting asked for: a level the model lacks resolves to another.
				const current = thinking?.effectiveLevel ?? "off";
				const levels = thinking?.supportedLevels ?? ["off"];
				return [...levels]
					.sort((a, b) => Number(b === current) - Number(a === current))
					.map((level) => ({
						id: level,
						value: level,
						label: level,
						description: `${thinkingLevelDisplayWord(thinking?.mechanism ?? null, level)}${level === current ? ` ${GLYPH.sep} current` : ""}`,
					}));
			},
			// Parses every playbook file, so it shares the skills memo's window.
			playbooks: async () => {
				const cwd = getCwd();
				const now = Date.now();
				if (playbookCompletions?.cwd === cwd && now - playbookCompletions.at < COMPLETION_CACHE_TTL_MS)
					return playbookCompletions.items;
				const items = listPlaybooks(cwd).map((listing) => ({
					id: listing.name,
					value: listing.name,
					label: listing.name,
					description: listing.playbook?.description ?? listing.error?.replace(/^playbook \S+: /u, "") ?? listing.source,
				}));
				playbookCompletions = { cwd, at: now, items };
				return items;
			},
			rosters: async () => settingKeys(deps.getSettings?.().fleet.rosters, "roster"),
			presets: async () => {
				const settings = deps.getSettings?.();
				if (!settings) return [];
				return Object.entries(settings.routeSets ?? {}).map(([name, set]) => ({
					id: name,
					value: name,
					label: name,
					description: formatRouteSetAutocompleteDescription(parseRouteTable(set), (target) =>
						formatRouteTarget(targetWithDefaultModel(settings, target)),
					),
				}));
			},
			"shareable-runs": async () => runValues(true),
			runs: async () => runValues(false),
			paths: async ({ prefix, signal }) => {
				const cwd = getCwd();
				if (pathSource?.cwd !== cwd) pathSource = { cwd, source: createFileReferenceCompletionSource({ basePath: cwd }) };
				const values = await pathSource.source({ query: prefix, signal });
				return values.map((value) => {
					const path = value.isDirectory ? `${value.path}/` : value.path;
					// The `@` list opens a directory in place; here a directory is just a value.
					const opens = ` ${GLYPH.sep} Tab/Enter opens`;
					const description = value.description.endsWith(opens)
						? value.description.slice(0, -opens.length)
						: value.description;
					return { id: value.id, value: path, label: path, description };
				});
			},
			folders: async ({ prefix }) => homeMapFolderCompletions(deps.getSettings?.().context.homeMap, prefix, getCwd()),
		},
	});
	editor.setAutocompleteProvider(autocomplete);
	return {
		dispose: () => {
			unsubscribePlugins?.();
		},
	};
}
