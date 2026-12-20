// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Capability-gated Zellij 0.40+ multiplexer adapter implementing the polling
 * `PantermClient` contract over `runCommandVector("zellij", ["--session", S, "action", ...])`.
 *
 * Fail-closed design:
 * - Never relies on inherited `ZELLIJ*` env (scrubbed by `safe-exec`); always passes
 *   `--session S` and preserves XDG/Zellij runtime directories via minimal `baseEnv`.
 * - Parses bounded `dump-layout` KDL, excluding plugin panes.
 * - Uses native `zt:<digits>` / `zp:<digits>` IDs when reported; otherwise encodes
 *   128-bit nonce + base64url ownership tags in pane/tab markers and diffs before/after
 *   dumps to prove exact creation.
 * - Refuses focus-only `rename-tab`, `rename-pane`, `close-tab`, `close-pane`, and
 *   `write-chars` unless explicit stable-ID targeting flags are probed and verified.
 */

import { randomBytes } from "node:crypto";
import type {
	PantermControlFailure,
	PantermControlResult,
	PantermOpenTabRequest,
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
	runMuxCli,
	validateLaunch,
	validateTitle,
} from "./common.js";
import {
	buildZellijSinglePaneLayout,
	decodeZellijPaneMarker,
	decodeZellijTabMarker,
	encodeZellijPaneMarker,
	encodeZellijTabName,
	type ParsedZellijPane,
	type ParsedZellijTab,
	parseZellijLayout,
} from "./zellij-layout.js";

const ZELLIJ_SESSION_NAME_RE = /^[A-Za-z0-9._:@/+~][A-Za-z0-9._:@/+~-]{0,127}$/u;
const DECIMAL_RE = /^\d+$/u;
const NATIVE_TAB_ID_RE = /^zt:(\d+)$/u;
const NATIVE_PANE_ID_RE = /^zp:(\d+)$/u;

interface ZellijCapabilities {
	readonly newTabLayout: boolean;
	readonly newPane: boolean;
	readonly goToTabName: boolean;
	readonly goToTabNameDashDash: boolean;
	readonly renameTabById: boolean;
	readonly closeTabById: boolean;
	readonly closePaneById: boolean;
	readonly writeCharsById: boolean;
}

interface ResolvedTab {
	readonly id: string;
	readonly rawName: string;
	readonly displayTitle: string;
	readonly focus: boolean;
	readonly tag: string | undefined;
	readonly panes: ReadonlyArray<ResolvedPane>;
}

interface ResolvedPane {
	readonly id: string;
	readonly tabId: string;
	readonly rawName: string;
	readonly title: string;
	readonly cwd: string;
	readonly focus: boolean;
	readonly tag: string | undefined;
	readonly role: "r" | "s" | undefined;
	readonly nativeId: string | undefined;
	readonly raw: ParsedZellijPane;
}

interface ResolvedSnapshot {
	readonly tabs: ReadonlyArray<ResolvedTab>;
	readonly tabNameCounts: ReadonlyMap<string, number>;
}

function hasZellijSignal(env: NodeJS.ProcessEnv): boolean {
	const sessionName = env.ZELLIJ_SESSION_NAME?.trim();
	if (sessionName && sessionName.length > 0) return true;
	const zellij = env.ZELLIJ?.trim().toLowerCase();
	return zellij !== undefined && zellij.length > 0 && zellij !== "0" && zellij !== "false";
}

function isValidSessionName(name: string): boolean {
	return name.length > 0 && !name.startsWith("-") && ZELLIJ_SESSION_NAME_RE.test(name);
}

function mapZellijFailure(res: Extract<MuxCliResult, { readonly ok: false }>): PantermControlFailure {
	if (res.kind === "timeout" || res.kind === "not-found") return muxFailure(res.kind, res.error);
	if (/no active zellij session|session .* not found|no such session|connection refused/iu.test(res.stderr)) {
		return muxFailure("not-running", res.error);
	}
	if (/unknown|unrecognized|invalid|usage:/iu.test(res.stderr)) {
		return muxFailure("refused", res.error);
	}
	return muxFailure("failed", res.error);
}

function resolveSnapshot(
	tabs: ReadonlyArray<ParsedZellijTab>,
): { readonly ok: true; readonly snapshot: ResolvedSnapshot } | PantermControlFailure {
	const seenTabIds = new Set<string>();
	const seenPaneIds = new Set<string>();
	const seenTabNonces = new Set<string>();
	const seenPaneNonces = new Set<string>();
	const tabNameCounts = new Map<string, number>();
	const resolvedTabs: ResolvedTab[] = [];

	for (let tabIndex = 0; tabIndex < tabs.length; tabIndex += 1) {
		const tab = tabs[tabIndex];
		if (tab === undefined) continue;
		tabNameCounts.set(tab.name, (tabNameCounts.get(tab.name) ?? 0) + 1);

		const tabMarker = decodeZellijTabMarker(tab.name);
		if (tabMarker !== null) {
			if (seenTabNonces.has(tabMarker.nonce)) {
				return muxFailure("failed", "duplicate zellij tab marker nonce detected");
			}
			seenTabNonces.add(tabMarker.nonce);
		}
		const tabId =
			tab.nativeId !== undefined
				? `zt:${tab.nativeId}`
				: tabMarker !== null
					? `zt:${tabMarker.nonce}`
					: `zsnap-t:${tabIndex}`;
		if (seenTabIds.has(tabId)) {
			return muxFailure("failed", `duplicate zellij tab id '${tabId}'`);
		}
		seenTabIds.add(tabId);

		const resolvedPanes: ResolvedPane[] = [];
		const rootTags = new Set<string>();
		for (let paneIndex = 0; paneIndex < tab.panes.length; paneIndex += 1) {
			const pane = tab.panes[paneIndex];
			if (pane === undefined) continue;
			const looksMarked = pane.name.startsWith("pc-mux-p:");
			const paneMarker = decodeZellijPaneMarker(pane.name);
			if (looksMarked && paneMarker === null) {
				return muxFailure("failed", "malformed zellij pane ownership marker detected");
			}
			if (paneMarker !== null) {
				if (seenPaneNonces.has(paneMarker.nonce)) {
					return muxFailure("failed", "duplicate zellij pane marker nonce detected");
				}
				seenPaneNonces.add(paneMarker.nonce);
			}
			const paneId =
				pane.nativeId !== undefined
					? `zp:${pane.nativeId}`
					: paneMarker !== null
						? `zp:${paneMarker.nonce}`
						: `zsnap-p:${tabIndex}:${paneIndex}`;
			if (seenPaneIds.has(paneId)) {
				return muxFailure("failed", `duplicate zellij pane id '${paneId}'`);
			}
			seenPaneIds.add(paneId);
			if (paneMarker !== null && paneMarker.role === "r" && paneMarker.tag !== undefined) {
				rootTags.add(paneMarker.tag);
			}
			resolvedPanes.push({
				id: paneId,
				tabId,
				rawName: pane.name,
				title: paneMarker !== null ? "" : pane.name,
				cwd: pane.cwd,
				focus: pane.focus,
				tag: paneMarker?.tag,
				role: paneMarker?.role,
				nativeId: pane.nativeId,
				raw: pane,
			});
		}

		if (rootTags.size > 1) {
			return muxFailure("failed", "conflicting root pane tags inside zellij tab");
		}
		const tabTag =
			(tabMarker !== null || tab.nativeId !== undefined) && rootTags.size === 1 ? [...rootTags][0] : undefined;
		resolvedTabs.push({
			id: tabId,
			rawName: tab.name,
			displayTitle: tabMarker !== null ? tabMarker.displayTitle : tab.name,
			focus: tab.focus,
			tag: tabTag,
			panes: resolvedPanes,
		});
	}
	return { ok: true, snapshot: { tabs: resolvedTabs, tabNameCounts } };
}

function sameArgList(actual: ReadonlyArray<string>, expected: ReadonlyArray<string>): boolean {
	if (actual.length !== expected.length) return false;
	for (let i = 0; i < actual.length; i += 1) {
		if (actual[i] !== expected[i]) return false;
	}
	return true;
}

async function discoverZellijSession(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<string | null> {
	const explicit = env.ZELLIJ_SESSION_NAME?.trim();
	if (explicit !== undefined && explicit.length > 0) {
		return isValidSessionName(explicit) ? explicit : null;
	}
	if (!hasZellijSignal(env)) return null;
	const help = await runMuxCli("zellij", ["list-sessions", "--help"], { env, platform, timeoutMs: 2_000 });
	if (!help.ok) return null;
	const args = ["list-sessions"];
	if (/--no-formatting\b/u.test(help.stdout)) args.push("--no-formatting");
	if (/--short\b/u.test(help.stdout)) args.push("--short");
	else return null;
	const listed = await runMuxCli("zellij", args, { env, platform, timeoutMs: 2_000 });
	if (!listed.ok) return null;
	const sessions = listed.stdout
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (sessions.length !== 1 || sessions[0] === undefined) return null;
	return isValidSessionName(sessions[0]) ? sessions[0] : null;
}

export interface ZellijMuxClientOptions {
	readonly env: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
}

/**
 * Probes the caller's Zellij session and CLI capabilities, parses initial
 * `dump-layout` KDL, resolves `self` strictly from a matching reported numeric
 * `ZELLIJ_PANE_ID` (else null), and returns a fail-closed `MuxClient` + `self`.
 */
export async function createZellijMuxClient(options: ZellijMuxClientOptions): Promise<MuxBoundClient | null> {
	const platform = options.platform ?? process.platform;
	const sessionName = await discoverZellijSession(options.env, platform);
	if (sessionName === null) return null;

	const action = (args: ReadonlyArray<string>, timeoutMs?: number): Promise<MuxCliResult> =>
		runMuxCli("zellij", ["--session", sessionName, "action", ...args], {
			env: options.env,
			platform,
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
		});

	const [
		dumpHelp,
		queryNamesHelp,
		newTabHelp,
		newPaneHelp,
		goToTabHelp,
		renameTabHelp,
		closeTabHelp,
		closePaneHelp,
		writeCharsHelp,
	] = await Promise.all([
		action(["dump-layout", "--help"], 2_000),
		action(["query-tab-names", "--help"], 2_000),
		action(["new-tab", "--help"], 2_000),
		action(["new-pane", "--help"], 2_000),
		action(["go-to-tab-name", "--help"], 2_000),
		action(["rename-tab", "--help"], 2_000),
		action(["close-tab", "--help"], 2_000),
		action(["close-pane", "--help"], 2_000),
		action(["write-chars", "--help"], 2_000),
	]);
	if (!dumpHelp.ok || !queryNamesHelp.ok) return null;

	const caps: ZellijCapabilities = {
		newTabLayout:
			newTabHelp.ok &&
			/--name\b/u.test(newTabHelp.stdout) &&
			/--cwd\b/u.test(newTabHelp.stdout) &&
			/--layout\b/u.test(newTabHelp.stdout),
		newPane:
			newPaneHelp.ok &&
			/--direction\b/u.test(newPaneHelp.stdout) &&
			/--cwd\b/u.test(newPaneHelp.stdout) &&
			/--name\b/u.test(newPaneHelp.stdout) &&
			/--close-on-exit\b/u.test(newPaneHelp.stdout),
		goToTabName: goToTabHelp.ok,
		goToTabNameDashDash: goToTabHelp.ok && /\b--\b/u.test(goToTabHelp.stdout),
		renameTabById: renameTabHelp.ok && /--tab-id\b/u.test(renameTabHelp.stdout),
		closeTabById: closeTabHelp.ok && /--tab-id\b/u.test(closeTabHelp.stdout),
		closePaneById: closePaneHelp.ok && /--pane-id\b/u.test(closePaneHelp.stdout),
		writeCharsById: writeCharsHelp.ok && /--pane-id\b/u.test(writeCharsHelp.stdout),
	};

	const fetchResolved = async (): Promise<
		{ readonly ok: true; readonly snapshot: ResolvedSnapshot } | PantermControlFailure
	> => {
		const [dumpRes, namesRes] = await Promise.all([action(["dump-layout"]), action(["query-tab-names"])]);
		if (!dumpRes.ok) return mapZellijFailure(dumpRes);
		if (!namesRes.ok) return mapZellijFailure(namesRes);
		const parsed = parseZellijLayout(dumpRes.stdout);
		if (!parsed.ok) return muxFailure("failed", parsed.error);
		return resolveSnapshot(parsed.layout.tabs);
	};

	const initial = await fetchResolved();
	if (!initial.ok) return null;

	// Resolve self ONLY when numeric ZELLIJ_PANE_ID matches a reported pane nativeId.
	const rawSelfPane = options.env.ZELLIJ_PANE_ID?.trim();
	let selfTabId: string | null = null;
	let selfPaneId: string | null = null;
	if (rawSelfPane !== undefined && DECIMAL_RE.test(rawSelfPane)) {
		for (const tab of initial.snapshot.tabs) {
			const match = tab.panes.find((pane) => pane.nativeId === rawSelfPane);
			if (match !== undefined) {
				selfTabId = tab.id;
				selfPaneId = match.id;
				break;
			}
		}
	}

	const tempFiles = createPrivateTempFileStore("mux-launch");

	const buildEnvCommand = (
		launch: ReturnType<typeof validateLaunch> & { readonly ok: true },
	):
		| {
				readonly ok: true;
				readonly args: ReadonlyArray<string>;
				readonly envFilePath: string | null;
		  }
		| PantermControlFailure => {
		const { program, args, publicEnv, sensitiveEnv } = launch.launch;
		if (sensitiveEnv.length > 0) {
			if (!isNodeProgram(program)) {
				return muxFailure("refused", "zellij cannot securely pass sensitive launch variables to non-Node programs");
			}
			if (publicEnv.length > 0 && program.includes("=")) {
				return muxFailure("refused", "program path containing '=' cannot be launched through /usr/bin/env");
			}
			const written = tempFiles.write("zj-env", ".env", formatSensitiveEnvFile(sensitiveEnv));
			if (!written.ok) return written;
			const vector = buildNodeEnvFileVector(
				program,
				args,
				written.filePath,
				sensitiveEnv.map(([k]) => k),
				publicEnv,
			);
			// Strip leading "/usr/bin/env" since callers pass command="/usr/bin/env" separately.
			return { ok: true, args: vector.slice(1), envFilePath: written.filePath };
		}
		if (publicEnv.length > 0) {
			if (program.includes("=")) {
				return muxFailure("refused", "program path containing '=' cannot be launched through /usr/bin/env");
			}
			return {
				ok: true,
				args: [...publicEnv.map(([k, v]) => `${k}=${v}`), program, ...args],
				envFilePath: null,
			};
		}
		return { ok: true, args: ["--", program, ...args], envFilePath: null };
	};

	const focusTabByUniqueName = async (
		rawName: string,
		tabNameCounts: ReadonlyMap<string, number>,
	): Promise<PantermControlResult> => {
		if (!caps.goToTabName) return muxUnsupported("zellij", "focusing tabs");
		if (rawName.length === 0 || tabNameCounts.get(rawName) !== 1) {
			return muxFailure("refused", "zellij can only focus a tab with a unique non-empty name");
		}
		if (rawName.startsWith("-") && !caps.goToTabNameDashDash) {
			return muxFailure("refused", "zellij cannot safely target a tab name starting with '-'");
		}
		const args = rawName.startsWith("-") ? ["go-to-tab-name", "--", rawName] : ["go-to-tab-name", rawName];
		const res = await action(args);
		return res.ok ? { ok: true } : mapZellijFailure(res);
	};

	const client: MuxClient = {
		mux: "zellij",

		async list(): Promise<PantermControlResult<{ surfaces: ReadonlyArray<MuxSurface> }>> {
			const snap = await fetchResolved();
			if (!snap.ok) return snap;
			const surfaces: MuxSurface[] = [];
			for (const tab of snap.snapshot.tabs) {
				surfaces.push({
					id: tab.id,
					kind: "tab",
					tabId: tab.id,
					title: tab.displayTitle,
					cwd: "",
					pid: null,
					focused: tab.focus,
					...(tab.tag !== undefined ? { tag: tab.tag } : {}),
				});
				for (const pane of tab.panes) {
					surfaces.push({
						id: pane.id,
						kind: "pane",
						tabId: tab.id,
						title: pane.title,
						cwd: pane.cwd,
						pid: null,
						focused: pane.focus,
						...(pane.tag !== undefined ? { tag: pane.tag } : {}),
					});
				}
			}
			return { ok: true, surfaces };
		},

		layout: async () => muxUnsupported("zellij", "pane geometry"),

		async open(request: PantermOpenTabRequest): Promise<PantermControlResult<{ tabId: string; paneId: string }>> {
			if (request.hidden === true) return muxUnsupported("zellij", "hidden tabs");
			if (!caps.newTabLayout) return muxUnsupported("zellij", "opening tabs");
			const validated = validateLaunch(request);
			if (!validated.ok) return validated;
			const { launch } = validated;
			let displayTitle = "";
			if (request.title !== undefined && request.title.length > 0) {
				const checked = validateTitle(request.title);
				if (!checked.ok) return checked;
				displayTitle = checked.text;
			}
			if (displayTitle.startsWith("-")) {
				return muxFailure("refused", "zellij tab title cannot start with '-'");
			}

			const before = await fetchResolved();
			if (!before.ok) return before;
			const priorFocused = before.snapshot.tabs.find((tab) => tab.focus);
			if (
				priorFocused === undefined ||
				priorFocused.rawName.length === 0 ||
				before.snapshot.tabNameCounts.get(priorFocused.rawName) !== 1 ||
				(priorFocused.rawName.startsWith("-") && !caps.goToTabNameDashDash) ||
				!caps.goToTabName
			) {
				return muxFailure(
					"refused",
					"zellij cannot open a tab safely because the current tab cannot be uniquely restored by name",
				);
			}

			const tabNonce = randomBytes(16).toString("hex");
			const paneNonce = randomBytes(16).toString("hex");
			const rawTabName = encodeZellijTabName(displayTitle, tabNonce);
			const paneMarker = encodeZellijPaneMarker("r", paneNonce, launch.tag);

			const builtCmd = buildEnvCommand(validated);
			if (!builtCmd.ok) return builtCmd;

			const kdl = buildZellijSinglePaneLayout({
				name: paneMarker,
				command: "/usr/bin/env",
				args: builtCmd.args,
				...(launch.cwd.length > 0 ? { cwd: launch.cwd } : {}),
			});
			const layoutFile = tempFiles.write("zj-layout", ".kdl", kdl);
			if (!layoutFile.ok) {
				if (builtCmd.envFilePath !== null) tempFiles.removeNow(builtCmd.envFilePath);
				return layoutFile;
			}

			const openArgs = ["new-tab", "--name", rawTabName];
			if (launch.cwd.length > 0) openArgs.push("--cwd", launch.cwd);
			openArgs.push("--layout", layoutFile.filePath);

			let openRes: MuxCliResult;
			try {
				openRes = await action(openArgs);
			} finally {
				tempFiles.removeNow(layoutFile.filePath);
			}
			if (!openRes.ok) {
				if (builtCmd.envFilePath !== null) tempFiles.removeNow(builtCmd.envFilePath);
				return mapZellijFailure(openRes);
			}

			// Restore previous focused tab before verifying the post-open dump.
			await focusTabByUniqueName(priorFocused.rawName, before.snapshot.tabNameCounts);

			const after = await fetchResolved();
			if (!after.ok) return after;
			const beforeTabIds = new Set(before.snapshot.tabs.map((tab) => tab.id));
			const beforePaneIds = new Set(before.snapshot.tabs.flatMap((tab) => tab.panes.map((pane) => pane.id)));

			const matchingTabs = after.snapshot.tabs.filter((tab) => tab.rawName === rawTabName && !beforeTabIds.has(tab.id));
			if (matchingTabs.length !== 1 || matchingTabs[0] === undefined) {
				return muxFailure("failed", "zellij new-tab did not produce a unique matching tab in dump-layout");
			}
			const createdTab = matchingTabs[0];
			const matchingPanes = createdTab.panes.filter((pane) => pane.rawName === paneMarker && !beforePaneIds.has(pane.id));
			if (matchingPanes.length !== 1 || matchingPanes[0] === undefined) {
				return muxFailure("failed", "zellij new-tab did not produce a unique matching leaf pane in dump-layout");
			}
			const createdPane = matchingPanes[0];
			if (createdPane.raw.command !== undefined && createdPane.raw.command !== "/usr/bin/env") {
				return muxFailure("failed", "zellij new-tab pane command did not match requested launcher");
			}
			if (createdPane.raw.args !== undefined && !sameArgList(createdPane.raw.args, builtCmd.args)) {
				return muxFailure("failed", "zellij new-tab pane arguments did not match requested launcher");
			}
			if (launch.cwd.length > 0 && createdPane.cwd.length > 0 && createdPane.cwd !== launch.cwd) {
				return muxFailure("failed", "zellij new-tab pane cwd did not match requested cwd");
			}
			return { ok: true, tabId: createdTab.id, paneId: createdPane.id };
		},

		async split(request: PantermSplitRequest): Promise<PantermControlResult<{ paneId: string }>> {
			if (!caps.newPane) return muxUnsupported("zellij", "splitting panes");
			if (request.direction !== "right" && request.direction !== "down") {
				return muxFailure("refused", "split direction must be 'right' or 'down'");
			}
			if (request.ratio !== undefined) return muxUnsupported("zellij", "split ratio");
			const validated = validateLaunch(request);
			if (!validated.ok) return validated;
			const { launch } = validated;

			const before = await fetchResolved();
			if (!before.ok) return before;
			const targetId = request.target?.trim() || selfPaneId;
			if (!targetId) {
				return muxFailure("refused", "zellij does not know self pane id; cannot verify active split anchor");
			}
			const focusedTab = before.snapshot.tabs.find((tab) => tab.focus);
			const focusedPane = focusedTab?.panes.find((pane) => pane.focus);
			if (focusedTab === undefined || focusedPane === undefined) {
				return muxFailure("refused", "zellij layout has no active anchor pane to split");
			}
			const anchorMatches = focusedPane.id === targetId || (focusedTab.id === targetId && focusedTab.panes.length === 1);
			if (!anchorMatches) {
				return muxFailure(
					"refused",
					"zellij can only split the currently focused pane; arbitrary split targets are not supported on zellij",
				);
			}

			const paneNonce = randomBytes(16).toString("hex");
			const paneMarker = encodeZellijPaneMarker("s", paneNonce, launch.tag);
			const builtCmd = buildEnvCommand(validated);
			if (!builtCmd.ok) return builtCmd;

			const splitArgs = ["new-pane", "--direction", request.direction];
			if (launch.cwd.length > 0) splitArgs.push("--cwd", launch.cwd);
			splitArgs.push("--name", paneMarker, "--close-on-exit", "--", "/usr/bin/env", ...builtCmd.args);

			const splitRes = await action(splitArgs);
			if (!splitRes.ok) {
				if (builtCmd.envFilePath !== null) tempFiles.removeNow(builtCmd.envFilePath);
				return mapZellijFailure(splitRes);
			}

			const after = await fetchResolved();
			if (!after.ok) return after;
			const beforePaneIds = new Set(before.snapshot.tabs.flatMap((tab) => tab.panes.map((pane) => pane.id)));
			const afterTab = after.snapshot.tabs.find((tab) => tab.id === focusedTab.id);
			if (afterTab === undefined) {
				return muxFailure("failed", "zellij anchor tab disappeared after split");
			}
			const newMatches = afterTab.panes.filter((pane) => pane.rawName === paneMarker && !beforePaneIds.has(pane.id));
			if (newMatches.length !== 1 || newMatches[0] === undefined) {
				return muxFailure("failed", "zellij new-pane did not produce a unique matching leaf pane in dump-layout");
			}
			const createdPane = newMatches[0];
			if (createdPane.raw.command !== undefined && createdPane.raw.command !== "/usr/bin/env") {
				return muxFailure("failed", "zellij new-pane command did not match requested launcher");
			}
			if (createdPane.raw.args !== undefined && !sameArgList(createdPane.raw.args, builtCmd.args)) {
				return muxFailure("failed", "zellij new-pane arguments did not match requested launcher");
			}
			return { ok: true, paneId: createdPane.id };
		},

		async close(id: string): Promise<PantermControlResult> {
			const tabMatch = NATIVE_TAB_ID_RE.exec(id);
			if (tabMatch !== null && caps.closeTabById && tabMatch[1] !== undefined) {
				const snap = await fetchResolved();
				if (!snap.ok) return snap;
				if (!snap.snapshot.tabs.some((tab) => tab.id === id)) {
					return muxFailure("refused", `no zellij tab '${id}'`);
				}
				const res = await action(["close-tab", "--tab-id", tabMatch[1]]);
				return res.ok ? { ok: true } : mapZellijFailure(res);
			}
			const paneMatch = NATIVE_PANE_ID_RE.exec(id);
			if (paneMatch !== null && caps.closePaneById && paneMatch[1] !== undefined) {
				const snap = await fetchResolved();
				if (!snap.ok) return snap;
				if (!snap.snapshot.tabs.some((tab) => tab.panes.some((pane) => pane.id === id))) {
					return muxFailure("refused", `no zellij pane '${id}'`);
				}
				const res = await action(["close-pane", "--pane-id", paneMatch[1]]);
				return res.ok ? { ok: true } : mapZellijFailure(res);
			}
			return muxUnsupported("zellij", "closing surfaces");
		},

		hide: async () => muxUnsupported("zellij", "hiding tabs"),
		show: async () => muxUnsupported("zellij", "showing hidden tabs"),
		resize: async () => muxUnsupported("zellij", "resizing panes"),

		async focus(id: string): Promise<PantermControlResult> {
			const snap = await fetchResolved();
			if (!snap.ok) return snap;
			const directTab = snap.snapshot.tabs.find((tab) => tab.id === id);
			if (directTab !== undefined) {
				return await focusTabByUniqueName(directTab.rawName, snap.snapshot.tabNameCounts);
			}
			for (const tab of snap.snapshot.tabs) {
				const pane = tab.panes.find((item) => item.id === id);
				if (pane === undefined) continue;
				if (!pane.focus) {
					return muxUnsupported("zellij", "focusing an inactive pane");
				}
				return await focusTabByUniqueName(tab.rawName, snap.snapshot.tabNameCounts);
			}
			return muxFailure("refused", `no zellij surface '${id}'`);
		},

		async title(id: string, text: string): Promise<PantermControlResult> {
			const checked = validateTitle(text);
			if (!checked.ok) return checked;
			const tabMatch = NATIVE_TAB_ID_RE.exec(id);
			if (tabMatch !== null && caps.renameTabById && tabMatch[1] !== undefined) {
				if (checked.text.length === 0) return muxUnsupported("zellij", "resetting automatic tab title");
				const snap = await fetchResolved();
				if (!snap.ok) return snap;
				if (!snap.snapshot.tabs.some((tab) => tab.id === id)) {
					return muxFailure("refused", `no zellij tab '${id}'`);
				}
				const res = await action(["rename-tab", "--tab-id", tabMatch[1], "--", checked.text]);
				return res.ok ? { ok: true } : mapZellijFailure(res);
			}
			return muxUnsupported("zellij", "renaming tabs");
		},

		async send(id: string, text: string): Promise<PantermControlResult> {
			if (text.length === 0 || text.includes("\0")) {
				return muxFailure("refused", "send text must be non-empty and cannot contain NUL bytes");
			}
			const paneMatch = NATIVE_PANE_ID_RE.exec(id);
			if (paneMatch !== null && caps.writeCharsById && paneMatch[1] !== undefined) {
				const snap = await fetchResolved();
				if (!snap.ok) return snap;
				if (!snap.snapshot.tabs.some((tab) => tab.panes.some((pane) => pane.id === id))) {
					return muxFailure("refused", `no zellij pane '${id}'`);
				}
				const res = await action(["write-chars", "--pane-id", paneMatch[1], "--", text]);
				return res.ok ? { ok: true } : mapZellijFailure(res);
			}
			return muxUnsupported("zellij", "sending input");
		},

		subscribe: () => () => {},
		dispose() {
			tempFiles.dispose();
		},
	};

	return {
		client,
		self: { tabId: selfTabId, paneId: selfPaneId },
	};
}
