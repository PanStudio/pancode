// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Command-pane launcher for `createPanesRuntime`.
 *
 * Derives sandbox containment and resource ceilings strictly from the live session's
 * settings and egress grants (never trusting request fields), pins the session's
 * directories and tool-control env into a one-shot 0600 spec under `<state>/mux/runs`,
 * and collects the detached runner's companion `.record.json` into telemetry when the
 * pane leaves.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { sandboxAvailability as probeSandboxAvailability } from "../../core/sandbox/availability.js";
import { egressGrants, installedEgressPresetPacks } from "../../core/sandbox/egress/policy.js";
import { mainSandboxEnvPolicy } from "../../core/sandbox/env-scrub.js";
import { homeReadList } from "../../core/sandbox/home-read-roots.js";
import { emitSandboxLaunchRecord, parseSandboxLaunchRecord } from "../../core/sandbox/launch-record.js";
import {
	type MainSandboxPolicy,
	mainSandboxPolicy,
	mainShellContained,
	serializeMainSandboxPolicy,
} from "../../core/sandbox/main-session.js";
import { resourceLimitsFromSettings } from "../../core/sandbox/resource-limits.js";
import type { ResourceLimits, SandboxAvailability } from "../../core/sandbox/types.js";
import type { TelemetryContext } from "../../core/telemetry/context.js";
import { telemetryContext } from "../../core/telemetry/hub.js";
import { captureToolControlEnv } from "../../core/tool-env-controls.js";
import { type PancodeDirs, resolvePancodeDirs } from "../../core/xdg.js";
import type {
	MuxContract,
	MuxOpenedPaneRef,
	MuxOpenUtilityPaneRequest,
	MuxPanePlacement,
} from "../../domains/panes/index.js";
import type { PanesOpenResult, PanesOperations } from "../../domains/panes/operations.js";
import {
	paneCommandRunnerArgv,
	paneRunSpecsDir,
	registerOwnedPaneRunSpec,
	unregisterOwnedPaneRunSpec,
} from "../../domains/panes/viewer-command.js";
import { checkOpenNames } from "./layout.js";

const EGRESS_DENY_HINT =
	"add it to safety.egress.main.presets or safety.egress.main.allow in Settings (Safety -> Sandbox), pancode configure --settings, or user settings.yaml";

const SESSION_DIR_ENV_PASSTHROUGH = ["TMPDIR", "PANCODE_HOME", "PANCODE_INTEROP_HOME"] as const;

export interface CommandPaneOpContext {
	mux: MuxContract;
	getSettings: () => Readonly<PancodeSettings>;
	getSessionEgressOrigins?: () => ReadonlyArray<string>;
	sandboxAvailability?: () => SandboxAvailability;
	stateDir: () => string;
	unavailableReason: () => string;
	beginPendingOpen: (label: string) => string;
	endPendingOpen: (id: string) => void;
	openUtility: (
		request: Omit<MuxOpenUtilityPaneRequest, "onRefused">,
	) => Promise<MuxOpenedPaneRef | { refused: string } | null>;
}

/** Strip mux-internal tab/workspace ids so an opened pane ref spreads straight into `PanesOpenResult`. */
const openedPlacement = ({ tabId: _tabId, workspaceId: _workspaceId, ...opened }: MuxOpenedPaneRef) => opened;

function deriveCommandContainment(
	settings: Readonly<PancodeSettings>,
	cwd: string,
	sessionOrigins: ReadonlyArray<string>,
	availability: SandboxAvailability,
): { shellSandbox?: MainSandboxPolicy; resourceLimits?: ResourceLimits } | { refused: string } {
	const resourceLimits = resourceLimitsFromSettings(settings.safety.resources.main);
	if (settings.safety.sandbox === "off") {
		return { ...(resourceLimits !== undefined ? { resourceLimits } : {}) };
	}
	if (!mainShellContained(settings.safety.sandbox, availability)) {
		return { refused: "command panes require the OS sandbox, which is not available on this host" };
	}
	const homeReads = homeReadList(settings.safety.homeReads, "main");
	const base = mainSandboxPolicy({
		workspace: cwd,
		scratchRoots: settings.safety.scratchRoots,
		env: mainSandboxEnvPolicy(settings),
		unixSockets: settings.safety.sandboxUnixSockets,
		...(homeReads !== undefined ? { homeReads } : {}),
	});
	const egressSettings = settings.safety.egress;
	let shellSandbox: MainSandboxPolicy;
	if (egressSettings.main.mode === "off") {
		shellSandbox = { ...base, network: false };
	} else if (egressSettings.main.mode === "proxied") {
		const presetPacks = installedEgressPresetPacks(cwd);
		shellSandbox = {
			...base,
			egress: {
				grants: egressGrants(egressSettings.main.allow, egressSettings.main.presets, sessionOrigins),
				denyHint: EGRESS_DENY_HINT,
				...(presetPacks !== undefined ? { presetPacks } : {}),
				...(egressSettings.upstreamProxy !== null ? { upstreamProxy: egressSettings.upstreamProxy } : {}),
			},
		};
	} else {
		shellSandbox = base;
	}
	return {
		shellSandbox,
		...(resourceLimits !== undefined ? { resourceLimits } : {}),
	};
}

function commandPaneEnv(
	dirs: Readonly<PancodeDirs>,
	controlEnv: Readonly<Record<string, string>>,
): Record<string, string> {
	const env: Record<string, string> = {
		PANCODE_CONFIG_DIR: dirs.config,
		PANCODE_DATA_DIR: dirs.data,
		PANCODE_STATE_DIR: dirs.state,
		PANCODE_CACHE_DIR: dirs.cache,
	};
	for (const key of SESSION_DIR_ENV_PASSTHROUGH) {
		const value = process.env[key];
		if (typeof value === "string" && value.length > 0) env[key] = value;
	}
	for (const [key, value] of Object.entries(controlEnv)) {
		if (!key.startsWith("HERDR_")) env[key] = value;
	}
	return env;
}

interface PendingLaunchRecord {
	specPath: string;
	recordPath: string;
	telemetryCtx: TelemetryContext | undefined;
}

export function createCommandPaneOp(ctx: CommandPaneOpContext) {
	const pendingRecords = new Map<string, PendingLaunchRecord>();
	let listeningPaneGone = false;

	const collectLaunchRecord = (paneId: string): void => {
		const pending = pendingRecords.get(paneId);
		if (pending === undefined) return;
		pendingRecords.delete(paneId);
		unregisterOwnedPaneRunSpec(pending.specPath);
		unregisterOwnedPaneRunSpec(pending.recordPath);
		try {
			rmSync(pending.specPath, { force: true });
		} catch {
			// Best-effort cleanup if the pane exited before `_run` removed the spec.
		}
		let raw: string;
		try {
			raw = readFileSync(pending.recordPath, "utf8");
		} catch {
			return;
		} finally {
			try {
				rmSync(pending.recordPath, { force: true });
			} catch {
				// Best-effort cleanup of companion launch record.
			}
		}
		try {
			const parsed = parseSandboxLaunchRecord(JSON.parse(raw));
			if (parsed !== null) emitSandboxLaunchRecord(parsed, pending.telemetryCtx);
		} catch {
			// Ignore malformed launch record files.
		}
	};

	const ensurePaneGoneListener = (): void => {
		if (listeningPaneGone) return;
		listeningPaneGone = true;
		ctx.mux.onPaneGone?.((record) => collectLaunchRecord(record.ref.paneId));
	};

	return async function openCommandPane(
		request: Parameters<PanesOperations["open"]>[0] & { command: string },
		resolved: {
			cwd: string;
			name?: string;
			where?: MuxPanePlacement;
			tab?: string;
			share?: number;
		},
	): Promise<PanesOpenResult> {
		if (request.command.trim().length === 0) {
			return { status: "refused", reason: "command cannot be empty" };
		}
		if (request.once === true) {
			return { status: "refused", reason: "once cannot be combined with command" };
		}
		if (resolved.name === undefined) {
			return { status: "refused", reason: "command panes require name" };
		}
		if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
		const collision = await checkOpenNames(ctx.mux, resolved.name, resolved.tab);
		if (collision !== null) return { status: "refused", reason: collision };

		const containment = deriveCommandContainment(
			ctx.getSettings(),
			resolved.cwd,
			ctx.getSessionEgressOrigins?.() ?? [],
			(ctx.sandboxAvailability ?? probeSandboxAvailability)(),
		);
		if ("refused" in containment) return { status: "refused", reason: containment.refused };

		const dirs: PancodeDirs = { ...resolvePancodeDirs(), state: ctx.stateDir() };
		const runsDir = paneRunSpecsDir(dirs.state);
		makeDirectorySync(runsDir, 0o700);
		const id = randomUUID();
		const specPath = join(runsDir, `${id}.json`);
		const recordPath = join(runsDir, `${id}.record.json`);
		const controlEnv = captureToolControlEnv();
		const capturedCtx = telemetryContext();

		safeResourceWrite(
			specPath,
			`${JSON.stringify({
				command: request.command,
				cwd: resolved.cwd,
				recordPath,
				...(Object.keys(controlEnv).length > 0 ? { controlEnv } : {}),
				...(containment.shellSandbox !== undefined
					? { shellSandbox: serializeMainSandboxPolicy(containment.shellSandbox) }
					: {}),
				...(containment.resourceLimits !== undefined ? { resourceLimits: containment.resourceLimits } : {}),
			})}\n`,
			{ mode: 0o600 },
		);
		registerOwnedPaneRunSpec(specPath);
		registerOwnedPaneRunSpec(recordPath);

		const pendingId = ctx.beginPendingOpen(resolved.name);
		let opened = false;
		ensurePaneGoneListener();
		try {
			const ref = await ctx.openUtility({
				argv: paneCommandRunnerArgv(specPath, { dirs }),
				cwd: resolved.cwd,
				env: commandPaneEnv(dirs, controlEnv),
				label: resolved.name,
				name: resolved.name,
				title: resolved.name,
				kind: "command",
				...(resolved.where !== undefined ? { where: resolved.where } : {}),
				...(resolved.tab !== undefined ? { tab: resolved.tab } : {}),
				...(resolved.share !== undefined ? { share: resolved.share } : {}),
			});
			if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${resolved.name}` };
			if ("refused" in ref) return { status: "refused", reason: ref.refused };
			opened = true;
			pendingRecords.set(ref.paneId, { specPath, recordPath, telemetryCtx: capturedCtx });
			if (!ctx.mux.list().some((pane) => pane.ref.paneId === ref.paneId)) {
				collectLaunchRecord(ref.paneId);
			}
			return {
				status: "opened",
				label: resolved.name,
				name: resolved.name,
				...(resolved.tab !== undefined ? { tab: resolved.tab } : {}),
				...(resolved.where !== undefined ? { where: resolved.where } : {}),
				...openedPlacement(ref),
			};
		} finally {
			ctx.endPendingOpen(pendingId);
			if (!opened) {
				unregisterOwnedPaneRunSpec(specPath);
				unregisterOwnedPaneRunSpec(recordPath);
				try {
					rmSync(specPath, { force: true });
				} catch {
					// Best-effort cleanup of the unused spec file.
				}
			}
		}
	};
}
