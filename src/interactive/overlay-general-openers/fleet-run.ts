// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { GLYPH } from "../../core/glyphs.js";
import { playbookTaskRefusal } from "../../domains/agents/playbook-task.js";
import { createFleetRunLauncher, type FleetRunLauncher } from "../../domains/dispatch/fleet-run-launcher.js";
import type { FleetRunPreview } from "../../domains/dispatch/index.js";
import {
	agentRoleFactsResolver,
	compileFleetRunPreview,
	fleetRouteResolver,
	sealGoneFleetRootJournal,
} from "../../domains/dispatch/index.js";
import type { FleetRunStartOptions } from "../../session-control/slash-command-types.js";
import { fleetRunBoardSurface, fleetRunNoticeKey } from "../fleet-run-surface.js";
import { openFleetRunApprovalOverlay } from "../overlays/fleet-run-approval.js";
import type { OverlayGeneralOpeners, OverlayGeneralOpenersDeps } from "./types.js";

function compileOverlayFleetPreview(
	deps: OverlayGeneralOpenersDeps,
	agents: NonNullable<OverlayGeneralOpenersDeps["agents"]>,
	workspaceRoot: string,
	name: string,
	vars: Readonly<Record<string, string>>,
	resume: string | undefined,
): ReturnType<typeof compileFleetRunPreview> {
	const roleFacts = agentRoleFactsResolver((id) => agents.getSpec(id));
	const budget = deps.getBudgetPreflight?.();
	return compileFleetRunPreview({
		workspaceRoot,
		name,
		vars,
		getAgentSpec: (agentId) => agents.getSpec(agentId),
		roleFacts,
		...(budget ? { budget } : {}),
		...(resume !== undefined ? { resume } : {}),
		resolveRoute: fleetRouteResolver(deps.dispatch.preview, roleFacts, undefined, deps.standingTurnConstraints?.()),
	});
}

function verifyAcceptedFleetRun(
	name: string,
	approved: FleetRunPreview,
	recompile: () => ReturnType<typeof compileFleetRunPreview>,
	notify: OverlayGeneralOpenersDeps["notify"],
): boolean {
	const current = recompile();
	if (!current.ok) {
		notify(
			"warning",
			`plan ${name}: changed since the card was opened and can no longer run (${current.diagnostics[0] ?? "validation failed"}). Nothing was started`,
			"fleet-run:changed",
		);
		return false;
	}
	if (current.preview.planHash !== approved.planHash) {
		notify(
			"warning",
			`plan ${name}: changed since the card was opened; review it again. Nothing was started`,
			"fleet-run:changed",
		);
		return false;
	}
	return true;
}

export function createFleetRunStarter(deps: OverlayGeneralOpenersDeps): {
	startFleetRun: OverlayGeneralOpeners["startFleetRun"];
	dispose: () => void;
} {
	/**
	 * `/fleet run <playbook>`: compile the plan, show it, and dispatch only what the
	 * operator accepted.
	 *
	 * Nothing is dispatched and nothing is written before the accept key. A
	 * contract that fails preflight opens the same overlay with its diagnostics
	 * and no accept action, so the only exit from a broken plan is to leave it.
	 */
	// The session's fleet runs, shared with the main agent's dispatch(playbook=...): one launcher, and every run, whoever
	// started it, reaches the board, the footer notices and the settled card. Launch returns at once so the session stays
	// usable, which made a running fleet easy to read as finished; here a second start is refused while any plan runs.
	const agentsForFleet = deps.agents;
	const fleetRuns =
		deps.fleetRuns ??
		(agentsForFleet
			? createFleetRunLauncher({
					dispatch: deps.dispatch,
					agents: { getSpec: (agentId) => agentsForFleet.getSpec(agentId) },
					workspaceRoot: () => deps.getSessionMeta()?.cwd ?? process.cwd(),
					...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
					...(deps.getDecisionBoard ? { getDecisionBoard: deps.getDecisionBoard } : {}),
					sessionId: () => deps.getSessionMeta()?.id ?? null,
				})
			: null);
	const stopWatch = fleetRuns?.watch(fleetRunBoardSurface(deps));

	// The run executes in the session's telemetry context through the launcher, so its root and steps bind the session.
	const dispatchFleetRun = (preview: FleetRunPreview, launcher: FleetRunLauncher): void => {
		const turnConstraints = deps.standingTurnConstraints?.();
		const launch = launcher.launch({
			preview,
			origin: "operator",
			...(turnConstraints !== undefined ? { turnConstraints } : {}),
		});
		if (launch.status === "refused")
			deps.notify("warning", `plan ${preview.name}: ${launch.reason}`, "fleet-run:refused");
	};

	const openApproval = (
		name: string,
		vars: Readonly<Record<string, string>>,
		options: FleetRunStartOptions = {},
	): void => {
		if (deps.transitions.state !== "closed") return;
		const inFlight = fleetRuns?.inFlight() ?? null;
		if (inFlight !== null) {
			deps.notify(
				"info",
				`plan ${inFlight.name} is still running; start another once it settles ${GLYPH.sep} /fleet`,
				fleetRunNoticeKey("in-flight", inFlight.rootId),
			);
			return;
		}
		// Refused, never queued: an approved plan describes the workspace as it
		// stands, and a turn still in flight is about to change it.
		const turn = deps.isTurnInFlight?.();
		if (turn) {
			deps.notify("warning", `${turn}; /fleet run is refused rather than queued`, "fleet-run:in-flight");
			return;
		}
		const agents = deps.agents;
		if (!agents || !fleetRuns) {
			deps.notify("error", "/fleet run needs the agents domain, which is not wired in this session", "fleet-run:agents");
			return;
		}
		const workspaceRoot = deps.getSessionMeta()?.cwd ?? process.cwd();
		const compile = () => compileOverlayFleetPreview(deps, agents, workspaceRoot, name, vars, options.resume);
		const result = compile();
		// The command line refuses a task its playbook has no {{task}} for in the same words.
		const taskRefusal = result.ok ? playbookTaskRefusal(result.preview.playbook, options.task) : null;

		deps.transitions.state = "fleet-run-approval";
		deps.transitions.handle = openFleetRunApprovalOverlay(deps.tui, {
			subject: !result.ok
				? { ok: false, name, diagnostics: result.diagnostics }
				: taskRefusal !== null
					? { ok: false, name, diagnostics: [taskRefusal] }
					: { ok: true, preview: result.preview },
			onAccept: () => {
				deps.closeOverlay();
				if (result.ok && taskRefusal === null && verifyAcceptedFleetRun(name, result.preview, compile, deps.notify))
					dispatchFleetRun(result.preview, fleetRuns);
			},
			onCancel: () => {
				deps.closeOverlay();
				deps.notify("info", `plan ${name}: canceled; nothing was started`, "fleet-run:cancelled");
			},
		});
		deps.requestRender();
	};
	const startFleetRun: OverlayGeneralOpeners["startFleetRun"] = (name, vars, options) => {
		if (options?.resume === undefined) openApproval(name, vars, options);
		else void sealGoneFleetRootJournal(options.resume).then(() => openApproval(name, vars, options));
	};
	return {
		startFleetRun,
		dispose: () => {
			stopWatch?.();
		},
	};
}
