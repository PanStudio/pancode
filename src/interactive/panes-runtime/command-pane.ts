// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Command-pane launcher for `createPanesRuntime`.
 *
 * Resolves sandbox containment through the session's registry policy seam (failing
 * closed when absent), pins session directories on argv and tool-control env into a
 * one-shot 0600 spec under `<state>/mux/runs`, and collects the detached runner's
 * companion `.record.json` into telemetry when the pane leaves.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { parseSandboxLaunchRecord, recordSandboxLaunch } from "../../core/sandbox/launch-record.js";
import { type MainSandboxPolicy, serializeMainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { resourceLimitsFromSettings } from "../../core/sandbox/resource-limits.js";
import type { TelemetryContext } from "../../core/telemetry/context.js";
import { telemetryContext } from "../../core/telemetry/hub.js";
import { captureToolControlEnv } from "../../core/tool-env-controls.js";
import { isRecord } from "../../core/type-guards.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import type {
	MuxContract,
	MuxOpenedPaneRef,
	MuxOpenUtilityPaneRequest,
	MuxPanePlacement,
} from "../../domains/panes/index.js";
import type { PanesCommandExitSummary, PanesOpenResult, PanesOperations } from "../../domains/panes/operations.js";
import { paneCommandRunnerArgv, paneRunSpecsDir } from "../../domains/panes/viewer-command.js";
import { checkOpenNames, paneDisplayName } from "./layout.js";

interface CommandPaneOpContext {
	mux: MuxContract;
	getSettings: () => Readonly<PancodeSettings>;
	getCwd: () => string;
	resolveCommandSandboxPolicy?: (
		workspace: string,
		options?: { readOnly?: boolean },
	) => MainSandboxPolicy | { refused: string };
	stateDir: () => string;
	unavailableReason: () => string;
	beginPendingOpen: (label: string) => string;
	endPendingOpen: (id: string) => void;
	openUtility: (
		request: Omit<MuxOpenUtilityPaneRequest, "onRefused">,
	) => Promise<MuxOpenedPaneRef | { refused: string } | null>;
}

function removeBestEffort(filePath: string): void {
	try {
		rmSync(filePath, { force: true });
	} catch {
		// Best-effort cleanup of transient command-pane spec or record files.
	}
}

export function createCommandPaneOp(ctx: CommandPaneOpContext) {
	const pendingRecords = new Map<
		string,
		{
			launchId: string;
			specPath: string;
			recordPath: string;
			telemetryCtx: TelemetryContext | undefined;
			/** Read once, possibly while the pane is still listed; filed by name only when the pane leaves. */
			exit?: PanesCommandExitSummary | undefined;
		}
	>();
	// By the name each command pane left under, its exit and its launch, the pane id it opened with, which a rename or a
	// move never changes: a renamed pane and a new one under its old name each keep their own exit, and a name opened
	// again replaces its last launch instead of piling up (u90).
	const exitedSummaries = new Map<string, { launchId: string; exit: PanesCommandExitSummary }>();
	let unsubPaneGone: (() => void) | null = null;
	let unsubPaneMoved: (() => void) | null = null;

	/**
	 * Reads a launch's exit once and keeps it on the launch. Only a pane that left files it by name, under `leftAs`: the
	 * name `exitedPanes` lists, which a rename may have changed since launch (u90).
	 */
	const collectLaunchRecord = (paneId: string, leftAs?: string): PanesCommandExitSummary | undefined => {
		const pending = pendingRecords.get(paneId);
		if (pending === undefined) return undefined;
		if (pending.exit === undefined) {
			removeBestEffort(pending.specPath);
			try {
				const parsed: unknown = JSON.parse(readFileSync(pending.recordPath, "utf8"));
				if (isRecord(parsed) && typeof parsed.outcome === "string") {
					const sandbox = parseSandboxLaunchRecord(parsed.sandbox);
					if (sandbox !== null) recordSandboxLaunch(sandbox, pending.telemetryCtx);
					pending.exit = {
						outcome: parsed.outcome as PanesCommandExitSummary["outcome"],
						exitCode: typeof parsed.exitCode === "number" ? parsed.exitCode : null,
						...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
						...(typeof parsed.tail === "string" ? { tail: parsed.tail } : {}),
					};
				}
			} catch {
				// Missing (operator kill before runner writes) or malformed launch record; accept quietly.
			} finally {
				removeBestEffort(pending.recordPath);
			}
		}
		if (leftAs === undefined) return pending.exit;
		if (pending.exit !== undefined) {
			exitedSummaries.set(leftAs.toLowerCase(), { launchId: pending.launchId, exit: pending.exit });
		}
		pendingRecords.delete(paneId);
		if (pendingRecords.size === 0) {
			unsubPaneGone?.();
			unsubPaneGone = null;
			unsubPaneMoved?.();
			unsubPaneMoved = null;
		}
		return pending.exit;
	};

	const pruneExitedSummaries = (): void => {
		const tracked = new Set<string>();
		for (const entry of ctx.mux.exitedPanes()) if (entry.kind === "command") tracked.add(entry.name.toLowerCase());
		for (const record of ctx.mux.list())
			if (record.kind === "command") tracked.add(paneDisplayName(record).toLowerCase());
		for (const key of exitedSummaries.keys()) if (!tracked.has(key)) exitedSummaries.delete(key);
	};

	const getExitedSummary = (name: string): PanesCommandExitSummary | undefined => {
		const key = name.trim().toLowerCase();
		// A listed pane answers from its own launch, matched by the name it is listed under now.
		const live = ctx.mux
			.list()
			.find((record) => record.kind === "command" && paneDisplayName(record).toLowerCase() === key);
		if (live !== undefined) {
			const pending = pendingRecords.get(live.ref.paneId);
			// With no record yet the command still runs, and a read would remove the spec its runner may not have read.
			const ended = pending !== undefined && (pending.exit !== undefined || existsSync(pending.recordPath));
			return ended ? collectLaunchRecord(live.ref.paneId) : undefined;
		}
		pruneExitedSummaries();
		return exitedSummaries.get(key)?.exit;
	};

	/** The launch a live command pane came from, by its current pane id. */
	const launchOf = (paneId: string): string | undefined => pendingRecords.get(paneId)?.launchId;

	/** How one launch's command ended; the gone listener collected it before any waiter hears the pane left. */
	const getLaunchExitSummary = (launchId: string): PanesCommandExitSummary | undefined =>
		[...exitedSummaries.values()].find((entry) => entry.launchId === launchId)?.exit;

	async function openCommandPane(
		request: Parameters<PanesOperations["open"]>[0] & { command: string },
		resolved: {
			cwd: string;
			name?: string;
			where?: MuxPanePlacement;
			tab?: string;
			share?: number;
		},
	): Promise<PanesOpenResult> {
		if (request.command.trim().length === 0) return { status: "refused", reason: "command cannot be empty" };
		if (request.once === true) return { status: "refused", reason: "once cannot be combined with command" };
		if (resolved.name === undefined) return { status: "refused", reason: "command panes require name" };
		if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
		const collision = await checkOpenNames(ctx.mux, resolved.name, resolved.tab);
		if (collision !== null) return { status: "refused", reason: collision };

		if (ctx.resolveCommandSandboxPolicy === undefined) {
			return {
				status: "refused",
				reason: "command panes require the OS sandbox, which is not configured for this session",
			};
		}
		// Always derive policy against the session workspace root so a subdirectory cwd cannot unmask root secrets.
		const policy = ctx.resolveCommandSandboxPolicy(
			ctx.getCwd(),
			request.readOnly === true ? { readOnly: true } : undefined,
		);
		if ("refused" in policy) return { status: "refused", reason: policy.refused };
		const resourceLimits = resourceLimitsFromSettings(ctx.getSettings().safety.resources.main);

		const dirs = { ...resolvePancodeDirs(), state: ctx.stateDir() };
		const runsDir = paneRunSpecsDir(dirs.state);
		makeDirectorySync(runsDir, 0o700);
		const id = randomUUID();
		const specPath = join(runsDir, `${id}.json`);
		const recordPath = join(runsDir, `${id}.record.json`);

		safeResourceWrite(
			specPath,
			`${JSON.stringify({
				command: request.command,
				cwd: resolved.cwd,
				controlEnv: captureToolControlEnv(),
				shellSandbox: serializeMainSandboxPolicy(policy),
				...(resourceLimits !== undefined ? { resourceLimits } : {}),
			})}\n`,
			{ mode: 0o600, durable: false },
		);

		const name = resolved.name;
		const pendingId = ctx.beginPendingOpen(resolved.name);
		let opened = false;
		try {
			const ref = await ctx.openUtility({
				argv: paneCommandRunnerArgv(specPath, { dirs }),
				cwd: resolved.cwd,
				label: resolved.name,
				name: resolved.name,
				title: resolved.name,
				kind: "command",
				...(resolved.where !== undefined ? { where: resolved.where } : {}),
				...(resolved.tab !== undefined ? { tab: resolved.tab } : {}),
				...(resolved.share !== undefined ? { share: resolved.share } : {}),
				// Before the pane is listed, so a wait that finds it already has its launch and exit collector (u90).
				onPublish: (published) => {
					exitedSummaries.delete(name.toLowerCase());
					pendingRecords.set(published.paneId, {
						launchId: published.paneId,
						specPath,
						recordPath,
						telemetryCtx: telemetryContext(),
					});
					unsubPaneGone ??=
						ctx.mux.onPaneGone?.((record) => collectLaunchRecord(record.ref.paneId, paneDisplayName(record))) ?? null;
					// A park, wake or tab move can give the pane a new id; its record follows, so its exit is still collected.
					unsubPaneMoved ??=
						ctx.mux.onPaneMoved?.((move) => {
							const moved = pendingRecords.get(move.previousPaneId);
							if (moved === undefined || move.previousPaneId === move.ref.paneId) return;
							pendingRecords.delete(move.previousPaneId);
							pendingRecords.set(move.ref.paneId, moved);
						}) ?? null;
				},
			});
			if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${resolved.name}` };
			if ("refused" in ref) return { status: "refused", reason: ref.refused };
			opened = true;
			const { tabId: _tabId, workspaceId: _workspaceId, ...placement } = ref;
			return {
				status: "opened",
				label: resolved.name,
				name: resolved.name,
				...(resolved.tab !== undefined ? { tab: resolved.tab } : {}),
				...(resolved.where !== undefined ? { where: resolved.where } : {}),
				...placement,
			};
		} finally {
			ctx.endPendingOpen(pendingId);
			if (!opened) removeBestEffort(specPath);
		}
	}

	return { openCommandPane, getExitedSummary, pruneExitedSummaries, launchOf, getLaunchExitSummary };
}
