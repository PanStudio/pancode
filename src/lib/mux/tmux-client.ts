// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * tmux multiplexer adapter implementing the polling `PantermClient` contract
 * over `runCommandVector("tmux", ["-S", socket, ...])`.
 *
 * Captures `TMUX` and `TMUX_PANE` before invoking `safe-exec` (which strips
 * inherited mux markers), verifies server PID, session, window, and pane
 * identity, scopes all queries and mutations to the pinned session `$S`,
 * fetches untrusted text fields via separate `display-message` calls to avoid
 * row injection, and stages sensitive Node launch tokens through a private
 * 0700/0600 `--env-file`.
 */

import path from "node:path";
import type {
	PantermControlFailure,
	PantermControlResult,
	PantermOpenTabRequest,
	PantermPaneRect,
	PantermSplitRequest,
} from "../panterm/control-types.js";
import {
	buildNodeEnvFileVector,
	createPrivateTempFileStore,
	formatSensitiveEnvFile,
	isNodeProgram,
	type MuxBoundClient,
	type MuxClient,
	type MuxCliResult,
	type MuxSurface,
	muxFailure,
	muxUnsupported,
	type PrivateTempFileStore,
	runMuxCli,
	type ValidatedLaunch,
	validateLaunch,
	validateSendText,
	validateSplitRatio,
	validateTitle,
} from "./common.js";

const TMUX_SESSION_ID_RE = /^\$\d+$/u;
const TMUX_WINDOW_ID_RE = /^@\d+$/u;
const TMUX_PANE_ID_RE = /^%\d+$/u;
const DECIMAL_RE = /^\d+$/u;
const TMUX_FORMAT_EXPANSION_RE = /(?:#\{|#\(|#\[)/u;

const TMUX_TAG_OPTION = "@pancode_tag";
const TMUX_LABEL_OPTION = "@pancode_label";
const QUERY_BATCH_SIZE = 8;

interface TmuxCoords {
	readonly socketPath: string;
	readonly serverPid: number;
	readonly sessionId: string;
	readonly paneId: string;
}

interface TmuxWindowRow {
	readonly sessionId: string;
	readonly windowId: string;
	readonly active: boolean;
	readonly linked: boolean;
}

interface TmuxPaneRow {
	readonly sessionId: string;
	readonly windowId: string;
	readonly paneId: string;
	readonly active: boolean;
	readonly pid: number | null;
	readonly dead: boolean;
	readonly deadStatus: number;
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

interface TmuxSnapshotData {
	readonly windows: ReadonlyArray<TmuxWindowRow>;
	readonly panes: ReadonlyArray<TmuxPaneRow>;
	readonly linkedWindows: ReadonlySet<string>;
}

/**
 * Parses `TMUX` from the right as `<absolute-socket>,<pid>,<session-number>`
 * so socket paths containing commas remain intact, alongside `TMUX_PANE` (`%^%\d+$`).
 */
function parseTmuxCoords(env: NodeJS.ProcessEnv): TmuxCoords | null {
	const rawTmux = env.TMUX?.trim();
	const rawPane = env.TMUX_PANE?.trim();
	if (!rawTmux || !rawPane || !TMUX_PANE_ID_RE.test(rawPane)) return null;
	const lastComma = rawTmux.lastIndexOf(",");
	if (lastComma <= 0) return null;
	const secondComma = rawTmux.lastIndexOf(",", lastComma - 1);
	if (secondComma <= 0) return null;
	const socketPath = rawTmux.slice(0, secondComma);
	const pidStr = rawTmux.slice(secondComma + 1, lastComma);
	const sessionStr = rawTmux.slice(lastComma + 1);
	if (
		socketPath.length === 0 ||
		socketPath.includes("\0") ||
		socketPath.includes("\r") ||
		socketPath.includes("\n") ||
		socketPath.startsWith("-") ||
		!path.isAbsolute(socketPath)
	) {
		return null;
	}
	if (!DECIMAL_RE.test(pidStr) || !DECIMAL_RE.test(sessionStr)) return null;
	const serverPid = Number.parseInt(pidStr, 10);
	if (!Number.isSafeInteger(serverPid) || serverPid <= 0) return null;
	return {
		socketPath,
		serverPid,
		sessionId: `$${sessionStr}`,
		paneId: rawPane,
	};
}

function stripSingleTrailingNewline(value: string): string {
	if (value.endsWith("\r\n")) return value.slice(0, -2);
	if (value.endsWith("\n")) return value.slice(0, -1);
	return value;
}

function hasUnsafeTmuxSeparator(value: string): boolean {
	return value === ";" || value.endsWith(";");
}

function validateTmuxArgToken(value: string, label: string): PantermControlFailure | null {
	if (value.includes("\0")) return muxFailure("refused", `${label} cannot contain NUL bytes`);
	if (hasUnsafeTmuxSeparator(value)) {
		return muxFailure("refused", `${label} cannot be or end with ';' because tmux treats it as a command separator`);
	}
	return null;
}

function validateTmuxMetadataText(value: string, label: string): PantermControlFailure | null {
	const sepErr = validateTmuxArgToken(value, label);
	if (sepErr !== null) return sepErr;
	if (TMUX_FORMAT_EXPANSION_RE.test(value)) {
		return muxFailure("refused", `${label} cannot contain tmux format expansion sequences`);
	}
	return null;
}

function mapTmuxFailure(res: Extract<MuxCliResult, { readonly ok: false }>): PantermControlFailure {
	if (res.kind === "timeout" || res.kind === "not-found") return muxFailure(res.kind, res.error);
	const stderr = res.stderr;
	if (/no server running|error connecting to|no such file or directory|can't find session/iu.test(stderr)) {
		return muxFailure("not-running", res.error);
	}
	if (/can't find (?:window|pane)|unknown option|invalid|usage:/iu.test(stderr)) {
		return muxFailure("refused", res.error);
	}
	return muxFailure("failed", res.error);
}

async function runBatched<T, R>(
	items: ReadonlyArray<T>,
	worker: (item: T) => Promise<R>,
	batchSize = QUERY_BATCH_SIZE,
): Promise<R[]> {
	const results: R[] = [];
	for (let i = 0; i < items.length; i += batchSize) {
		const chunk = items.slice(i, i + batchSize);
		const settled = await Promise.all(chunk.map(worker));
		results.push(...settled);
	}
	return results;
}

function parseNonNegInt(raw: string | undefined): number | null {
	if (raw === undefined || !DECIMAL_RE.test(raw)) return null;
	const num = Number.parseInt(raw, 10);
	return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

function parseWindowRows(
	stdout: string,
	expectedSessionId: string,
): { readonly ok: true; readonly windows: ReadonlyArray<TmuxWindowRow> } | PantermControlFailure {
	const windows: TmuxWindowRow[] = [];
	const seen = new Set<string>();
	for (const line of stdout.split("\n")) {
		const trimmed = line.replace(/\r$/u, "");
		if (trimmed.length === 0) continue;
		const parts = trimmed.split("|");
		if (parts.length !== 4) return muxFailure("failed", "malformed tmux list-windows output");
		const [sessionId, windowId, activeStr, linkedStr] = parts;
		if (
			sessionId !== expectedSessionId ||
			windowId === undefined ||
			!TMUX_WINDOW_ID_RE.test(windowId) ||
			(activeStr !== "0" && activeStr !== "1") ||
			(linkedStr !== "0" && linkedStr !== "1")
		) {
			return muxFailure("failed", "unexpected tmux window descriptor");
		}
		if (seen.has(windowId)) return muxFailure("failed", `duplicate tmux window id '${windowId}'`);
		seen.add(windowId);
		windows.push({
			sessionId,
			windowId,
			active: activeStr === "1",
			linked: linkedStr === "1",
		});
	}
	return { ok: true, windows };
}

function parsePaneRows(
	stdout: string,
	expectedSessionId: string,
): { readonly ok: true; readonly panes: ReadonlyArray<TmuxPaneRow> } | PantermControlFailure {
	const panes: TmuxPaneRow[] = [];
	const seen = new Set<string>();
	for (const line of stdout.split("\n")) {
		const trimmed = line.replace(/\r$/u, "");
		if (trimmed.length === 0) continue;
		const parts = trimmed.split("|");
		if (parts.length !== 11) return muxFailure("failed", "malformed tmux list-panes output");
		const [sessionId, windowId, paneId, activeStr, pidStr, deadStr, deadStatusStr, leftStr, topStr, widthStr, heightStr] =
			parts;
		if (
			sessionId !== expectedSessionId ||
			windowId === undefined ||
			paneId === undefined ||
			!TMUX_WINDOW_ID_RE.test(windowId) ||
			!TMUX_PANE_ID_RE.test(paneId) ||
			(activeStr !== "0" && activeStr !== "1") ||
			(deadStr !== "0" && deadStr !== "1")
		) {
			return muxFailure("failed", "unexpected tmux pane descriptor");
		}
		if (seen.has(paneId)) return muxFailure("failed", `duplicate tmux pane id '${paneId}'`);
		seen.add(paneId);
		const left = parseNonNegInt(leftStr);
		const top = parseNonNegInt(topStr);
		const width = parseNonNegInt(widthStr);
		const height = parseNonNegInt(heightStr);
		if (left === null || top === null || width === null || height === null) {
			return muxFailure("failed", "malformed tmux pane geometry");
		}
		const pid = pidStr && DECIMAL_RE.test(pidStr) ? Number.parseInt(pidStr, 10) : null;
		const parsedDeadStatus =
			deadStatusStr !== undefined && /^-?\d+$/u.test(deadStatusStr) ? Number.parseInt(deadStatusStr, 10) : -1;
		panes.push({
			sessionId,
			windowId,
			paneId,
			active: activeStr === "1",
			pid: pid !== null && Number.isSafeInteger(pid) && pid > 0 ? pid : null,
			dead: deadStr === "1",
			deadStatus: Number.isSafeInteger(parsedDeadStatus) ? parsedDeadStatus : -1,
			left,
			top,
			width,
			height,
		});
	}
	return { ok: true, panes };
}

type SendChunk =
	| { readonly kind: "literal"; readonly text: string }
	| { readonly kind: "hex"; readonly hex: string }
	| { readonly kind: "key"; readonly key: "Enter" | "C-j" };

function splitTmuxSendChunks(text: string): SendChunk[] {
	const chunks: SendChunk[] = [];
	let start = 0;
	const pushLiteral = (span: string): void => {
		if (span.length === 0) return;
		// Strip trailing semicolons and send them by hex byte so tmux CLI never treats a trailing `;` as a separator.
		let end = span.length;
		while (end > 0 && span.charCodeAt(end - 1) === 0x3b) end -= 1;
		if (end > 0) chunks.push({ kind: "literal", text: span.slice(0, end) });
		for (let i = end; i < span.length; i += 1) chunks.push({ kind: "hex", hex: "3b" });
	};
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code === 0x0d || code === 0x0a) {
			pushLiteral(text.slice(start, i));
			chunks.push({ kind: "key", key: code === 0x0d ? "Enter" : "C-j" });
			start = i + 1;
		}
	}
	pushLiteral(text.slice(start));
	return chunks;
}

type TmuxRunFn = (args: ReadonlyArray<string>, timeoutMs?: number) => Promise<MuxCliResult>;

type TmuxSnapshotResult = { readonly ok: true; readonly data: TmuxSnapshotData } | PantermControlFailure;

interface TmuxPreparedLaunch {
	readonly ok: true;
	readonly envFlags: ReadonlyArray<readonly [string, string]>;
	readonly commandVector: [string, ...string[]];
	readonly envFilePath: string | null;
}

type TmuxPreparedLaunchResult = TmuxPreparedLaunch | PantermControlFailure;
type TmuxListResult = PantermControlResult<{ surfaces: ReadonlyArray<MuxSurface> }>;
type TmuxOpenResult = PantermControlResult<{ tabId: string; paneId: string }>;
type TmuxSplitResult = PantermControlResult<{ paneId: string }>;

interface TmuxClientContext {
	readonly sessionId: string;
	readonly selfPaneId: string;
	readonly newWinSupportsEnv: boolean;
	readonly splitSupportsEnv: boolean;
	readonly splitSupportsLength: boolean;
	readonly tempFiles: PrivateTempFileStore;
	readonly tmux: TmuxRunFn;
}

async function fetchTmuxSnapshotData(ctx: TmuxClientContext): Promise<TmuxSnapshotResult> {
	const { sessionId, tmux } = ctx;
	const [winRes, paneRes] = await Promise.all([
		tmux(["list-windows", "-t", sessionId, "-F", "#{session_id}|#{window_id}|#{window_active}|#{window_linked}"]),
		tmux([
			"list-panes",
			"-s",
			"-t",
			sessionId,
			"-F",
			"#{session_id}|#{window_id}|#{pane_id}|#{pane_active}|#{pane_pid}|#{pane_dead}|#{pane_dead_status}|#{pane_left}|#{pane_top}|#{pane_width}|#{pane_height}",
		]),
	]);
	if (!winRes.ok) return mapTmuxFailure(winRes);
	if (!paneRes.ok) return mapTmuxFailure(paneRes);
	const parsedWins = parseWindowRows(winRes.stdout, sessionId);
	if (!parsedWins.ok) return parsedWins;
	const parsedPanes = parsePaneRows(paneRes.stdout, sessionId);
	if (!parsedPanes.ok) return parsedPanes;
	const linkedWindows = new Set<string>();
	for (const win of parsedWins.windows) {
		if (win.linked) linkedWindows.add(win.windowId);
	}
	return { ok: true, data: { windows: parsedWins.windows, panes: parsedPanes.panes, linkedWindows } };
}

async function readTmuxDisplayField(tmux: TmuxRunFn, target: string, format: string): Promise<string> {
	const res = await tmux(["display-message", "-p", "-t", target, format]);
	return res.ok ? stripSingleTrailingNewline(res.stdout) : "";
}

async function readTmuxLocalOption(
	tmux: TmuxRunFn,
	scope: "-wqv" | "-pqv",
	target: string,
	option: string,
): Promise<string> {
	const res = await tmux(["show-options", scope, "-t", target, option]);
	return res.ok ? stripSingleTrailingNewline(res.stdout) : "";
}

function prepareTmuxLaunchCommand(
	tempFiles: PrivateTempFileStore,
	launch: ValidatedLaunch,
	supportsEnvFlag: boolean,
): TmuxPreparedLaunchResult {
	const { program, args, publicEnv, sensitiveEnv } = launch;
	let envFilePath: string | null = null;
	let commandVector: [string, ...string[]];
	let envFlags: ReadonlyArray<readonly [string, string]> = [];

	if (sensitiveEnv.length > 0 && isNodeProgram(program)) {
		const written = tempFiles.write("tmux-env", ".env", formatSensitiveEnvFile(sensitiveEnv));
		if (!written.ok) return written;
		envFilePath = written.filePath;
		const sensitiveKeys = sensitiveEnv.map(([key]) => key);
		if (supportsEnvFlag) {
			envFlags = publicEnv;
			commandVector = buildNodeEnvFileVector(program, args, envFilePath, sensitiveKeys);
		} else {
			if (program.includes("=")) {
				tempFiles.removeNow(envFilePath);
				return muxFailure("refused", "program path containing '=' cannot be launched without tmux -e support");
			}
			commandVector = buildNodeEnvFileVector(program, args, envFilePath, sensitiveKeys, publicEnv);
		}
	} else {
		if (sensitiveEnv.length > 0 && !supportsEnvFlag) {
			return muxFailure("refused", "this tmux version does not support -e for secure environment handoff");
		}
		const combinedEnv = [...publicEnv, ...sensitiveEnv];
		if (supportsEnvFlag) {
			envFlags = combinedEnv;
			commandVector = args.length === 0 ? ["/usr/bin/env", "--", program] : [program, ...args];
		} else if (combinedEnv.length > 0) {
			if (program.includes("=")) {
				return muxFailure("refused", "program path containing '=' cannot be launched without tmux -e support");
			}
			commandVector = ["/usr/bin/env", ...combinedEnv.map(([k, v]) => `${k}=${v}`), program, ...args];
		} else {
			commandVector = args.length === 0 ? ["/usr/bin/env", "--", program] : [program, ...args];
		}
	}

	for (const [key, value] of envFlags) {
		const err = validateTmuxArgToken(`${key}=${value}`, `environment variable '${key}'`);
		if (err !== null) {
			if (envFilePath !== null) tempFiles.removeNow(envFilePath);
			return err;
		}
	}
	for (const token of commandVector) {
		const err = validateTmuxArgToken(token, "launch argument");
		if (err !== null) {
			if (envFilePath !== null) tempFiles.removeNow(envFilePath);
			return err;
		}
	}
	return { ok: true, envFlags, commandVector, envFilePath };
}

async function setAndVerifyTmuxTag(
	tmux: TmuxRunFn,
	scope: "window" | "pane",
	targetId: string,
	tag: string,
): Promise<PantermControlResult> {
	const sepErr = validateTmuxArgToken(tag, "tag");
	if (sepErr !== null) return sepErr;
	const setFlag = scope === "window" ? "-w" : "-p";
	const readFlag = scope === "window" ? "-wqv" : "-pqv";
	const setRes = await tmux(["set-option", setFlag, "-t", targetId, TMUX_TAG_OPTION, tag]);
	if (!setRes.ok) return mapTmuxFailure(setRes);
	const readBack = await readTmuxLocalOption(tmux, readFlag, targetId, TMUX_TAG_OPTION);
	if (readBack !== tag) {
		return muxFailure("failed", `tmux did not confirm ${TMUX_TAG_OPTION} on ${targetId}`);
	}
	return { ok: true };
}

async function listTmuxSurfaces(ctx: TmuxClientContext): Promise<TmuxListResult> {
	const snapRes = await fetchTmuxSnapshotData(ctx);
	if (!snapRes.ok) return snapRes;
	const { windows, panes } = snapRes.data;
	const { tmux } = ctx;

	const [windowDetails, paneDetails] = await Promise.all([
		runBatched(windows, async (win) => {
			const [name, tag] = await Promise.all([
				readTmuxDisplayField(tmux, win.windowId, "#{window_name}"),
				readTmuxLocalOption(tmux, "-wqv", win.windowId, TMUX_TAG_OPTION),
			]);
			return { windowId: win.windowId, name, tag };
		}),
		runBatched(panes, async (pane) => {
			const [title, cwd, tag, storedLabel] = await Promise.all([
				readTmuxDisplayField(tmux, pane.paneId, "#{pane_title}"),
				readTmuxDisplayField(tmux, pane.paneId, "#{pane_current_path}"),
				readTmuxLocalOption(tmux, "-pqv", pane.paneId, TMUX_TAG_OPTION),
				readTmuxLocalOption(tmux, "-pqv", pane.paneId, TMUX_LABEL_OPTION),
			]);
			return { paneId: pane.paneId, title, cwd, tag, storedLabel };
		}),
	]);

	const winMeta = new Map(windowDetails.map((item) => [item.windowId, item]));
	const paneMeta = new Map(paneDetails.map((item) => [item.paneId, item]));
	const panesByWin = new Map<string, TmuxPaneRow[]>();
	for (const pane of panes) {
		const list = panesByWin.get(pane.windowId);
		if (list) list.push(pane);
		else panesByWin.set(pane.windowId, [pane]);
	}

	const surfaces: MuxSurface[] = [];
	for (const win of windows) {
		const meta = winMeta.get(win.windowId);
		const tag = meta?.tag;
		surfaces.push({
			id: win.windowId,
			kind: "tab",
			tabId: win.windowId,
			title: meta?.name ?? "",
			cwd: "",
			pid: null,
			focused: win.active,
			...(tag !== undefined && tag.length > 0 ? { tag } : {}),
		});
		for (const pane of panesByWin.get(win.windowId) ?? []) {
			const pMeta = paneMeta.get(pane.paneId);
			const pTag = pMeta?.tag;
			const pTitle = pMeta?.title ?? "";
			const storedLabel = pMeta?.storedLabel;
			const pLabel =
				storedLabel !== undefined && storedLabel.length > 0 && storedLabel === pTitle ? storedLabel : undefined;
			surfaces.push({
				id: pane.paneId,
				kind: "pane",
				tabId: pane.windowId,
				title: pTitle,
				cwd: pMeta?.cwd ?? "",
				pid: pane.pid,
				focused: pane.active,
				...(pane.dead ? { exited: { code: pane.deadStatus } } : {}),
				...(pTag !== undefined && pTag.length > 0 ? { tag: pTag } : {}),
				...(pLabel !== undefined ? { label: pLabel } : {}),
			});
		}
	}
	return { ok: true, surfaces };
}

async function openTmuxWindow(ctx: TmuxClientContext, request: PantermOpenTabRequest): Promise<TmuxOpenResult> {
	const { sessionId, selfPaneId, newWinSupportsEnv, tempFiles, tmux } = ctx;
	if (request.hidden === true) return muxUnsupported("tmux", "hidden tabs");
	const validated = validateLaunch(request);
	if (!validated.ok) return validated;
	const { launch } = validated;
	if (launch.cwd.length > 0) {
		const cwdErr = validateTmuxMetadataText(launch.cwd, "cwd");
		if (cwdErr !== null) return cwdErr;
	}
	let title = "";
	if (request.title !== undefined && request.title.length > 0) {
		const checked = validateTitle(request.title);
		if (!checked.ok) return checked;
		const titleErr = validateTmuxMetadataText(checked.text, "title");
		if (titleErr !== null) return titleErr;
		title = checked.text;
	}

	const before = await fetchTmuxSnapshotData(ctx);
	if (!before.ok) return before;
	const existingWindowIds = new Set(before.data.windows.map((win) => win.windowId));
	const existingPaneIds = new Set(before.data.panes.map((pane) => pane.paneId));

	const prepared = prepareTmuxLaunchCommand(tempFiles, launch, newWinSupportsEnv);
	if (!prepared.ok) return prepared;

	const argv: string[] = ["new-window", "-d", "-P", "-F", "#{window_id}|#{pane_id}", "-t", `${sessionId}:`];
	if (launch.cwd.length > 0) argv.push("-c", launch.cwd);
	if (title.length > 0) argv.push("-n", title);
	for (const [key, value] of prepared.envFlags) argv.push("-e", `${key}=${value}`);
	argv.push("--", ...prepared.commandVector);

	const res = await tmux(argv);
	if (!res.ok) {
		if (prepared.envFilePath !== null) tempFiles.removeNow(prepared.envFilePath);
		return mapTmuxFailure(res);
	}
	const parts = stripSingleTrailingNewline(res.stdout).split("|");
	const newWinId = parts[0];
	const newPaneId = parts[1];
	if (
		parts.length !== 2 ||
		!newWinId ||
		!newPaneId ||
		!TMUX_WINDOW_ID_RE.test(newWinId) ||
		!TMUX_PANE_ID_RE.test(newPaneId) ||
		existingWindowIds.has(newWinId) ||
		existingPaneIds.has(newPaneId) ||
		newPaneId === selfPaneId
	) {
		if (prepared.envFilePath !== null) tempFiles.removeNow(prepared.envFilePath);
		return muxFailure("failed", "tmux new-window returned invalid or non-unique window/pane ids");
	}

	if (launch.tag !== undefined) {
		const winTag = await setAndVerifyTmuxTag(tmux, "window", newWinId, launch.tag);
		const paneTag = winTag.ok ? await setAndVerifyTmuxTag(tmux, "pane", newPaneId, launch.tag) : winTag;
		if (!paneTag.ok) {
			if (prepared.envFilePath !== null) tempFiles.removeNow(prepared.envFilePath);
			await tmux(["kill-pane", "-t", newPaneId]);
			return paneTag;
		}
	}
	return { ok: true, tabId: newWinId, paneId: newPaneId };
}

async function splitTmuxPane(ctx: TmuxClientContext, request: PantermSplitRequest): Promise<TmuxSplitResult> {
	const { selfPaneId, splitSupportsEnv, splitSupportsLength, tempFiles, tmux } = ctx;
	if (request.direction !== "right" && request.direction !== "down") {
		return muxFailure("refused", "split direction must be 'right' or 'down'");
	}
	const validated = validateLaunch(request);
	if (!validated.ok) return validated;
	const { launch } = validated;
	if (launch.cwd.length > 0) {
		const cwdErr = validateTmuxMetadataText(launch.cwd, "cwd");
		if (cwdErr !== null) return cwdErr;
	}
	const ratioRes = validateSplitRatio(request.ratio);
	if (!ratioRes.ok) return ratioRes;

	const before = await fetchTmuxSnapshotData(ctx);
	if (!before.ok) return before;
	const targetRaw = request.target?.trim() || selfPaneId;
	let targetPane: TmuxPaneRow | undefined;
	if (TMUX_PANE_ID_RE.test(targetRaw)) {
		targetPane = before.data.panes.find((pane) => pane.paneId === targetRaw);
	} else if (TMUX_WINDOW_ID_RE.test(targetRaw)) {
		const winPanes = before.data.panes.filter((pane) => pane.windowId === targetRaw);
		targetPane = winPanes.find((pane) => pane.active) ?? winPanes[0];
	}
	if (targetPane === undefined) {
		return muxFailure("refused", `no tmux surface '${targetRaw}' in this session`);
	}
	if (before.data.linkedWindows.has(targetPane.windowId)) {
		return muxFailure("refused", "refusing to split a tmux window linked across multiple sessions");
	}

	const existingPaneIds = new Set(before.data.panes.map((pane) => pane.paneId));
	const prepared = prepareTmuxLaunchCommand(tempFiles, launch, splitSupportsEnv);
	if (!prepared.ok) return prepared;

	const percent = Math.round(ratioRes.ratio * 100);
	const argv: string[] = [
		"split-window",
		"-d",
		"-P",
		"-F",
		"#{window_id}|#{pane_id}",
		"-t",
		targetPane.paneId,
		request.direction === "right" ? "-h" : "-v",
	];
	if (splitSupportsLength) argv.push("-l", `${percent}%`);
	if (launch.cwd.length > 0) argv.push("-c", launch.cwd);
	for (const [key, value] of prepared.envFlags) argv.push("-e", `${key}=${value}`);
	argv.push("--", ...prepared.commandVector);

	const res = await tmux(argv);
	if (!res.ok) {
		if (prepared.envFilePath !== null) tempFiles.removeNow(prepared.envFilePath);
		return mapTmuxFailure(res);
	}
	const parts = stripSingleTrailingNewline(res.stdout).split("|");
	const newWinId = parts[0];
	const newPaneId = parts[1];
	if (
		parts.length !== 2 ||
		newWinId !== targetPane.windowId ||
		!newPaneId ||
		!TMUX_PANE_ID_RE.test(newPaneId) ||
		existingPaneIds.has(newPaneId) ||
		newPaneId === targetPane.paneId ||
		newPaneId === selfPaneId
	) {
		if (prepared.envFilePath !== null) tempFiles.removeNow(prepared.envFilePath);
		return muxFailure("failed", "tmux split-window returned invalid or non-unique pane id");
	}

	if (launch.tag !== undefined) {
		const paneTag = await setAndVerifyTmuxTag(tmux, "pane", newPaneId, launch.tag);
		if (!paneTag.ok) {
			if (prepared.envFilePath !== null) tempFiles.removeNow(prepared.envFilePath);
			await tmux(["kill-pane", "-t", newPaneId]);
			return paneTag;
		}
	}
	return { ok: true, paneId: newPaneId };
}

async function closeTmuxSurface(ctx: TmuxClientContext, id: string): Promise<PantermControlResult> {
	const snap = await fetchTmuxSnapshotData(ctx);
	if (!snap.ok) return snap;
	if (TMUX_WINDOW_ID_RE.test(id)) {
		const win = snap.data.windows.find((item) => item.windowId === id);
		if (win === undefined) return muxFailure("refused", `no tmux window '${id}' in this session`);
		if (win.linked) return muxFailure("refused", "refusing to close a tmux window linked across multiple sessions");
		const res = await ctx.tmux(["kill-window", "-t", id]);
		return res.ok ? { ok: true } : mapTmuxFailure(res);
	}
	if (TMUX_PANE_ID_RE.test(id)) {
		const pane = snap.data.panes.find((item) => item.paneId === id);
		if (pane === undefined) return muxFailure("refused", `no tmux pane '${id}' in this session`);
		if (snap.data.linkedWindows.has(pane.windowId)) {
			return muxFailure("refused", "refusing to close a pane inside a tmux window linked across multiple sessions");
		}
		const res = await ctx.tmux(["kill-pane", "-t", id]);
		return res.ok ? { ok: true } : mapTmuxFailure(res);
	}
	return muxFailure("refused", `invalid tmux surface id '${id}'`);
}

async function focusTmuxSurface(ctx: TmuxClientContext, id: string): Promise<PantermControlResult> {
	const snap = await fetchTmuxSnapshotData(ctx);
	if (!snap.ok) return snap;
	if (TMUX_WINDOW_ID_RE.test(id)) {
		if (!snap.data.windows.some((item) => item.windowId === id)) {
			return muxFailure("refused", `no tmux window '${id}' in this session`);
		}
		const res = await ctx.tmux(["select-window", "-t", `${ctx.sessionId}:${id}`]);
		return res.ok ? { ok: true } : mapTmuxFailure(res);
	}
	if (TMUX_PANE_ID_RE.test(id)) {
		const pane = snap.data.panes.find((item) => item.paneId === id);
		if (pane === undefined) return muxFailure("refused", `no tmux pane '${id}' in this session`);
		const selWin = await ctx.tmux(["select-window", "-t", `${ctx.sessionId}:${pane.windowId}`]);
		if (!selWin.ok) return mapTmuxFailure(selWin);
		const selPane = await ctx.tmux(["select-pane", "-t", id]);
		return selPane.ok ? { ok: true } : mapTmuxFailure(selPane);
	}
	return muxFailure("refused", `invalid tmux surface id '${id}'`);
}

async function sendTmuxKeys(ctx: TmuxClientContext, id: string, text: string): Promise<PantermControlResult> {
	const { sessionId, tmux } = ctx;
	const checked = validateSendText(text);
	if (!checked.ok) return checked;
	if (!TMUX_PANE_ID_RE.test(id)) return muxFailure("refused", `invalid tmux pane id '${id}'`);
	const snap = await fetchTmuxSnapshotData(ctx);
	if (!snap.ok) return snap;
	const pane = snap.data.panes.find((item) => item.paneId === id);
	if (pane === undefined) return muxFailure("refused", `no tmux pane '${id}' in this session`);
	if (snap.data.linkedWindows.has(pane.windowId)) {
		return muxFailure("refused", "refusing to send keys to a pane inside a linked tmux window");
	}
	const stateRes = await tmux([
		"display-message",
		"-p",
		"-t",
		id,
		"#{session_id}|#{window_id}|#{pane_dead}|#{synchronize-panes}",
	]);
	if (!stateRes.ok) return mapTmuxFailure(stateRes);
	const parts = stripSingleTrailingNewline(stateRes.stdout).split("|");
	if (parts.length !== 4 || parts[0] !== sessionId || parts[1] !== pane.windowId) {
		return muxFailure("failed", "tmux pane identity changed before send");
	}
	if (parts[2] === "1") return muxFailure("refused", "tmux pane has exited and cannot receive keys");
	if (parts[3] === "1") {
		return muxFailure("refused", "refusing to send keys while tmux synchronize-panes is enabled");
	}
	const chunks = splitTmuxSendChunks(checked.text);
	for (const chunk of chunks) {
		let sendRes: MuxCliResult;
		if (chunk.kind === "literal") {
			sendRes = await tmux(["send-keys", "-t", id, "-l", "--", chunk.text]);
		} else if (chunk.kind === "hex") {
			sendRes = await tmux(["send-keys", "-t", id, "-H", chunk.hex]);
		} else {
			sendRes = await tmux(["send-keys", "-t", id, chunk.key]);
		}
		if (!sendRes.ok) return mapTmuxFailure(sendRes);
	}
	return { ok: true };
}

export interface TmuxMuxClientOptions {
	readonly env: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
}

/**
 * Probes the caller's tmux server, verifies server PID, session `$S`, window `@W`,
 * and pane `%P` identity plus command usage capabilities, and returns a
 * session-scoped `MuxClient` + `self`. Returns `null` when unavailable or invalid.
 */
export async function createTmuxMuxClient(options: TmuxMuxClientOptions): Promise<MuxBoundClient | null> {
	const coords = parseTmuxCoords(options.env);
	if (coords === null) return null;
	const platform = options.platform ?? process.platform;

	const tmux: TmuxRunFn = (args, timeoutMs) =>
		runMuxCli("tmux", ["-S", coords.socketPath, ...args], {
			env: options.env,
			platform,
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
		});

	// Verify caller server PID, session ID, window ID, pane ID, and non-linked caller window.
	const idRes = await tmux(
		["display-message", "-p", "-t", coords.paneId, "#{pid}|#{session_id}|#{window_id}|#{pane_id}|#{window_linked}"],
		2_000,
	);
	if (!idRes.ok) return null;
	const idParts = stripSingleTrailingNewline(idRes.stdout).split("|");
	if (idParts.length !== 5) return null;
	const [pidStr, sessionId, selfWindowId, paneId, selfLinked] = idParts;
	if (
		!pidStr ||
		!DECIMAL_RE.test(pidStr) ||
		Number.parseInt(pidStr, 10) !== coords.serverPid ||
		sessionId !== coords.sessionId ||
		!TMUX_SESSION_ID_RE.test(sessionId) ||
		!selfWindowId ||
		!TMUX_WINDOW_ID_RE.test(selfWindowId) ||
		paneId !== coords.paneId ||
		selfLinked !== "0"
	) {
		return null;
	}

	// Probe new-window / split-window usages for -e and -l support.
	const [newWinHelp, splitWinHelp] = await Promise.all([
		tmux(["list-commands", "new-window"], 2_000),
		tmux(["list-commands", "split-window"], 2_000),
	]);
	if (!newWinHelp.ok || !splitWinHelp.ok) return null;
	const newWinSupportsEnv = /\[-e\b/u.test(newWinHelp.stdout);
	const splitSupportsEnv = /\[-e\b/u.test(splitWinHelp.stdout);
	const splitSupportsLength = /\[-l\b/u.test(splitWinHelp.stdout);

	const tempFiles = createPrivateTempFileStore("mux-launch");
	const ctx: TmuxClientContext = {
		sessionId,
		selfPaneId: coords.paneId,
		newWinSupportsEnv,
		splitSupportsEnv,
		splitSupportsLength,
		tempFiles,
		tmux,
	};

	const client: MuxClient = {
		mux: "tmux",
		list: () => listTmuxSurfaces(ctx),

		async layout(): Promise<PantermControlResult<{ panes: ReadonlyArray<PantermPaneRect> }>> {
			const snapRes = await fetchTmuxSnapshotData(ctx);
			if (!snapRes.ok) return snapRes;
			const panes: PantermPaneRect[] = snapRes.data.panes.map((pane) => ({
				paneId: pane.paneId,
				x: pane.left,
				y: pane.top,
				width: pane.width,
				height: pane.height,
			}));
			return { ok: true, panes };
		},

		open: (request) => openTmuxWindow(ctx, request),
		split: (request) => splitTmuxPane(ctx, request),
		close: (id) => closeTmuxSurface(ctx, id),
		hide: async () => muxUnsupported("tmux", "hiding tabs"),
		show: async () => muxUnsupported("tmux", "showing hidden tabs"),
		resize: async () => muxUnsupported("tmux", "resizing panes"),
		focus: (id) => focusTmuxSurface(ctx, id),

		async title(id: string, text: string): Promise<PantermControlResult> {
			const checked = validateTitle(text);
			if (!checked.ok) return checked;
			const metaErr = validateTmuxMetadataText(checked.text, "title");
			if (metaErr !== null) return metaErr;
			if (!TMUX_WINDOW_ID_RE.test(id)) return muxFailure("refused", `invalid tmux window id '${id}'`);
			const snap = await fetchTmuxSnapshotData(ctx);
			if (!snap.ok) return snap;
			const win = snap.data.windows.find((item) => item.windowId === id);
			if (win === undefined) return muxFailure("refused", `no tmux window '${id}' in this session`);
			if (win.linked) return muxFailure("refused", "refusing to rename a tmux window linked across multiple sessions");
			if (checked.text.length === 0) {
				const res = await tmux(["set-window-option", "-t", id, "automatic-rename", "on"]);
				return res.ok ? { ok: true } : mapTmuxFailure(res);
			}
			const res = await tmux(["rename-window", "-t", id, "--", checked.text]);
			return res.ok ? { ok: true } : mapTmuxFailure(res);
		},

		async titlePane(id: string, text: string): Promise<PantermControlResult> {
			const checked = validateTitle(text);
			if (!checked.ok) return checked;
			const metaErr = validateTmuxMetadataText(checked.text, "label");
			if (metaErr !== null) return metaErr;
			if (!TMUX_PANE_ID_RE.test(id)) return muxFailure("refused", `invalid tmux pane id '${id}'`);
			const snap = await fetchTmuxSnapshotData(ctx);
			if (!snap.ok) return snap;
			const pane = snap.data.panes.find((item) => item.paneId === id);
			if (pane === undefined) return muxFailure("refused", `no tmux pane '${id}' in this session`);
			if (snap.data.linkedWindows.has(pane.windowId)) {
				return muxFailure("refused", "refusing to label a pane inside a tmux window linked across multiple sessions");
			}
			const res = await tmux(["select-pane", "-t", id, "-T", checked.text]);
			if (!res.ok) return mapTmuxFailure(res);
			if (checked.text.length === 0) {
				await tmux(["set-option", "-pu", "-t", id, TMUX_LABEL_OPTION]);
			} else {
				const optRes = await tmux(["set-option", "-p", "-t", id, TMUX_LABEL_OPTION, checked.text]);
				if (!optRes.ok) return mapTmuxFailure(optRes);
			}
			return { ok: true };
		},

		send: (id, text) => sendTmuxKeys(ctx, id, text),
		subscribe: () => () => {},
		dispose() {
			tempFiles.dispose();
		},
	};

	return {
		client,
		self: { tabId: selfWindowId, paneId: coords.paneId },
	};
}
