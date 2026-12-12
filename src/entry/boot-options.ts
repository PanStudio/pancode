// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Type-only boot contract kept outside the heavyweight orchestrator graph. */

import type { AcpHandshake } from "../acp/server-options.js";
import type { AcpJsonRpcPeerTransport } from "../acp/transport.js";
import type { HeadlessSamplingOverrides } from "../cli/modes/headless-run-types.js";
import type { ScriptedAnswers } from "../cli/run-answers.js";
import type { PancodeSettings } from "../core/config.js";
import type { CallRouteFlags } from "../core/route-layers.js";
import type { HeadlessCallerExitEvent } from "../core/session-control-machine.js";
import type { SettingsOrigin } from "../core/settings-layers.js";
import type { SessionToolLimits } from "../core/tool-limit-flags.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { AttachRole } from "../domains/attach/protocol.js";
import type { ThinkingLevel } from "../domains/providers/index.js";
import type { SessionVerifier } from "../domains/safety/finish-contract.js";
import type { HeadlessCompactionRequest } from "../domains/session/headless-compact.js";
import type { ImageContent } from "../engine/types.js";
import type { TerminalLease } from "../interactive/terminal-lease.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";

/**
 * The wall-clock limit `pancode run --timeout` arms before boot. The CLI owns
 * the timer; on expiry it starts the same coordinated shutdown a SIGTERM does,
 * with exit code 124. The headless turn reads it to seal a timed-out receipt
 * rather than a canceled one, and settles it once the turn has settled so a
 * late expiry cannot contradict a receipt already sealed.
 */
export interface HeadlessRunDeadline {
	readonly seconds: number;
	/** True once the limit elapsed and the deadline started the shutdown. */
	expired(): boolean;
	/** Disarm the timer; a run that settled on its own is no longer bounded. */
	settle(): void;
	/** Time left before the limit, so post-turn work never runs past `--timeout`. */
	remainingMs?(): number;
}

/** The session an interactive boot opens on: one id, the latest with a model turn, or the `/resume` picker. */
export type StartupResume =
	| { kind: "id"; id: string; fork?: boolean }
	| { kind: "latest"; fork?: boolean }
	| { kind: "picker" };

export type StartupAttach = "observe" | "approve" | "pair";

export interface BootOptions {
	apiKey?: string;
	noContextFiles?: boolean;
	noSkills?: boolean;
	/** Global `--no-mcp`: no MCP server starts, no MCP capability is offered, and dispatched workers get none. */
	noMcp?: boolean;
	skillPaths?: ReadonlyArray<string>;
	/** Internal Stage 0 terminal owner; never supplied by ACP/headless callers. */
	terminalLease?: TerminalLease;
	/** Strict effective settings snapshot shared by preflight, Stage 0, and hydration. */
	startupSettings?: Readonly<PancodeSettings>;
	/** Per-leaf layer origins matching `startupSettings`, handed straight to the config domain. */
	startupSettingsSources?: Record<string, SettingsOrigin>;
	/** Precomputed project-layer warning for `startupSettings`; `null` means none. */
	startupProjectWarning?: string | null;
	/** Emit `startupProjectWarning` during config domain start when preflight did not already print it. */
	emitStartupProjectWarning?: boolean;
	/** Set when the launch trust card ran: these notices replace the per-file trust notices (S-76). */
	trustCardNotices?: ReadonlyArray<string>;
	/** One-shot startup notice supplied by a desktop launcher (e.g. vanished recent folder fallback). */
	launcherNotice?: string;
	/** Global `--autonomy <level>`: a one-session override for the interactive app; settings.yaml is untouched. */
	autonomy?: AutonomyLevel;
	/**
	 * `--allow-tools`/`--delegate-tools` of the interactive session or `pancode acp`:
	 * every turn of the session runs under them, as `pancode run` runs its one task.
	 */
	toolLimits?: SessionToolLimits;
	/** Global `--session-file <path>` (absolute): the interactive session writes its exit record there. */
	sessionFile?: string;
	/** Global `--max-context-tokens <N>`: the interactive session's planning ceiling, carried like `run`'s flag. */
	maxContextTokens?: number;
	/**
	 * Global `--resume`/`--continue` of the interactive session. `pancode` resolves an id or prefix before
	 * boot, so the orchestrator receives the full id; `latest` with nothing to continue starts a fresh session.
	 */
	resume?: StartupResume;
	/**
	 * Directly hosted PanTerm pane workspace recovery state, set only after `workspace-target` succeeded.
	 * Absent when ineligible or when `workspace-target` failed/refused, so PanCode never binds over an unresolved target.
	 */
	pantermWorkspace?: {
		readonly paneId: string;
		readonly savedTarget: boolean;
		readonly savedSessionId?: string;
	};
	attach?: StartupAttach;
	/** Global `--route`/`--routes`/`--model`/`--thinking`: the interactive session's call-scope routes; settings.yaml is untouched. */
	route?: CallRouteFlags;
	headless?: {
		/** `run --systemone`: the one setting for this run, an engine name or `off`. */
		systemOne?: string;
		prompt: string;
		constraints?: TurnConstraints;
		images?: ReadonlyArray<ImageContent>;
		workingContextPaths?: ReadonlyArray<string>;
		mode?: "text" | "json";
		/** The sentence naming a route borrowed for this run only; a JSON run carries it as a notice frame. */
		routeNotice?: string;
		/** `run --route role=target`: repeatable call-scope route overrides. */
		routes?: Record<string, string>;
		/** `run --routes <set>`: the route set this run activates at call scope. */
		routeSet?: string;
		model?: string;
		thinking?: ThinkingLevel;
		autonomy?: AutonomyLevel;
		sampling?: HeadlessSamplingOverrides;
		noSkills?: boolean;
		skillPaths?: ReadonlyArray<string>;
		steerChannel?: string;
		/** `run --resume|--continue`; `fork` branches a new session from it and never writes it (`run --fork`). */
		resumeSession?: { kind: "id"; id: string; fork?: boolean } | { kind: "latest"; fork?: boolean };
		/**
		 * `session compact`: compact the resumed session once and end, sending no turn; `prompt` is unused. The
		 * session is named by `resumeSession`.
		 */
		compact?: HeadlessCompactionRequest;
		/** `run --name`: written as the run's session opens, whether created, resumed or forked. */
		sessionName?: string;
		/** `pancode run --fail-on-noop`: a no-op run exits 1 with outcome failed. */
		failOnNoop?: boolean;
		/** `pancode run --fail-on-verify`: a failed or timed-out `--verify` check exits 1 (`verify_failed`). */
		failOnVerify?: boolean;
		/** `pancode run --on-permission fail`: the first refused ask ends the run with exit 3. */
		onPermission?: "fail";
		/** `pancode run --output-schema`: the checked JSON Schema the final answer must validate against. */
		outputSchema?: Record<string, unknown>;
		/** `pancode run --max-cost-usd`: priced spend the run may add on top of what its session already spent. */
		maxCostUsd?: number;
		/** `pancode run --timeout`: the armed wall-clock limit for the whole run. */
		deadline?: HeadlessRunDeadline;
		/** `pancode run --verify`: the run's own acceptance checks and the limit for each. */
		verify?: { checks: ReadonlyArray<SessionVerifier>; timeoutMs: number };
		/**
		 * `pancode run --answers`: the author's scripted answers. With it the run
		 * registers ask_user and asks extension interviews, answered from the file.
		 */
		answers?: ScriptedAnswers;
		/** True only when booted in a detached host process whose lifetime is separated from the waiting CLI caller. */
		independentHost?: boolean;
		/** Optional authorized live attach ceiling for watched headless jobs; omitted means unwatched. */
		attachCeiling?: AttachRole;
		/** Fired at most once when the waiting headless caller settles or is rescued into interactive mode. */
		onCallerExit?: (event: HeadlessCallerExitEvent) => void;
	};
	acp?: {
		transport?: AcpJsonRpcPeerTransport;
		handshake?: AcpHandshake;
		/** Called once every handler is installed; with deferDispatchEngine it receives the engine load. */
		onReady?: (loadDispatchEngine?: () => Promise<void>) => void;
		/**
		 * Bind sessions before the dispatch engine loads (src/domains/dispatch/module.ts). The caller starts the load
		 * that onReady hands it once the binding request is answered, and holds every later request on it
		 * (src/acp/deferred-boot.ts).
		 */
		deferDispatchEngine?: boolean;
		permissionTimeoutMs?: number;
		/** `pancode acp --autonomy`: the most autonomy any hosted session runs at; it lowers settings, never raises them. */
		autonomyCeiling?: "default" | "yolo";
	};
}
