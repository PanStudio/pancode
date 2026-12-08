// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { makeDirectorySync } from "../../../core/make-directory.js";
import { processBirthToken, processIdentityAlive } from "../../../core/process-identity.js";
import { safeResourceWrite } from "../../../core/safe-resource-write.js";
import { pancodeCacheDir } from "../../../core/xdg.js";
import { findPinnedProgram } from "../../../lib/programs/registry.js";
import {
	describeResolution,
	installRemedy,
	programStatus,
	resolveProgramBinary,
} from "../../../lib/programs/resolve.js";
import type { MuxContract } from "../contract.js";
import type { MuxPaneRef } from "../types.js";
import { posixHostRuntimeDir } from "../workspace/platform-posix.js";
import {
	createYaziEventStream,
	YAZI_DOCK_EVENT,
	YAZI_PICK_EVENT,
	YAZI_STREAM_POLL_MS,
	type YaziEvent,
	type YaziEventStream,
} from "./event-stream.js";
import { ensureYaziProfile, type YaziProfile, yaziProfileDir } from "./profile.js";

export type YaziSessionMode = "companion" | "chooser";
export type YaziProfileMode = "managed" | "user";

export interface YaziResolvedBinaries {
	yaziPath: string | null;
	yaPath: string | null;
	missingYaziDetail: string;
}

export interface YaziChooserResult {
	paths: ReadonlyArray<string>;
	cwd: string;
}

export interface YaziSessionSnapshot {
	mode: YaziSessionMode;
	paneId: string;
	paneCwd: string;
	instanceId: string | null;
	lastLineAt: number | null;
	streamPath: string | null;
	chooserPath: string | null;
}

export interface YaziSession {
	readonly mode: YaziSessionMode;
	readonly pane: Readonly<MuxPaneRef>;
	readonly token: string | null;
	readonly profile: Readonly<YaziProfile> | null;
	snapshot(): Readonly<YaziSessionSnapshot>;
	pushCwd(cwd: string): Promise<boolean>;
	/** Where the files tab is: open as its own tab, parked in the hidden tab, or gone. */
	visibility(): "visible" | "hidden" | "closed";
	/** Park the files tab out of sight; Yazi keeps running in its directory. Null on success, else why not. */
	hide(): Promise<string | null>;
	/** Restore a parked files tab to its own full-window tab without focusing it. Null on success, else why not. */
	show(): Promise<string | null>;
	/**
	 * Close the pane on the host and clean up its transport. Returns false (keeping
	 * monitoring and transport intact) if the host could not close a still-tracked pane;
	 * `detachOnUnreachable` stops local watchers during process teardown without deleting
	 * transport files that a surviving pane may still write to.
	 */
	close(options?: { detachOnUnreachable?: boolean }): Promise<boolean>;
}

export type YaziSessionOpenResult =
	| { status: "opened"; session: YaziSession }
	| { status: "missing-binary"; binary: "yazi" | "ya"; detail: string }
	| { status: "profile-error"; reason: string }
	| { status: "unavailable"; reason: string };

export interface YaziSessionOptions {
	mux: MuxContract;
	mode: YaziSessionMode;
	profileMode: YaziProfileMode;
	cwd: string;
	/** Start parked in the hidden tab so the tab bar never changes until the files tab is shown. */
	hidden?: boolean;
	onEvent: (event: YaziEvent) => void;
	onChooser: (result: YaziChooserResult) => void;
	onStopped?: (reason: string) => void;
	log?: (level: "debug" | "warning", message: string) => void;
	cacheDir?: string;
	sessionId?: string;
	pickToken?: string;
	pollMs?: number;
	resolveBinaries?: () => YaziResolvedBinaries;
	ensureProfile?: typeof ensureYaziProfile;
}

export function resolveYaziBinaries(): YaziResolvedBinaries {
	const entry = findPinnedProgram("yazi");
	const status = entry ? programStatus(entry) : null;
	// Resolve each pinned binary independently so `profile: user` can still run pinned yazi when
	// `ya` alone is absent, while `programStatus` keeps aggregate health strict for doctor/status
	// and `profile: managed` checks `yaPath` before launching.
	return {
		yaziPath: resolveProgramBinary("yazi").binaryPath,
		yaPath: resolveProgramBinary("ya").binaryPath,
		missingYaziDetail: status ? describeResolution(status) : "yazi is not in the pinned tool registry",
	};
}

function runYa(file: string, args: ReadonlyArray<string>, env: Readonly<NodeJS.ProcessEnv>): Promise<boolean> {
	return new Promise((resolve) => {
		const child = spawn(file, args, { env: { ...env }, stdio: "ignore" });
		child.once("error", () => resolve(false));
		child.once("exit", (code) => resolve(code === 0));
	});
}

function readOptional(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

/** Only old ownership records are candidates for crash recovery. Age alone never proves death. */
export const YAZI_STALE_TRANSPORT_MS = 24 * 60 * 60 * 1000;

/** Drop only transport sets whose recorded local owner is demonstrably dead. */
function sweepStaleTransportFiles(sessionsDir: string, now: number = Date.now()): number {
	let removed = 0;
	let entries: string[];
	try {
		entries = readdirSync(sessionsDir);
	} catch {
		return 0;
	}
	for (const name of entries) {
		if (!name.endsWith(".owner.json")) continue;
		const ownerPath = join(sessionsDir, name);
		try {
			if (now - statSync(ownerPath).mtimeMs <= YAZI_STALE_TRANSPORT_MS) continue;
			const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as Record<string, unknown> | null;
			if (
				owner?.version !== 1 ||
				typeof owner.host !== "string" ||
				typeof owner.pid !== "number" ||
				!Number.isSafeInteger(owner.pid) ||
				owner.pid <= 0 ||
				!(owner.birthToken === null || typeof owner.birthToken === "string")
			)
				continue;
			if (processIdentityAlive({ host: owner.host, pid: owner.pid, birthToken: owner.birthToken }) !== false) continue;
			const stem = join(sessionsDir, name.slice(0, -".owner.json".length));
			for (const suffix of [".stream", ".chooser", ".cwd"]) {
				if (!existsSync(`${stem}${suffix}`)) continue;
				rmSync(`${stem}${suffix}`, { force: true });
				removed += 1;
			}
			rmSync(ownerPath, { force: true });
		} catch {
			// Unknown owners and files still held open are not ours to reclaim.
		}
	}
	return removed;
}

/** Open one mux-hosted Yazi process and own its DDS or chooser-file transport. */
export async function createYaziSession(options: YaziSessionOptions): Promise<YaziSessionOpenResult> {
	const binaries = (options.resolveBinaries ?? resolveYaziBinaries)();
	if (!binaries.yaziPath) {
		return { status: "missing-binary", binary: "yazi", detail: binaries.missingYaziDetail };
	}
	if (options.profileMode === "managed" && !binaries.yaPath) {
		return {
			status: "missing-binary",
			binary: "ya",
			detail: `the files pane install is incomplete (missing ya); run \`${installRemedy("yazi")} --force\``,
		};
	}

	let cacheDir: string;
	let sessionsDir: string;
	const sessionId = options.sessionId ?? randomUUID();
	let managedProfile: ReturnType<typeof ensureYaziProfile> = null;
	try {
		cacheDir = options.cacheDir ?? pancodeCacheDir();
		sessionsDir = join(cacheDir, "yazi", "sessions");
		makeDirectorySync(sessionsDir);
		sweepStaleTransportFiles(sessionsDir);
		managedProfile =
			options.profileMode === "managed"
				? (options.ensureProfile ?? ensureYaziProfile)({
						yaPath: binaries.yaPath as string,
						profileDir: yaziProfileDir(cacheDir),
					})
				: null;
	} catch (error) {
		return {
			status: "unavailable",
			reason: `files pane could not prepare its transport directory: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (options.profileMode === "managed" && !managedProfile) {
		return { status: "profile-error", reason: "PanCode could not generate a valid files pane profile" };
	}

	const streamPath = join(sessionsDir, `${sessionId}.stream`);
	const chooserPath = join(sessionsDir, `${sessionId}.chooser`);
	const cwdPath = join(sessionsDir, `${sessionId}.cwd`);
	const ownerPath = join(sessionsDir, `${sessionId}.owner.json`);
	const token = options.mode === "companion" ? (options.pickToken ?? randomUUID()) : null;
	const socketPath = options.mux.detection().socketPath;
	const runtimeDir = process.platform !== "win32" && socketPath ? posixHostRuntimeDir(socketPath) : null;
	const env: Record<string, string> = {
		...(runtimeDir
			? {
					XDG_RUNTIME_DIR: runtimeDir,
					XDG_STATE_HOME: runtimeDir,
					PANCODE_PANE_XDG_STATE_HOME: runtimeDir,
					TMPDIR: runtimeDir,
				}
			: {}),
		...(managedProfile ? { YAZI_CONFIG_HOME: managedProfile.dir } : {}),
		...(token ? { PANCODE_YAZI_PICK_TOKEN: token } : {}),
	};
	let argv: ReadonlyArray<string>;
	let stdoutPath: string | undefined;
	try {
		if (options.mode === "companion") {
			writeFileSync(streamPath, "");
			argv = [
				binaries.yaziPath,
				"--local-events",
				`cd,${YAZI_PICK_EVENT},${YAZI_DOCK_EVENT}`,
				"--remote-events",
				`${YAZI_PICK_EVENT},${YAZI_DOCK_EVENT}`,
			];
			stdoutPath = streamPath;
		} else {
			writeFileSync(chooserPath, "");
			writeFileSync(cwdPath, "");
			argv = [binaries.yaziPath, options.cwd, "--chooser-file", chooserPath, "--cwd-file", cwdPath];
		}
	} catch (error) {
		for (const path of [streamPath, chooserPath, cwdPath]) {
			try {
				rmSync(path, { force: true });
			} catch {
				// Best-effort cleanup of partially written transport files.
			}
		}
		return {
			status: "unavailable",
			reason: `files pane could not prepare its transport files: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	// Transport files are per session and worthless once it ends: a pick has
	// already been consumed by the bridge, and a chooser file has been read.
	// Removing them here is what keeps `<cache>/yazi/sessions` from growing by
	// three files per open for the life of the install.
	const removeTransportFiles = (): void => {
		let removed = true;
		for (const path of [streamPath, chooserPath, cwdPath]) {
			try {
				rmSync(path, { force: true });
			} catch {
				removed = false;
				// Windows refuses while the pane's Yazi still writes the stream; close()
				// tries again once the pane is gone, and the stale sweep after that.
			}
		}
		if (removed) {
			try {
				rmSync(ownerPath, { force: true });
			} catch {
				// A leftover receipt is reclaimed after this owner exits.
			}
		}
	};

	let pane: MuxPaneRef | null;
	try {
		safeResourceWrite(
			ownerPath,
			JSON.stringify({
				version: 1,
				host: hostname(),
				pid: process.pid,
				birthToken: processBirthToken(),
			}),
			{ mode: 0o600, durable: false },
		);
		pane = await options.mux.openUtilityPane({
			argv,
			cwd: options.cwd,
			label: "files",
			name: "files",
			title: "files",
			purpose: "files",
			// Dedicated full-window `files` tab (or parked with `homeTabName: "files"` when pre-warmed hidden).
			where: options.hidden ? "background" : "tab",
			tab: "files",
			...(Object.keys(env).length > 0 ? { env } : {}),
			...(stdoutPath ? { stdoutPath } : {}),
		});
	} catch (error) {
		removeTransportFiles();
		return {
			status: "unavailable",
			reason: `files pane could not open: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (!pane) {
		removeTransportFiles();
		return { status: "unavailable", reason: "the pane host refused to open the files pane" };
	}

	let currentPane: MuxPaneRef = pane;
	let paneCwd = options.cwd;
	let instanceId: string | null = null;
	let stream: YaziEventStream | null = null;
	let chooserTimer: NodeJS.Timeout | null = null;
	let stopped = false;
	const applyMovedRef = (ref: MuxPaneRef): void => {
		currentPane = { ...ref, workspaceId: ref.workspaceId || currentPane.workspaceId };
	};
	const unsubscribeMoved = options.mux.onPaneMoved?.((move) => {
		if (move.previousPaneId === currentPane.paneId || move.ref.paneId === currentPane.paneId) {
			applyMovedRef(move.ref);
		}
	});
	const refreshPane = (): MuxPaneRef | null => {
		const found = options.mux.list().find((record) => record.ref.paneId === currentPane.paneId);
		if (found) currentPane = found.ref;
		return found ? currentPane : null;
	};
	const alive = (): boolean => refreshPane() !== null;
	let unsubscribeGone: (() => void) | undefined;
	const stop = (reason: string): void => {
		if (stopped) return;
		stopped = true;
		unsubscribeMoved?.();
		unsubscribeGone?.();
		if (chooserTimer) clearInterval(chooserTimer);
		chooserTimer = null;
		options.onStopped?.(reason);
		removeTransportFiles();
	};

	let pollChooser: (() => void) | null = null;
	if (options.mode === "companion") {
		stream = createYaziEventStream({
			path: streamPath,
			isAlive: alive,
			...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
			...(options.log ? { log: options.log } : {}),
			onEvent: (event) => {
				if (event.kind === "cd") {
					paneCwd = event.cwd;
					instanceId = event.sender;
				}
				options.onEvent(event);
			},
		});
		void stream.done.then((reason) => {
			// A stream that ended on its own means the pane is gone or the file
			// was lost; either way the session is over and says so.
			stop(reason);
		});
	} else {
		pollChooser = (): void => {
			if (stopped || alive()) return;
			const raw = readOptional(chooserPath);
			const cwd = readOptional(cwdPath).trim() || paneCwd;
			paneCwd = cwd;
			const paths = raw.length === 0 ? [] : raw.split("\n").filter((path) => path.length > 0);
			options.onChooser({ paths, cwd });
			stop("pane-gone");
		};
		chooserTimer = setInterval(pollChooser, options.pollMs ?? YAZI_STREAM_POLL_MS);
		chooserTimer.unref();
	}
	unsubscribeGone = options.mux.onPaneGone?.((record) => {
		if (stopped || record.ref.paneId !== currentPane.paneId) return;
		if (options.mode === "companion") {
			stream?.stop("pane-gone");
			stop("pane-gone");
		} else {
			pollChooser?.();
		}
	});

	const session: YaziSession = {
		mode: options.mode,
		get pane(): Readonly<MuxPaneRef> {
			return currentPane;
		},
		token,
		profile: managedProfile,
		snapshot: () => ({
			mode: options.mode,
			paneId: currentPane.paneId,
			paneCwd,
			instanceId,
			lastLineAt: stream?.stats().lastLineAt ?? null,
			streamPath: options.mode === "companion" ? streamPath : null,
			chooserPath: options.mode === "chooser" ? chooserPath : null,
		}),
		async pushCwd(cwd: string): Promise<boolean> {
			if (!instanceId || !binaries.yaPath) return false;
			const pushed = await runYa(binaries.yaPath, ["emit-to", instanceId, "cd", cwd], {
				...process.env,
				...env,
			});
			return pushed;
		},
		visibility: () => {
			if (!alive()) return "closed";
			return options.mux.isParked(currentPane.paneId) ? "hidden" : "visible";
		},
		async hide(): Promise<string | null> {
			if (!alive()) return "the files tab is closed";
			if (options.mux.isParked(currentPane.paneId)) return null;
			const parked = await options.mux.parkPane(currentPane.paneId);
			if (parked === null) {
				refreshPane();
				return "the files tab did not hide: the pane host refused";
			}
			applyMovedRef(parked);
			refreshPane();
			return null;
		},
		async show(): Promise<string | null> {
			if (!alive()) return "the files tab is closed";
			if (!options.mux.isParked(currentPane.paneId)) return null;
			let reason: string | null = null;
			const woken = await options.mux.wakePane(currentPane.paneId, {
				onRefused: (message) => {
					reason = message;
				},
			});
			if (!woken.ok) {
				refreshPane();
				return `the files tab stayed hidden: ${reason ?? "the pane host refused"}`;
			}
			applyMovedRef(woken.ref);
			refreshPane();
			return null;
		},
		async close(closeOptions?: { detachOnUnreachable?: boolean }): Promise<boolean> {
			if (stopped) return true;
			const closed = await options.mux.closePane(currentPane.paneId);
			if (!closed && alive()) {
				if (closeOptions?.detachOnUnreachable) {
					// Process teardown: stop local watchers without removing transport files
					// while the remote pane is not confirmed closed; stale sweep reclaims them
					// after this process exits.
					stopped = true;
					unsubscribeMoved?.();
					unsubscribeGone?.();
					stream?.stop();
					if (chooserTimer) clearInterval(chooserTimer);
					chooserTimer = null;
				}
				return false;
			}
			stream?.stop();
			stop("stopped");
			removeTransportFiles();
			return true;
		},
	};
	return { status: "opened", session };
}
