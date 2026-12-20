// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Herdr 0.9.5 (protocol 22) multiplexer adapter implementing the polling
 * `PantermClient` contract over Herdr's local JSON-RPC socket.
 *
 * Scoped strictly to the caller's pinned workspace (`wN`), preserving verbatim
 * Herdr IDs (`wN:tN`, `wN:pN`). Ownership tags live in `pane.report_metadata`
 * tokens (`pancode_tag`, `pancode_root_tab`) with a bounded lag cache keyed by
 * `(pane_id, terminal_id)`. New panes launch programs via private indexed env
 * variables and one fixed POSIX shell trampoline after verifying a ready sole
 * foreground POSIX shell via `pane.process_info`.
 */

import path from "node:path";
import type { OuterHerdrCoords } from "../../core/terminal-host.js";
import { asRecord } from "../../core/type-guards.js";
import {
	type MuxBoundClient,
	type MuxClient,
	type MuxSurface,
	muxFailure,
	muxUnsupported,
	validateLaunch,
	validateSendText,
	validateSplitRatio,
	validateTitle,
} from "../mux/common.js";
import type {
	PantermControlFailure,
	PantermControlResult,
	PantermOpenTabRequest,
	PantermPaneRect,
	PantermSplitRequest,
} from "../panterm/control-types.js";
import { HerdrRpcError, HerdrTransportError, herdrCall, isUnknownMethodError, wireParams } from "./rpc.js";

const HERDR_WORKSPACE_ID_RE = /^w\d+$/u;
const HERDR_TAB_ID_RE = /^w\d+:t\d+$/u;
const HERDR_PANE_ID_RE = /^w\d+:p\d+$/u;

const HERDR_METADATA_SOURCE = "pancode-mux";
const TOKEN_TAG = "pancode_tag";
const TOKEN_ROOT_TAB = "pancode_root_tab";
const MUX_ARG_PREFIX = "__PC_MUX_ARG_";

const PROBE_TIMEOUT_MS = 2_000;
const RPC_TIMEOUT_MS = 5_000;
const SHELL_READY_TIMEOUT_MS = 2_000;
const TRANSITION_TIMEOUT_MS = 2_000;
const METADATA_READBACK_TIMEOUT_MS = 600;
const POLL_INTERVAL_MS = 40;
const MAX_LAUNCH_ARGS = 128;
const PENDING_META_MAX = 64;
const PENDING_META_TTL_MS = 30_000;

const SUPPORTED_POSIX_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "dash", "zsh"]);

interface HerdrWorkspaceInfo {
	readonly workspaceId: string;
	readonly activeTabId: string;
}

interface HerdrTabInfo {
	readonly tabId: string;
	readonly workspaceId: string;
	readonly number: number;
	readonly label: string;
	readonly focused: boolean;
}

interface HerdrPaneInfo {
	readonly paneId: string;
	readonly terminalId: string;
	readonly workspaceId: string;
	readonly tabId: string;
	readonly focused: boolean;
	readonly label: string | undefined;
	readonly title: string;
	readonly cwd: string;
	readonly tokens: Readonly<Record<string, string>>;
}

interface HerdrLayoutPane {
	readonly paneId: string;
	readonly focused: boolean;
	readonly rect: PantermPaneRect;
}

interface HerdrTabLayout {
	readonly workspaceId: string;
	readonly tabId: string;
	readonly focusedPaneId: string;
	readonly panes: ReadonlyArray<HerdrLayoutPane>;
}

interface HerdrWorkspaceSnapshot {
	readonly workspace: HerdrWorkspaceInfo;
	readonly tabs: ReadonlyArray<HerdrTabInfo>;
	readonly panes: ReadonlyArray<HerdrPaneInfo>;
	readonly layouts: ReadonlyArray<HerdrTabLayout>;
}

interface HerdrForegroundProcess {
	readonly pid: number;
	readonly name: string;
	readonly argv0: string | null;
	readonly argv: ReadonlyArray<string> | null;
	readonly cmdline: string | null;
}

interface HerdrProcessInfo {
	readonly shellPid: number | null;
	readonly foreground: ReadonlyArray<HerdrForegroundProcess>;
}

interface PendingMetadata {
	readonly terminalId: string;
	readonly tag: string;
	readonly rootTabId?: string;
	readonly recordedAt: number;
}

function mapHerdrError(error: unknown, fallback: string): PantermControlFailure {
	if (error instanceof HerdrRpcError) {
		return muxFailure("refused", error.message);
	}
	if (error instanceof HerdrTransportError) {
		if (error.kind === "not-running") return muxFailure("not-running", error.message);
		if (error.kind === "timeout") return muxFailure("timeout", error.message);
		return muxFailure("failed", error.message);
	}
	return muxFailure("failed", error instanceof Error ? error.message : fallback);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseTokens(raw: unknown): Readonly<Record<string, string>> {
	const rec = asRecord(raw);
	if (rec === null) return {};
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(rec)) {
		if (typeof value === "string") out[key] = value;
	}
	return out;
}

function parsePaneInfo(raw: unknown): HerdrPaneInfo | null {
	const rec = asRecord(raw);
	if (rec === null) return null;
	const paneId = nonEmptyString(rec.pane_id);
	const terminalId = nonEmptyString(rec.terminal_id);
	const workspaceId = nonEmptyString(rec.workspace_id);
	const tabId = nonEmptyString(rec.tab_id);
	if (
		paneId === undefined ||
		terminalId === undefined ||
		workspaceId === undefined ||
		tabId === undefined ||
		!HERDR_PANE_ID_RE.test(paneId) ||
		!HERDR_WORKSPACE_ID_RE.test(workspaceId) ||
		!HERDR_TAB_ID_RE.test(tabId)
	) {
		return null;
	}
	const label = nonEmptyString(rec.label);
	const title =
		nonEmptyString(rec.terminal_title_stripped) ?? nonEmptyString(rec.terminal_title) ?? nonEmptyString(rec.title) ?? "";
	const cwd = nonEmptyString(rec.foreground_cwd) ?? nonEmptyString(rec.cwd) ?? "";
	return {
		paneId,
		terminalId,
		workspaceId,
		tabId,
		focused: rec.focused === true,
		label,
		title,
		cwd,
		tokens: parseTokens(rec.tokens),
	};
}

function parseTabInfo(raw: unknown): HerdrTabInfo | null {
	const rec = asRecord(raw);
	if (rec === null) return null;
	const tabId = nonEmptyString(rec.tab_id);
	const workspaceId = nonEmptyString(rec.workspace_id);
	if (
		tabId === undefined ||
		workspaceId === undefined ||
		!HERDR_TAB_ID_RE.test(tabId) ||
		!HERDR_WORKSPACE_ID_RE.test(workspaceId)
	) {
		return null;
	}
	return {
		tabId,
		workspaceId,
		number: typeof rec.number === "number" && Number.isFinite(rec.number) ? rec.number : 0,
		label: typeof rec.label === "string" ? rec.label : "",
		focused: rec.focused === true,
	};
}

function parseRect(raw: unknown): { x: number; y: number; width: number; height: number } | null {
	const rec = asRecord(raw);
	if (rec === null) return null;
	const { x, y, width, height } = rec;
	if (
		typeof x !== "number" ||
		typeof y !== "number" ||
		typeof width !== "number" ||
		typeof height !== "number" ||
		!Number.isFinite(x) ||
		!Number.isFinite(y) ||
		!Number.isFinite(width) ||
		!Number.isFinite(height)
	) {
		return null;
	}
	return { x, y, width, height };
}

function parseLayoutSnapshot(raw: unknown): HerdrTabLayout | null {
	const rec = asRecord(raw);
	if (rec === null) return null;
	const workspaceId = nonEmptyString(rec.workspace_id);
	const tabId = nonEmptyString(rec.tab_id);
	const focusedPaneId = typeof rec.focused_pane_id === "string" ? rec.focused_pane_id : "";
	const area = parseRect(rec.area);
	if (
		workspaceId === undefined ||
		tabId === undefined ||
		area === null ||
		!HERDR_WORKSPACE_ID_RE.test(workspaceId) ||
		!HERDR_TAB_ID_RE.test(tabId) ||
		!Array.isArray(rec.panes)
	) {
		return null;
	}
	const panes: HerdrLayoutPane[] = [];
	for (const entry of rec.panes) {
		const paneRec = asRecord(entry);
		const paneId = nonEmptyString(paneRec?.pane_id);
		const rect = parseRect(paneRec?.rect);
		if (paneRec === null || paneId === undefined || rect === null || !HERDR_PANE_ID_RE.test(paneId)) continue;
		panes.push({
			paneId,
			focused: paneRec.focused === true,
			rect: {
				paneId,
				x: Math.max(0, Math.round(rect.x - area.x)),
				y: Math.max(0, Math.round(rect.y - area.y)),
				width: Math.max(0, Math.round(rect.width)),
				height: Math.max(0, Math.round(rect.height)),
			},
		});
	}
	return { workspaceId, tabId, focusedPaneId, panes };
}

function parseWorkspaceSnapshot(
	result: Record<string, unknown>,
	workspaceId: string,
): { readonly ok: true; readonly snapshot: HerdrWorkspaceSnapshot } | PantermControlFailure {
	if (result.type !== undefined && result.type !== "session_snapshot") {
		return muxFailure("failed", `unexpected herdr session.snapshot result type '${String(result.type)}'`);
	}
	const snap = asRecord(result.snapshot);
	if (
		snap === null ||
		!Array.isArray(snap.workspaces) ||
		!Array.isArray(snap.tabs) ||
		!Array.isArray(snap.panes) ||
		!Array.isArray(snap.layouts)
	) {
		return muxFailure("failed", "malformed herdr session.snapshot reply");
	}
	let workspace: HerdrWorkspaceInfo | null = null;
	for (const rawWs of snap.workspaces) {
		const rec = asRecord(rawWs);
		if (rec?.workspace_id !== workspaceId) continue;
		const activeTabId = typeof rec.active_tab_id === "string" ? rec.active_tab_id : "";
		workspace = { workspaceId, activeTabId };
		break;
	}
	if (workspace === null) {
		return muxFailure("not-running", `herdr workspace ${workspaceId} is no longer open`);
	}

	const seenTabs = new Set<string>();
	const tabs: HerdrTabInfo[] = [];
	for (const rawTab of snap.tabs) {
		const tab = parseTabInfo(rawTab);
		if (tab === null || tab.workspaceId !== workspaceId) continue;
		if (seenTabs.has(tab.tabId)) return muxFailure("failed", `duplicate herdr tab id '${tab.tabId}' in snapshot`);
		seenTabs.add(tab.tabId);
		tabs.push(tab);
	}
	tabs.sort((a, b) => a.number - b.number);

	const seenPanes = new Set<string>();
	const panes: HerdrPaneInfo[] = [];
	for (const rawPane of snap.panes) {
		const pane = parsePaneInfo(rawPane);
		if (pane === null || pane.workspaceId !== workspaceId) continue;
		if (seenPanes.has(pane.paneId)) return muxFailure("failed", `duplicate herdr pane id '${pane.paneId}' in snapshot`);
		seenPanes.add(pane.paneId);
		panes.push(pane);
	}

	const layouts: HerdrTabLayout[] = [];
	for (const rawLayout of snap.layouts) {
		const layout = parseLayoutSnapshot(rawLayout);
		if (layout !== null && layout.workspaceId === workspaceId) layouts.push(layout);
	}
	return { ok: true, snapshot: { workspace, tabs, panes, layouts } };
}

function parseProcessInfo(result: Record<string, unknown>): HerdrProcessInfo | null {
	if (result.type !== undefined && result.type !== "pane_process_info") return null;
	const info = asRecord(result.process_info);
	if (info === null) return null;
	const shellPid =
		typeof info.shell_pid === "number" && Number.isInteger(info.shell_pid) && info.shell_pid > 0 ? info.shell_pid : null;
	const foreground: HerdrForegroundProcess[] = [];
	if (Array.isArray(info.foreground_processes)) {
		for (const item of info.foreground_processes) {
			const rec = asRecord(item);
			if (rec === null || typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0) continue;
			const name = typeof rec.name === "string" ? rec.name : "";
			const argv0 = typeof rec.argv0 === "string" ? rec.argv0 : null;
			const cmdline = typeof rec.cmdline === "string" ? rec.cmdline : null;
			const argv = Array.isArray(rec.argv) && rec.argv.every((arg) => typeof arg === "string") ? [...rec.argv] : null;
			foreground.push({ pid: rec.pid, name, argv0, argv, cmdline });
		}
	}
	return { shellPid, foreground };
}

function normalizedShellName(proc: HerdrForegroundProcess): string {
	const raw = (proc.argv0 ?? proc.name).replace(/^-/u, "").trim();
	const base = raw.length > 0 ? path.basename(raw) : path.basename(proc.name.replace(/^-/u, "").trim());
	return base.toLowerCase();
}

function isSupportedPosixShell(proc: HerdrForegroundProcess): boolean {
	return SUPPORTED_POSIX_SHELLS.has(normalizedShellName(proc));
}

function sameArgv(a: ReadonlyArray<string> | null, b: ReadonlyArray<string> | null): boolean {
	if (a === null || b === null) return a === b;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function buildPosixTrampoline(argc: number): string {
	const vars = Array.from({ length: argc }, (_, index) => `${MUX_ARG_PREFIX}${index}`);
	const refs = vars.map((name) => `"$${name}"`).join(" ");
	const unsets = vars.join(" ");
	return ` set -- ${refs}; unset ${unsets}; exec "$@"`;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

type HerdrRpcFn = (
	method: string,
	params: Record<string, unknown>,
	timeoutMs?: number,
) => Promise<Record<string, unknown>>;

type HerdrSnapshotResult = { readonly ok: true; readonly snapshot: HerdrWorkspaceSnapshot } | PantermControlFailure;

type HerdrReadyShellResult =
	| { readonly ok: true; readonly shellPid: number; readonly initial: HerdrForegroundProcess }
	| PantermControlFailure;

type HerdrLaunchEnvResult = { readonly ok: true; readonly env: Record<string, string> } | PantermControlFailure;
type HerdrLayoutResult = PantermControlResult<{ panes: ReadonlyArray<PantermPaneRect> }>;
type HerdrOpenResult = PantermControlResult<{ tabId: string; paneId: string }>;
type HerdrSplitResult = PantermControlResult<{ paneId: string }>;

interface HerdrClientContext {
	readonly platform: NodeJS.Platform;
	readonly workspaceId: string;
	readonly selfPaneId: string;
	readonly pendingMeta: Map<string, PendingMetadata>;
	readonly rpc: HerdrRpcFn;
}

interface HerdrPaneLaunchParams {
	readonly paneId: string;
	readonly terminalId: string;
	readonly argc: number;
	readonly tag: string | undefined;
	readonly rootTabId: string | undefined;
}

function recordPendingMeta(pendingMeta: Map<string, PendingMetadata>, paneId: string, entry: PendingMetadata): void {
	if (pendingMeta.size >= PENDING_META_MAX && !pendingMeta.has(paneId)) {
		const oldestKey = pendingMeta.keys().next().value;
		if (oldestKey !== undefined) pendingMeta.delete(oldestKey);
	}
	pendingMeta.set(paneId, entry);
}

async function fetchWorkspaceSnapshot(ctx: HerdrClientContext): Promise<HerdrSnapshotResult> {
	try {
		const result = await ctx.rpc("session.snapshot", {});
		return parseWorkspaceSnapshot(result, ctx.workspaceId);
	} catch (error) {
		return mapHerdrError(error, "herdr session.snapshot failed");
	}
}

async function closeCreatedPane(ctx: HerdrClientContext, paneId: string): Promise<void> {
	ctx.pendingMeta.delete(paneId);
	try {
		await ctx.rpc("pane.close", { pane_id: paneId });
	} catch {
		// Best-effort rollback of the newly created pane only.
	}
}

async function reportAndConfirmMetadata(
	ctx: HerdrClientContext,
	paneId: string,
	terminalId: string,
	tag: string,
	rootTabId?: string,
): Promise<PantermControlResult> {
	const tokens: Record<string, string> = {
		[TOKEN_TAG]: tag,
		...(rootTabId !== undefined ? { [TOKEN_ROOT_TAB]: rootTabId } : {}),
	};
	try {
		await ctx.rpc("pane.report_metadata", { pane_id: paneId, source: HERDR_METADATA_SOURCE, tokens });
	} catch (error) {
		return mapHerdrError(error, "herdr pane.report_metadata failed");
	}
	recordPendingMeta(ctx.pendingMeta, paneId, {
		terminalId,
		tag,
		...(rootTabId !== undefined ? { rootTabId } : {}),
		recordedAt: Date.now(),
	});
	const deadline = Date.now() + METADATA_READBACK_TIMEOUT_MS;
	while (Date.now() <= deadline) {
		try {
			const got = await ctx.rpc("pane.get", { pane_id: paneId });
			const pane = parsePaneInfo(got.pane);
			if (pane !== null && pane.terminalId === terminalId) {
				const tagMatches = pane.tokens[TOKEN_TAG] === tag;
				const rootMatches = rootTabId === undefined || pane.tokens[TOKEN_ROOT_TAB] === rootTabId;
				if (tagMatches && rootMatches) {
					ctx.pendingMeta.delete(paneId);
					return { ok: true };
				}
			}
		} catch (error) {
			if (isUnknownMethodError(error)) {
				return { ok: true };
			}
			return mapHerdrError(error, "herdr pane.get failed while confirming tag");
		}
		await delay(POLL_INTERVAL_MS);
	}
	return muxFailure("failed", "herdr accepted pane.report_metadata but did not confirm durable tag readback");
}

async function waitForReadyShell(ctx: HerdrClientContext, paneId: string): Promise<HerdrReadyShellResult> {
	const deadline = Date.now() + SHELL_READY_TIMEOUT_MS;
	let lastReason = "pane shell did not become ready";
	while (Date.now() <= deadline) {
		let procResult: Record<string, unknown>;
		try {
			procResult = await ctx.rpc("pane.process_info", { pane_id: paneId });
		} catch (error) {
			return mapHerdrError(error, "herdr pane.process_info failed");
		}
		const info = parseProcessInfo(procResult);
		if (info !== null && info.shellPid !== null) {
			const sole = info.foreground.length === 1 ? info.foreground[0] : undefined;
			if (sole !== undefined && sole.pid === info.shellPid) {
				if (!isSupportedPosixShell(sole)) {
					return muxFailure(
						"refused",
						`herdr pane runs unsupported shell '${normalizedShellName(sole)}'; POSIX sh/bash/dash/zsh is required`,
					);
				}
				return { ok: true, shellPid: info.shellPid, initial: sole };
			}
			lastReason =
				info.foreground.length === 0
					? "pane has no foreground shell process yet"
					: `pane foreground is busy (${info.foreground.map((proc) => proc.name).join(", ")})`;
		}
		await delay(POLL_INTERVAL_MS);
	}
	return muxFailure("timeout", `herdr ${lastReason} before launch`);
}

async function waitForProcessTransition(
	ctx: HerdrClientContext,
	paneId: string,
	shellPid: number,
	initial: HerdrForegroundProcess,
	sendTimedOut: boolean,
): Promise<PantermControlResult> {
	const initialShell = normalizedShellName(initial);
	const deadline = Date.now() + TRANSITION_TIMEOUT_MS;
	while (Date.now() <= deadline) {
		try {
			const procResult = await ctx.rpc("pane.process_info", { pane_id: paneId });
			const info = parseProcessInfo(procResult);
			if (info !== null && info.foreground.length > 0) {
				const hasChild = info.foreground.some((proc) => proc.pid !== shellPid);
				if (hasChild) return { ok: true };
				const lead = info.foreground[0];
				if (lead !== undefined) {
					const nameChanged = normalizedShellName(lead) !== initialShell;
					const argvChanged = lead.argv !== null && !sameArgv(lead.argv, initial.argv);
					const cmdlineChanged = lead.cmdline !== null && lead.cmdline.length > 0 && lead.cmdline !== initial.cmdline;
					if (nameChanged || argvChanged || cmdlineChanged) return { ok: true };
				}
			}
		} catch (error) {
			// If the pane closed after a confirmed send_input, the launched command may have exited quickly;
			// let TerminalHost's post-open relist report that cleanly rather than double-sending.
			if (error instanceof HerdrRpcError && !sendTimedOut) return { ok: true };
			return mapHerdrError(error, "herdr pane.process_info failed while verifying launch");
		}
		await delay(POLL_INTERVAL_MS);
	}
	return muxFailure("failed", "herdr pane did not transition from shell to launched program");
}

async function launchInNewPane(ctx: HerdrClientContext, spec: HerdrPaneLaunchParams): Promise<PantermControlResult> {
	const { paneId, terminalId, argc, tag, rootTabId } = spec;
	if (tag !== undefined) {
		const tagged = await reportAndConfirmMetadata(ctx, paneId, terminalId, tag, rootTabId);
		if (!tagged.ok) {
			await closeCreatedPane(ctx, paneId);
			return tagged;
		}
	}
	const ready = await waitForReadyShell(ctx, paneId);
	if (!ready.ok) {
		await closeCreatedPane(ctx, paneId);
		return ready;
	}
	const trampoline = buildPosixTrampoline(argc);
	let sendTimedOut = false;
	try {
		await ctx.rpc("pane.send_input", { pane_id: paneId, text: trampoline, keys: ["Enter"] });
	} catch (error) {
		const mapped = mapHerdrError(error, "herdr pane.send_input failed");
		if (mapped.kind === "timeout") {
			// Ambiguous timeout: inspect process transition instead of resending.
			sendTimedOut = true;
		} else {
			await closeCreatedPane(ctx, paneId);
			return mapped;
		}
	}
	const transitioned = await waitForProcessTransition(ctx, paneId, ready.shellPid, ready.initial, sendTimedOut);
	if (!transitioned.ok) {
		await closeCreatedPane(ctx, paneId);
		return transitioned;
	}
	return { ok: true };
}

function buildLaunchEnv(
	publicEnv: ReadonlyArray<readonly [string, string]>,
	sensitiveEnv: ReadonlyArray<readonly [string, string]>,
	argv: ReadonlyArray<string>,
): HerdrLaunchEnvResult {
	if (argv.length > MAX_LAUNCH_ARGS) {
		return muxFailure("refused", `launch vector exceeds ${MAX_LAUNCH_ARGS} arguments`);
	}
	const envMap: Record<string, string> = {};
	for (const [key, value] of publicEnv) envMap[key] = value;
	for (const [key, value] of sensitiveEnv) envMap[key] = value;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === undefined) continue;
		envMap[`${MUX_ARG_PREFIX}${i}`] = arg;
	}
	return { ok: true, env: envMap };
}

function projectHerdrSurfaces(
	snapshot: HerdrWorkspaceSnapshot,
	pendingMeta: Map<string, PendingMetadata>,
): ReadonlyArray<MuxSurface> {
	const { workspace, tabs, panes, layouts } = snapshot;
	const now = Date.now();
	const paneById = new Map(panes.map((pane) => [pane.paneId, pane]));
	const focusedPaneByTab = new Map(layouts.map((layout) => [layout.tabId, layout.focusedPaneId]));

	// Reconcile and expire pending metadata lag cache.
	for (const [paneId, pending] of [...pendingMeta.entries()]) {
		const live = paneById.get(paneId);
		if (live === undefined || live.terminalId !== pending.terminalId || now - pending.recordedAt > PENDING_META_TTL_MS) {
			pendingMeta.delete(paneId);
			continue;
		}
		if (nonEmptyString(live.tokens[TOKEN_TAG]) !== undefined) {
			pendingMeta.delete(paneId);
		}
	}

	const effectiveTag = new Map<string, { readonly tag: string; readonly rootTabId?: string }>();
	for (const pane of panes) {
		const tokenTag = nonEmptyString(pane.tokens[TOKEN_TAG]);
		const tokenRootTab = nonEmptyString(pane.tokens[TOKEN_ROOT_TAB]);
		if (tokenTag !== undefined) {
			effectiveTag.set(pane.paneId, {
				tag: tokenTag,
				...(tokenRootTab !== undefined ? { rootTabId: tokenRootTab } : {}),
			});
			continue;
		}
		const pending = pendingMeta.get(pane.paneId);
		if (pending !== undefined && pending.terminalId === pane.terminalId) {
			effectiveTag.set(pane.paneId, {
				tag: pending.tag,
				...(pending.rootTabId !== undefined ? { rootTabId: pending.rootTabId } : {}),
			});
		}
	}

	const panesByTab = new Map<string, HerdrPaneInfo[]>();
	for (const pane of panes) {
		const list = panesByTab.get(pane.tabId);
		if (list) list.push(pane);
		else panesByTab.set(pane.tabId, [pane]);
	}

	const surfaces: MuxSurface[] = [];
	for (const tab of tabs) {
		const tabPanes = panesByTab.get(tab.tabId) ?? [];
		const rootTags = new Set<string>();
		for (const pane of tabPanes) {
			const meta = effectiveTag.get(pane.paneId);
			if (meta !== undefined && meta.rootTabId === tab.tabId) rootTags.add(meta.tag);
		}
		const tabTag = rootTags.size === 1 ? [...rootTags][0] : undefined;
		const tabFocused = workspace.activeTabId.length > 0 ? tab.tabId === workspace.activeTabId : tab.focused;
		surfaces.push({
			id: tab.tabId,
			kind: "tab",
			tabId: tab.tabId,
			title: tab.label,
			cwd: "",
			pid: null,
			focused: tabFocused,
			...(tabTag !== undefined ? { tag: tabTag } : {}),
		});

		const layoutFocused = focusedPaneByTab.get(tab.tabId);
		for (const pane of tabPanes) {
			const meta = effectiveTag.get(pane.paneId);
			const paneFocused =
				layoutFocused !== undefined && layoutFocused.length > 0 ? pane.paneId === layoutFocused : pane.focused;
			surfaces.push({
				id: pane.paneId,
				kind: "pane",
				tabId: pane.tabId,
				title: pane.title,
				cwd: pane.cwd,
				pid: null,
				focused: paneFocused,
				...(meta !== undefined ? { tag: meta.tag } : {}),
				...(pane.label !== undefined ? { label: pane.label } : {}),
			});
		}
	}
	return surfaces;
}

async function herdrLayout(ctx: HerdrClientContext): Promise<HerdrLayoutResult> {
	const snapRes = await fetchWorkspaceSnapshot(ctx);
	if (!snapRes.ok) return snapRes;
	const { tabs, panes, layouts } = snapRes.snapshot;
	const rects: PantermPaneRect[] = [];
	const coveredTabs = new Set<string>();
	for (const layout of layouts) {
		coveredTabs.add(layout.tabId);
		for (const pane of layout.panes) rects.push(pane.rect);
	}
	for (const tab of tabs) {
		if (coveredTabs.has(tab.tabId)) continue;
		const samplePane = panes.find((pane) => pane.tabId === tab.tabId);
		if (samplePane === undefined) continue;
		try {
			const res = await ctx.rpc("pane.layout", { pane_id: samplePane.paneId });
			const parsed = parseLayoutSnapshot(res.layout);
			if (parsed !== null && parsed.workspaceId === ctx.workspaceId) {
				for (const pane of parsed.panes) rects.push(pane.rect);
			}
		} catch {
			// Partial layout fallback is best-effort.
		}
	}
	return { ok: true, panes: rects };
}

async function herdrOpenTab(ctx: HerdrClientContext, request: PantermOpenTabRequest): Promise<HerdrOpenResult> {
	if (request.hidden === true) return muxUnsupported("herdr", "hidden tabs");
	if (ctx.platform === "win32") {
		return muxFailure("refused", "launching programs in herdr panes is not supported on Windows");
	}
	const validated = validateLaunch(request);
	if (!validated.ok) return validated;
	const { launch } = validated;
	let tabLabel = "";
	if (request.title !== undefined && request.title.length > 0) {
		const checkedTitle = validateTitle(request.title);
		if (!checkedTitle.ok) return checkedTitle;
		tabLabel = checkedTitle.text;
	}
	const argv = [launch.program, ...launch.args];
	const envBuilt = buildLaunchEnv(launch.publicEnv, launch.sensitiveEnv, argv);
	if (!envBuilt.ok) return envBuilt;

	const before = await fetchWorkspaceSnapshot(ctx);
	if (!before.ok) return before;
	const existingPaneIds = new Set(before.snapshot.panes.map((pane) => pane.paneId));

	let created: Record<string, unknown>;
	try {
		created = await ctx.rpc("tab.create", {
			workspace_id: ctx.workspaceId,
			...(launch.cwd.length > 0 ? { cwd: launch.cwd } : {}),
			env: envBuilt.env,
			focus: false,
			...(tabLabel.length > 0 ? { label: tabLabel } : {}),
		});
	} catch (error) {
		return mapHerdrError(error, "herdr tab.create failed");
	}
	if (created.type !== undefined && created.type !== "tab_created") {
		return muxFailure("failed", `unexpected herdr tab.create result type '${String(created.type)}'`);
	}
	const newTab = parseTabInfo(created.tab);
	const rootPane = parsePaneInfo(created.root_pane);
	if (
		newTab === null ||
		rootPane === null ||
		newTab.workspaceId !== ctx.workspaceId ||
		rootPane.workspaceId !== ctx.workspaceId ||
		rootPane.tabId !== newTab.tabId ||
		existingPaneIds.has(rootPane.paneId) ||
		rootPane.paneId === ctx.selfPaneId
	) {
		return muxFailure("failed", "herdr tab.create returned an invalid or non-unique tab/pane");
	}

	const started = await launchInNewPane(ctx, {
		paneId: rootPane.paneId,
		terminalId: rootPane.terminalId,
		argc: argv.length,
		tag: launch.tag,
		rootTabId: newTab.tabId,
	});
	if (!started.ok) return started;
	return { ok: true, tabId: newTab.tabId, paneId: rootPane.paneId };
}

async function herdrSplitPane(ctx: HerdrClientContext, request: PantermSplitRequest): Promise<HerdrSplitResult> {
	if (ctx.platform === "win32") {
		return muxFailure("refused", "launching programs in herdr panes is not supported on Windows");
	}
	if (request.direction !== "right" && request.direction !== "down") {
		return muxFailure("refused", "split direction must be 'right' or 'down'");
	}
	const validated = validateLaunch(request);
	if (!validated.ok) return validated;
	const { launch } = validated;
	const ratioRes = validateSplitRatio(request.ratio);
	if (!ratioRes.ok) return ratioRes;

	const before = await fetchWorkspaceSnapshot(ctx);
	if (!before.ok) return before;
	const targetRaw = request.target?.trim() || ctx.selfPaneId;
	let targetPane: HerdrPaneInfo | undefined;
	if (HERDR_PANE_ID_RE.test(targetRaw)) {
		targetPane = before.snapshot.panes.find((pane) => pane.paneId === targetRaw);
	} else if (HERDR_TAB_ID_RE.test(targetRaw)) {
		const layout = before.snapshot.layouts.find((entry) => entry.tabId === targetRaw);
		const tabPanes = before.snapshot.panes.filter((pane) => pane.tabId === targetRaw);
		targetPane =
			tabPanes.find((pane) => pane.paneId === layout?.focusedPaneId) ??
			tabPanes.find((pane) => pane.focused) ??
			tabPanes[0];
	}
	if (targetPane === undefined) {
		return muxFailure("refused", `no herdr surface '${targetRaw}' in this workspace`);
	}

	const argv = [launch.program, ...launch.args];
	const envBuilt = buildLaunchEnv(launch.publicEnv, launch.sensitiveEnv, argv);
	if (!envBuilt.ok) return envBuilt;
	const existingPaneIds = new Set(before.snapshot.panes.map((pane) => pane.paneId));

	// Herdr's pane.split ratio is the ORIGINAL (first) pane's share; PanTerm's ratio is the NEW pane's share.
	const herdrRatio = Number((1 - ratioRes.ratio).toFixed(4));
	let splitResult: Record<string, unknown>;
	try {
		splitResult = await ctx.rpc("pane.split", {
			workspace_id: ctx.workspaceId,
			target_pane_id: targetPane.paneId,
			direction: request.direction,
			...(launch.cwd.length > 0 ? { cwd: launch.cwd } : {}),
			env: envBuilt.env,
			focus: false,
			ratio: herdrRatio,
		});
	} catch (error) {
		return mapHerdrError(error, "herdr pane.split failed");
	}
	if (splitResult.type !== undefined && splitResult.type !== "pane_info") {
		return muxFailure("failed", `unexpected herdr pane.split result type '${String(splitResult.type)}'`);
	}
	const newPane = parsePaneInfo(splitResult.pane);
	if (
		newPane === null ||
		newPane.workspaceId !== ctx.workspaceId ||
		newPane.tabId !== targetPane.tabId ||
		newPane.paneId === targetPane.paneId ||
		newPane.paneId === ctx.selfPaneId ||
		existingPaneIds.has(newPane.paneId)
	) {
		return muxFailure("failed", "herdr pane.split returned an invalid or non-unique pane");
	}

	const started = await launchInNewPane(ctx, {
		paneId: newPane.paneId,
		terminalId: newPane.terminalId,
		argc: argv.length,
		tag: launch.tag,
		rootTabId: undefined,
	});
	if (!started.ok) return started;
	return { ok: true, paneId: newPane.paneId };
}

async function herdrCloseSurface(ctx: HerdrClientContext, id: string): Promise<PantermControlResult> {
	const snapRes = await fetchWorkspaceSnapshot(ctx);
	if (!snapRes.ok) return snapRes;
	if (HERDR_TAB_ID_RE.test(id)) {
		if (!snapRes.snapshot.tabs.some((tab) => tab.tabId === id)) {
			return muxFailure("refused", `no herdr tab '${id}' in this workspace`);
		}
		try {
			await ctx.rpc("tab.close", { tab_id: id });
			for (const pane of snapRes.snapshot.panes) {
				if (pane.tabId === id) ctx.pendingMeta.delete(pane.paneId);
			}
			return { ok: true };
		} catch (error) {
			return mapHerdrError(error, "herdr tab.close failed");
		}
	}
	if (HERDR_PANE_ID_RE.test(id)) {
		if (!snapRes.snapshot.panes.some((pane) => pane.paneId === id)) {
			return muxFailure("refused", `no herdr pane '${id}' in this workspace`);
		}
		try {
			await ctx.rpc("pane.close", { pane_id: id });
			ctx.pendingMeta.delete(id);
			return { ok: true };
		} catch (error) {
			return mapHerdrError(error, "herdr pane.close failed");
		}
	}
	return muxFailure("refused", `invalid herdr surface id '${id}'`);
}

async function herdrFocusSurface(ctx: HerdrClientContext, id: string): Promise<PantermControlResult> {
	const snapRes = await fetchWorkspaceSnapshot(ctx);
	if (!snapRes.ok) return snapRes;
	if (HERDR_TAB_ID_RE.test(id)) {
		if (!snapRes.snapshot.tabs.some((tab) => tab.tabId === id)) {
			return muxFailure("refused", `no herdr tab '${id}' in this workspace`);
		}
		try {
			await ctx.rpc("tab.focus", { tab_id: id });
			return { ok: true };
		} catch (error) {
			return mapHerdrError(error, "herdr tab.focus failed");
		}
	}
	if (HERDR_PANE_ID_RE.test(id)) {
		if (!snapRes.snapshot.panes.some((pane) => pane.paneId === id)) {
			return muxFailure("refused", `no herdr pane '${id}' in this workspace`);
		}
		try {
			await ctx.rpc("pane.focus", { pane_id: id });
			return { ok: true };
		} catch (error) {
			return mapHerdrError(error, "herdr pane.focus failed");
		}
	}
	return muxFailure("refused", `invalid herdr surface id '${id}'`);
}

export interface HerdrMuxClientOptions {
	readonly coords: OuterHerdrCoords;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
}

/**
 * Probes the caller's outer Herdr server, validates caller workspace/tab/pane
 * coordinates, and returns a workspace-scoped `MuxClient` + `self`.
 * Returns `null` when coordinates are invalid, conflicting, or unreachable.
 */
export async function createHerdrMuxClient(options: HerdrMuxClientOptions): Promise<MuxBoundClient | null> {
	const { coords } = options;
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	if (!HERDR_PANE_ID_RE.test(coords.paneId) || coords.socketPath.length === 0 || coords.socketPath.includes("\0")) {
		return null;
	}
	const expectedTabId = env.HERDR_TAB_ID?.trim();
	const expectedWorkspaceId = env.HERDR_WORKSPACE_ID?.trim();
	if (expectedTabId && !HERDR_TAB_ID_RE.test(expectedTabId)) return null;
	if (expectedWorkspaceId && !HERDR_WORKSPACE_ID_RE.test(expectedWorkspaceId)) return null;

	const rpc: HerdrRpcFn = (method, params, timeoutMs = RPC_TIMEOUT_MS) =>
		herdrCall(coords.socketPath, method, wireParams(params), { timeoutMs, platform });

	let selfPane: HerdrPaneInfo | null = null;
	let initialSnapshotResult: Record<string, unknown> | null = null;
	try {
		const currentResult = await rpc("pane.current", { caller_pane_id: coords.paneId }, PROBE_TIMEOUT_MS);
		if (currentResult.type === undefined || currentResult.type === "pane_current" || currentResult.type === "pane_info") {
			selfPane = parsePaneInfo(currentResult.pane);
		}
	} catch (error) {
		if (!isUnknownMethodError(error)) return null;
	}

	if (selfPane === null) {
		try {
			initialSnapshotResult = await rpc("session.snapshot", {}, PROBE_TIMEOUT_MS);
			const snap = asRecord(initialSnapshotResult.snapshot);
			if (snap !== null && Array.isArray(snap.panes)) {
				for (const item of snap.panes) {
					const parsed = parsePaneInfo(item);
					if (parsed !== null && parsed.paneId === coords.paneId) {
						selfPane = parsed;
						break;
					}
				}
			}
		} catch {
			return null;
		}
	}

	if (selfPane === null || selfPane.paneId !== coords.paneId) return null;
	if (expectedTabId && selfPane.tabId !== expectedTabId) return null;
	if (expectedWorkspaceId && selfPane.workspaceId !== expectedWorkspaceId) return null;

	const workspaceId = selfPane.workspaceId;
	const selfPaneId = selfPane.paneId;
	const selfTabId = selfPane.tabId;
	const callerTerminalId = selfPane.terminalId;

	// Verify session.snapshot works and contains the caller's workspace & pane.
	try {
		const snapRaw = initialSnapshotResult ?? (await rpc("session.snapshot", {}, PROBE_TIMEOUT_MS));
		const parsed = parseWorkspaceSnapshot(snapRaw, workspaceId);
		if (!parsed.ok) return null;
		const matched = parsed.snapshot.panes.find((pane) => pane.paneId === selfPaneId);
		if (matched === undefined || matched.terminalId !== callerTerminalId || matched.tabId !== selfTabId) return null;
	} catch {
		return null;
	}

	const pendingMeta = new Map<string, PendingMetadata>();
	const ctx: HerdrClientContext = { platform, workspaceId, selfPaneId, pendingMeta, rpc };

	const client: MuxClient = {
		mux: "herdr",

		async list(): Promise<PantermControlResult<{ surfaces: ReadonlyArray<MuxSurface> }>> {
			const snapRes = await fetchWorkspaceSnapshot(ctx);
			if (!snapRes.ok) return snapRes;
			return { ok: true, surfaces: projectHerdrSurfaces(snapRes.snapshot, pendingMeta) };
		},

		layout: () => herdrLayout(ctx),
		open: (request) => herdrOpenTab(ctx, request),
		split: (request) => herdrSplitPane(ctx, request),
		close: (id) => herdrCloseSurface(ctx, id),
		hide: async () => muxUnsupported("herdr", "hiding tabs"),
		show: async () => muxUnsupported("herdr", "showing hidden tabs"),
		resize: async () => muxUnsupported("herdr", "resizing panes"),
		focus: (id) => herdrFocusSurface(ctx, id),

		async title(id: string, text: string): Promise<PantermControlResult> {
			const checked = validateTitle(text);
			if (!checked.ok) return checked;
			if (checked.text.length === 0) {
				return muxFailure("refused", "herdr does not support resetting a tab's automatic title");
			}
			if (!HERDR_TAB_ID_RE.test(id)) {
				return muxFailure("refused", `invalid herdr tab id '${id}'`);
			}
			const snapRes = await fetchWorkspaceSnapshot(ctx);
			if (!snapRes.ok) return snapRes;
			if (!snapRes.snapshot.tabs.some((tab) => tab.tabId === id)) {
				return muxFailure("refused", `no herdr tab '${id}' in this workspace`);
			}
			try {
				await rpc("tab.rename", { tab_id: id, label: checked.text });
				return { ok: true };
			} catch (error) {
				return mapHerdrError(error, "herdr tab.rename failed");
			}
		},

		async titlePane(id: string, text: string): Promise<PantermControlResult> {
			const checked = validateTitle(text);
			if (!checked.ok) return checked;
			if (!HERDR_PANE_ID_RE.test(id)) {
				return muxFailure("refused", `invalid herdr pane id '${id}'`);
			}
			const snapRes = await fetchWorkspaceSnapshot(ctx);
			if (!snapRes.ok) return snapRes;
			if (!snapRes.snapshot.panes.some((pane) => pane.paneId === id)) {
				return muxFailure("refused", `no herdr pane '${id}' in this workspace`);
			}
			try {
				await rpc("pane.rename", { pane_id: id, label: checked.text.length === 0 ? null : checked.text });
				return { ok: true };
			} catch (error) {
				return mapHerdrError(error, "herdr pane.rename failed");
			}
		},

		async send(id: string, text: string): Promise<PantermControlResult> {
			const checked = validateSendText(text);
			if (!checked.ok) return checked;
			if (!HERDR_PANE_ID_RE.test(id)) {
				return muxFailure("refused", `invalid herdr pane id '${id}'`);
			}
			const snapRes = await fetchWorkspaceSnapshot(ctx);
			if (!snapRes.ok) return snapRes;
			if (!snapRes.snapshot.panes.some((pane) => pane.paneId === id)) {
				return muxFailure("refused", `no herdr pane '${id}' in this workspace`);
			}
			try {
				await rpc("pane.send_text", { pane_id: id, text: checked.text });
				return { ok: true };
			} catch (error) {
				return mapHerdrError(error, "herdr pane.send_text failed");
			}
		},

		subscribe: () => () => {},
		dispose() {
			pendingMeta.clear();
		},
	};

	return {
		client,
		self: { tabId: selfTabId, paneId: selfPaneId },
	};
}
