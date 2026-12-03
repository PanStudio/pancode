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
import type { SandboxLaunchRecord } from "../../core/sandbox/launch-record.js";
import { parseSandboxLaunchRecord, recordSandboxLaunch } from "../../core/sandbox/launch-record.js";
import { type MainSandboxPolicy, serializeMainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { resourceLimitsFromSettings } from "../../core/sandbox/resource-limits.js";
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

interface PendingLaunchRecord {
	name: string;
	specPath: string;
	recordPath: string;
	telemetryCtx: TelemetryContext | undefined;
}

function parsePaneCommandRecord(
	raw: unknown,
): { summary: PanesCommandExitSummary; sandbox: SandboxLaunchRecord | null } | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.outcome !== "string") return null;
	const summary: PanesCommandExitSummary = {
		outcome: rec.outcome as PanesCommandExitSummary["outcome"],
		exitCode: typeof rec.exitCode === "number" ? rec.exitCode : null,
		...(typeof rec.detail === "string" ? { detail: rec.detail } : {}),
		...(typeof rec.tail === "string" ? { tail: rec.tail } : {}),
	};
	return { summary, sandbox: parseSandboxLaunchRecord(rec.sandbox) };
}

export function createCommandPaneOp(ctx: CommandPaneOpContext) {
	const pendingRecords = new Map<string, PendingLaunchRecord>();
	const exitedSummaries = new Map<string, PanesCommandExitSummary>();
	let unsubPaneGone: (() => void) | null = null;

	const collectLaunchRecord = (paneId: string): void => {
		const pending = pendingRecords.get(paneId);
		if (pending === undefined) return;
		pendingRecords.delete(paneId);
		if (pendingRecords.size === 0) {
			unsubPaneGone?.();
			unsubPaneGone = null;
		}
		try {
			rmSync(pending.specPath, { force: true });
		} catch {
			// Best-effort cleanup if the pane exited before `_run` removed the spec.
		}
		let raw: string;
		try {
			raw = readFileSync(pending.recordPath, "utf8");
		} catch {
			// An operator kill can fire onPaneGone before the runner writes its record; accept quietly.
			return;
		} finally {
			try {
				rmSync(pending.recordPath, { force: true });
			} catch {
				// Best-effort cleanup of companion launch record.
			}
		}
		try {
			const parsed = parsePaneCommandRecord(JSON.parse(raw));
			if (parsed !== null) {
				if (parsed.sandbox !== null) recordSandboxLaunch(parsed.sandbox, pending.telemetryCtx);
				exitedSummaries.set(pending.name.toLowerCase(), parsed.summary);
			}
		} catch {
			// Ignore malformed launch record files.
		}
	};

	const trackPendingRecord = (paneId: string, entry: PendingLaunchRecord): void => {
		pendingRecords.set(paneId, entry);
		if (unsubPaneGone === null) {
			unsubPaneGone = ctx.mux.onPaneGone?.((record) => collectLaunchRecord(record.ref.paneId)) ?? null;
		}
	};

	const pruneExitedSummaries = (): void => {
		const tracked = new Set<string>([
			...ctx.mux
				.exitedPanes()
				.filter((e) => e.kind === "command")
				.map((e) => e.name.toLowerCase()),
			...ctx.mux
				.list()
				.filter((r) => r.kind === "command")
				.map((r) => paneDisplayName(r).toLowerCase()),
		]);
		for (const key of exitedSummaries.keys()) {
			if (!tracked.has(key)) exitedSummaries.delete(key);
		}
	};

	const getExitedSummary = (name: string): PanesCommandExitSummary | undefined => {
		const key = name.trim().toLowerCase();
		for (const [paneId, pending] of pendingRecords) {
			if (pending.name.toLowerCase() === key && existsSync(pending.recordPath)) {
				collectLaunchRecord(paneId);
				break;
			}
		}
		pruneExitedSummaries();
		return exitedSummaries.get(key);
	};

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

		const dirs: PancodeDirs = { ...resolvePancodeDirs(), state: ctx.stateDir() };
		const runsDir = paneRunSpecsDir(dirs.state);
		makeDirectorySync(runsDir, 0o700);
		const id = randomUUID();
		const specPath = join(runsDir, `${id}.json`);
		const recordPath = join(runsDir, `${id}.record.json`);
		const capturedCtx = telemetryContext();

		safeResourceWrite(
			specPath,
			`${JSON.stringify({
				command: request.command,
				cwd: resolved.cwd,
				controlEnv: captureToolControlEnv(),
				shellSandbox: serializeMainSandboxPolicy(policy),
				...(resourceLimits !== undefined ? { resourceLimits } : {}),
			})}\n`,
			{ mode: 0o600 },
		);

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
			});
			if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${resolved.name}` };
			if ("refused" in ref) return { status: "refused", reason: ref.refused };
			opened = true;
			exitedSummaries.delete(resolved.name.toLowerCase());
			trackPendingRecord(ref.paneId, { name: resolved.name, specPath, recordPath, telemetryCtx: capturedCtx });
			if (!ctx.mux.list().some((pane) => pane.ref.paneId === ref.paneId)) {
				collectLaunchRecord(ref.paneId);
			}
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
			if (!opened) {
				try {
					rmSync(specPath, { force: true });
				} catch {
					// Best-effort cleanup of the unused spec file.
				}
			}
		}
	}

	return { openCommandPane, getExitedSummary, pruneExitedSummaries };
}
