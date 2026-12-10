// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "./config.js";
import { agentsRoute, mainRoute, routeOf, targetWithDefaultModel } from "./route-layers.js";
import { explainRoute, type RouteResolution } from "./routes.js";
import { getAtPath } from "./session-routing.js";
import { resolveSharedSettingsArea, settingsAreaForPath } from "./settings-areas.js";
import { SETTING_CONTROLS } from "./settings-controls.js";
import { renderUsdLimit } from "./telemetry/render.js";

export const AUTONOMY_HELP = {
	default:
		"Edit the workspace and scratch roots, read anywhere outside secret paths, run recognized checks, and delegate routine work without repeated approval. Changes outside the workspace and scratch roots, uncontained unfamiliar commands and declared outward actions go to the safety judge, which runs or refuses them against your own messages; larger dispatch plans ask you. Safety rules still apply.",
	yolo:
		"Run without ordinary approval prompts, including unfamiliar commands and outward actions. Damage-control rules and hard path protections still apply.",
} as const;

function describeSettingsPosture(settings: Readonly<PancodeSettings>): string {
	const worker =
		settings.fleet.permissions.mode === "escalate"
			? "Workers ask you when a call needs approval; unanswered requests follow the configured timeout and fallback."
			: settings.fleet.permissions.mode === "main"
				? "Native local workers route ordinary asks to the main agent, which grants them at yolo and forwards them to you otherwise; operator rails always come to you, and a request nobody can answer is denied."
				: settings.fleet.permissions.mode === "fail"
					? "Workers stop their run when a call needs approval."
					: settings.fleet.permissions.mode === "judge"
						? "At autonomy default the safety judge reviews a native local worker's ordinary asks against your own messages; an allow runs the call, a block or no verdict denies it, and operator rails come to you when you are attended."
						: "Workers follow their allowed tool and safety policy; a call needing approval is denied and the worker can continue with allowed work.";
	const budget =
		settings.safety.limits.sessionCostUsd === 0
			? "Tracked spending has no session ceiling."
			: `Tracked session spending is capped at ${renderUsdLimit(settings.safety.limits.sessionCostUsd)}; unknown provider prices are not a guaranteed dollar limit.`;
	return `${AUTONOMY_HELP[settings.safety.autonomy]} ${worker} ${budget}`;
}

const SAFE_STRING_VALUES = new Set(["fleet.concurrency"]);

function summarizeResolution(settings: Readonly<PancodeSettings>, resolution: RouteResolution) {
	const first = resolution.targets[0];
	const target = first ? targetWithDefaultModel(settings, first) : null;
	const head = resolution.steps.find((step) => step.skipped === null);
	return {
		status: resolution.status,
		connection: target?.connection ?? null,
		model: target?.model ?? null,
		thinkingLevel: target?.thinkingLevel ?? null,
		source: head?.scope ?? null,
		explain: explainRoute(resolution),
	};
}

/** An allowlisted projection: never serialize connection entries, auth, URLs, external-agent commands, or arbitrary JSON. */
export function settingsAwareness(settings: Readonly<PancodeSettings>, query = "", offset = 0, limit = 12) {
	const area = resolveSharedSettingsArea(query);
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);

	const controls = SETTING_CONTROLS.map((control, index) => {
		const text = `${control.path} ${control.label} ${control.description}`.toLowerCase();
		const score = terms.filter((term) => text.includes(term)).length;
		return { control, index, score };
	})
		.filter(({ control, score }) => (area ? settingsAreaForPath(control.path) === area : terms.length === 0 || score > 0))
		.sort((a, b) => (area ? a.index - b.index : b.score - a.score || a.index - b.index))
		.map(({ control }) => control);

	const rows = controls.slice(offset, offset + limit).map((control) => {
		const disclose =
			control.kind === "number" ||
			control.kind === "boolean" ||
			Boolean(control.choices) ||
			SAFE_STRING_VALUES.has(control.path);
		return {
			path: control.path,
			label: control.label,
			description: control.description,
			...(disclose
				? { value: getAtPath(settings, control.path) ?? null }
				: { valueOmitted: "Free-form or structured value; inspect through the user settings UI." }),
			...(control.choices ? { choices: control.choices } : {}),
			tui: control.menu
				? `/settings ${settingsAreaForPath(control.path)}`
				: "no /settings row; Edit settings file in /settings advanced",
			cli: `pancode configure --section ${settingsAreaForPath(control.path)}`,
		};
	});
	const main = mainRoute(settings);
	const agents = agentsRoute(settings);
	return {
		scope: "effective settings for the running session; includes its overrides",
		routing: {
			main: summarizeResolution(settings, routeOf(settings, "main")),
			chat: {
				connection: main?.connection ?? null,
				model: main?.model ?? null,
				thinkingLevel: main?.thinkingLevel ?? null,
			},
			memory: summarizeResolution(settings, routeOf(settings, "memory")),
			compaction: summarizeResolution(settings, routeOf(settings, "compaction")),
			judge: summarizeResolution(settings, routeOf(settings, "judge")),
			triage: summarizeResolution(settings, routeOf(settings, "triage")),
			agents: summarizeResolution(settings, agents.resolution),
			fleetDefault: {
				connection: agents.target?.connection ?? null,
				model: agents.target?.model ?? null,
				thinkingLevel: agents.target?.thinkingLevel ?? null,
				hosts: [...agents.hosts],
			},
			routes: structuredClone(settings.routes),
			routeSets: structuredClone(settings.routeSets),
			connections: settings.connections.map((connection) => ({
				id: connection.id,
				runtime: connection.runtime,
				defaultModel: connection.defaultModel ?? null,
			})),
			note:
				"These are configured routes resolved narrowest scope first (call, session, thread, project.local, project, user, default), not backend health or a guarantee of a particular dispatch. context.memory.enabled: false turns proactive memory off.",
		},
		posture: describeSettingsPosture(settings),
		limits: {
			sessionCostUsd: settings.safety.limits.sessionCostUsd,
			chatToolCallsPerTurn: settings.safety.limits.chatToolCallsPerTurn,
			workerToolCallsPerRun: settings.fleet.limits.toolCallsPerRun,
			workerPermissionMode: settings.fleet.permissions.mode,
			concurrency: settings.fleet.concurrency,
		},
		note:
			"Answer current-configuration questions from this live snapshot; documentation describes behavior, not this session’s configured values. For zero search matches, retry this settings scope with a short key or no query instead of reading whole guides. These are configured ceilings, not remaining budgets. This read changes nothing. When the user explicitly asks to change PanCode settings or add a connection, discover configure_pancode through gateway, preview the exact change, then apply only through its operator approval card; where it cannot apply (headless, read-only, yolo) hand the operator the previewed diff and steps. Never edit settings files or run pancode configure, connections or auth commands with bash to bypass that approval, and never handle API keys: the operator stores them with pancode auth login. /settings supports session-only changes where available; configure saves global defaults.",
		rows,
		total: controls.length,
		nextOffset: offset + rows.length < controls.length ? offset + rows.length : null,
	};
}
