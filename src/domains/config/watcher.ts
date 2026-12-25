// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type FSWatcher, realpathSync, statSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { settingsPath } from "../../core/config.js";
import { writeDiagnostic } from "../../core/diagnostics.js";
import { sha256Hex } from "../../core/hash.js";
import { projectSettingsPath } from "../../core/settings-layers.js";
import { workspaceTrustDirectory } from "../../core/workspace-trust.js";

type WatcherCallback = (raw: { at: number }) => void;

export interface ConfigWatcher {
	reconcile(): void;
	stop(): void;
}

const PROJECT_DIR_POLL_MS = 250;

const SETUP_FAILURE_REASONS: Record<string, string> = {
	EMFILE: "too many open files",
	ENOSPC: "file watch limit reached",
	EACCES: "permission denied",
	EPERM: "permission denied",
};

let setupFailureReported = false;

/**
 * Q5: a raw `console.error` here printed a full Node stack over the TUI frame
 * and onto `run`/`acp` stderr. The trigger is environmental (an inotify-exhausted
 * host), so the operator gets one line per process through the diagnostic
 * channel, which the TUI renders as a notice; the stack stays behind
 * PANCODE_CONFIG_DEBUG=1.
 */
function reportSetupFailure(err: unknown): void {
	if (process.env.PANCODE_CONFIG_DEBUG === "1") {
		const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
		writeDiagnostic(`[pancode:config] watcher setup failed: ${detail}`);
	}
	if (setupFailureReported) return;
	setupFailureReported = true;
	const code = (err as NodeJS.ErrnoException | null)?.code;
	const known = code !== undefined ? SETUP_FAILURE_REASONS[code] : undefined;
	const firstLine = (err instanceof Error ? err.message : String(err)).split("\n", 1)[0] ?? "";
	const reason = known !== undefined ? `${known} (${code})` : firstLine.slice(0, 200) || "unknown error";
	writeDiagnostic(`[pancode:config] settings hot reload unavailable: ${reason}; restart to apply settings changes`);
}

// FSEvents reports paths in their resolved form, so watch the resolved path.
// A path that does not exist yet (or cannot be resolved) is watched as given.
function resolveExisting(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

export function startConfigWatcher(cb: WatcherCallback, workspaceRoot = process.cwd()): ConfigWatcher {
	const path = settingsPath();
	const settingsFile = basename(path);
	const projectSettingsDir = (): string => dirname(projectSettingsPath(resolveExisting(workspaceRoot)));
	const trustDir = workspaceTrustDirectory();
	const trustRecordFile = (): string => `${sha256Hex(dirname(projectSettingsDir()))}.json`;

	let userWatcher: FSWatcher | null = null;
	let dirPoll: NodeJS.Timeout | null = null;
	let debounceTimer: NodeJS.Timeout | null = null;
	let stopped = false;
	const createOptionalDirWatcher = (
		getDir: () => string,
		matches: (filename: string | null) => boolean,
		options: { onMatch?: () => void; recheckOnUnmatched?: boolean } = {},
	) => {
		let watcher: FSWatcher | null = null;
		let identity: string | null = null;
		const attach = (notify: boolean): void => {
			if (stopped) return;
			const dir = getDir();
			let nextIdentity: string | null = null;
			try {
				const stat = statSync(dir);
				if (stat.isDirectory()) nextIdentity = `${dir}\0${stat.dev}:${stat.ino}`;
			} catch {
				// Y7: a directory replacement or absence can briefly leave no path to watch.
			}
			if (nextIdentity !== identity) {
				watcher?.close();
				watcher = null;
				identity = nextIdentity;
				if (notify) schedule();
			}
			if (watcher || identity === null) return;
			try {
				const attached = watch(dir, { persistent: false }, (_event, filename) => {
					const matched = matches(filename);
					if (matched || options.recheckOnUnmatched !== false) attach(true);
					if (matched) {
						options.onMatch?.();
						schedule();
					}
				});
				watcher = attached;
				attached.on("error", () => {
					if (watcher !== attached) return;
					attached.close();
					watcher = null;
					schedule();
				});
			} catch {
				// The poll retries while no watcher is attached.
				return;
			}
			if (notify) schedule();
		};
		return { attach, stop: () => watcher?.close() };
	};
	const projectDirWatcher = createOptionalDirWatcher(
		projectSettingsDir,
		(f) => f === null || f === "settings.yaml" || f === "settings.local.yaml",
	);
	// Y7: a directory watch follows its inode after rename. Keep the parent
	// watch and identity poll alive so replacement never strands that handle.
	const projectParentWatcher = createOptionalDirWatcher(
		() => dirname(projectSettingsDir()),
		(f) => f === null || f === ".pancode",
		{ onMatch: () => projectDirWatcher.attach(true), recheckOnUnmatched: false },
	);
	const trustDirWatcher = createOptionalDirWatcher(
		() => trustDir,
		(f) => f === null || f === trustRecordFile(),
	);
	// A linked settings.yaml changes in the folder of the file it names, where a save lands too.
	const linkedFile = (): string => {
		const real = resolveExisting(path);
		return dirname(real) === resolveExisting(dirname(path)) ? "" : real;
	};
	const linkedDirWatcher = createOptionalDirWatcher(
		() => linkedFile() && dirname(linkedFile()),
		(f) => f === null || f === basename(linkedFile()),
		{ recheckOnUnmatched: false },
	);
	const dirWatchers = [projectDirWatcher, projectParentWatcher, trustDirWatcher, linkedDirWatcher];
	const attachDirs = (notify: boolean) => {
		for (const w of dirWatchers) w.attach(notify);
	};
	const schedule = (): void => {
		if (stopped) return;
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			// Reconcile the watched project root before the reload reads it, so a nearer
			// layer that appeared during the debounce window is already watched if removed next.
			attachDirs(false);
			cb({ at: Date.now() });
		}, 80);
	};

	try {
		// Watch the config directory, not the file: settings writes go through
		// temp-file + rename, which replaces the inode a file-level watch is
		// pinned to. The exact-name filter also keeps .lock and .tmp-* churn
		// from other PanCode processes out of the reload path.
		userWatcher = watch(resolveExisting(dirname(path)), { persistent: false }, (_event, filename) => {
			if (filename === "workspace-trust") return trustDirWatcher.attach(true);
			if (filename !== null && filename !== settingsFile) return;
			schedule();
		});
	} catch (err) {
		reportSetupFailure(err);
	}
	attachDirs(false);
	// The directories can appear between the first check and the parent watch
	// starting, and the parent watch can miss them entirely.
	attachDirs(true);
	dirPoll = setInterval(() => attachDirs(true), PROJECT_DIR_POLL_MS);
	dirPoll.unref();

	return {
		reconcile() {
			attachDirs(false);
		},
		stop() {
			stopped = true;
			if (dirPoll) clearInterval(dirPoll);
			dirPoll = null;
			if (debounceTimer) clearTimeout(debounceTimer);
			userWatcher?.close();
			for (const w of dirWatchers) w.stop();
			userWatcher = null;
		},
	};
}
