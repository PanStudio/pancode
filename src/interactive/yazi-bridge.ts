// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { writeDiagnostic } from "../core/diagnostics.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { pancodeCacheDir } from "../core/xdg.js";
import type { MuxContract } from "../domains/panes/index.js";
import { YAZI_DOCK_EVENT, type YaziEvent } from "../domains/panes/yazi/event-stream.js";
import { ensureYaziProfile, yaziProfileDir } from "../domains/panes/yazi/profile.js";
import {
	createYaziSession,
	resolveYaziBinaries,
	type YaziProfileMode,
	type YaziResolvedBinaries,
	type YaziSession,
	type YaziSessionMode,
	type YaziSessionOpenResult,
	type YaziSessionOptions,
} from "../domains/panes/yazi/session.js";
import { installRemedy } from "../lib/programs/index.js";

const YAZI_PICK_MAX_PATHS = 32;
const YAZI_PICK_MAX_CHARS = 4096;
const YAZI_LIVENESS_MS = 5000;

interface YaziBridgeSettings {
	mode: YaziSessionMode;
	profile: YaziProfileMode;
	followCwd: boolean;
}

interface YaziMentionBatch {
	text: string;
	inserted: number;
	mentions: number;
	plainPaths: number;
	duplicates: number;
	truncated: number;
}

interface YaziBridgeStatus {
	mode: YaziSessionMode | "closed";
	paneId: string | null;
	paneCwd: string | null;
	lastLineAt: number | null;
	droppedLines: number;
}

type YaziBridgeOpenResult =
	| { status: "opened"; mode: YaziSessionMode; paneId: string | null; existing: boolean; revealed?: boolean }
	| { status: "missing-binary"; binary: "yazi" | "ya"; detail: string }
	| { status: "profile-error"; reason: string }
	| { status: "unavailable"; reason: string; skipped?: boolean };

type YaziBridgeHideResult = { status: "hidden" } | { status: "unavailable"; reason: string };

export interface YaziBridge {
	/**
	 * Open the full-window files tab, or restore a parked one, and move the keyboard into it unless `focus: false`.
	 * `hidden` starts it parked instead and touches neither the tab bar nor focus.
	 * `ifClosed` is for boot preparation: it no-ops once any explicit open, hide, or close has run.
	 */
	open(options?: {
		once?: boolean;
		hidden?: boolean;
		focus?: boolean;
		ifClosed?: boolean;
	}): Promise<YaziBridgeOpenResult>;
	/** Park the files pane out of sight with Yazi still running in its directory. */
	hide(): Promise<YaziBridgeHideResult>;
	/** Close the files pane for real, parked or not, and hand focus back to the composer; false when nothing was open. */
	close(): Promise<boolean>;
	/** True while the pane host still reports the files pane, visible or parked. */
	isOpen(): boolean;
	visibility(): "visible" | "hidden" | "closed";
	status(): Readonly<YaziBridgeStatus>;
	dispose(): void;
}

export interface YaziBridgeDeps {
	mux?: MuxContract;
	getDraft: () => string;
	setDraft: (text: string) => void;
	requestRender: () => void;
	notice: (level: "info" | "warning", text: string) => void;
	getCwd: () => string;
	getSettings?: () => Readonly<YaziBridgeSettings>;
	openSession?: (options: YaziSessionOptions) => Promise<YaziSessionOpenResult>;
	/** TUI lease used only by the no-mux, in-terminal chooser. */
	stopUi?: () => void;
	startUi?: () => void;
	statPath?: (path: string) => "file" | "directory" | "other";
	livenessMs?: number;
	pickToken?: () => string;
	/**
	 * The files key was pressed inside Yazi, where PanCode's own key handler cannot
	 * hear it. Runs only for a tap carrying this session's token.
	 */
	onDockKey?: () => void;
}

type YaziTerminalChooserResult =
	| { status: "chosen"; choice: { paths: ReadonlyArray<string>; cwd: string } }
	| { status: "cancelled" }
	| { status: "missing-binary"; binary: "yazi" | "ya"; detail: string }
	| { status: "profile-error"; reason: string }
	| { status: "unavailable"; reason: string };

interface YaziTerminalChooserOptions {
	cwd: string;
	profileMode: YaziProfileMode;
	stopUi: () => void;
	startUi: () => void;
	requestRender: () => void;
	cacheDir?: string;
	sessionId?: string;
	resolveBinaries?: () => YaziResolvedBinaries;
	ensureProfile?: typeof ensureYaziProfile;
	spawnYazi?: (
		file: string,
		args: ReadonlyArray<string>,
		options: { cwd: string; env: Readonly<NodeJS.ProcessEnv> },
	) => { error?: Error };
}

function readOptional(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

/**
 * Run Yazi as a full-screen chooser when no pane host is usable.
 *
 * Resolution, profile generation, and chooser-file truncation all happen
 * before the TUI lease is released. A missing or below-floor binary therefore
 * leaves the screen intact and returns the shared doctor sentence verbatim.
 */
async function runYaziTerminalChooser(options: YaziTerminalChooserOptions): Promise<YaziTerminalChooserResult> {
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
	let profile: ReturnType<typeof ensureYaziProfile> = null;
	try {
		cacheDir = options.cacheDir ?? pancodeCacheDir();
		sessionsDir = join(cacheDir, "yazi", "sessions");
		makeDirectorySync(sessionsDir);
		profile =
			options.profileMode === "managed"
				? (options.ensureProfile ?? ensureYaziProfile)({
						yaPath: binaries.yaPath as string,
						profileDir: yaziProfileDir(cacheDir),
					})
				: null;
	} catch (error) {
		return {
			status: "unavailable",
			reason: `files pane could not prepare its chooser directory: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const chooserPath = join(sessionsDir, `${sessionId}.chooser`);
	const cwdPath = join(sessionsDir, `${sessionId}.cwd`);
	if (options.profileMode === "managed" && !profile) {
		return { status: "profile-error", reason: "PanCode could not generate a valid files pane profile" };
	}
	try {
		try {
			writeFileSync(chooserPath, "");
			writeFileSync(cwdPath, "");
		} catch (error) {
			return {
				status: "unavailable",
				reason: `files pane could not prepare its chooser files: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		const args = [options.cwd, "--chooser-file", chooserPath, "--cwd-file", cwdPath] as const;
		const env = { ...process.env, ...(profile ? { YAZI_CONFIG_HOME: profile.dir } : {}) };
		let processError: Error | undefined;
		options.stopUi();
		try {
			const result = options.spawnYazi
				? options.spawnYazi(binaries.yaziPath, args, { cwd: options.cwd, env })
				: spawnSync(binaries.yaziPath, args, { cwd: options.cwd, env, stdio: "inherit" });
			processError = result.error;
		} catch (error) {
			processError = error instanceof Error ? error : new Error(String(error));
		} finally {
			options.startUi();
			options.requestRender();
		}
		if (processError) return { status: "unavailable", reason: `yazi chooser failed: ${processError.message}` };

		const paths = readOptional(chooserPath)
			.split("\n")
			.filter((path) => path.length > 0);
		if (paths.length === 0) return { status: "cancelled" };
		return {
			status: "chosen",
			choice: { paths, cwd: readOptional(cwdPath).trim() || options.cwd },
		};
	} finally {
		for (const path of [chooserPath, cwdPath]) {
			try {
				rmSync(path, { force: true });
			} catch (error) {
				writeDiagnostic(
					`[pancode:files] chooser cleanup failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			}
		}
	}
}

function containsAsciiWhitespace(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0);
		if (code === 32 || (code >= 9 && code <= 13)) return true;
	}
	return false;
}

function relativeWhenInside(path: string, cwd: string): string {
	const candidate = relative(cwd, path);
	if (
		candidate.length > 0 &&
		candidate !== ".." &&
		!candidate.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
		!isAbsolute(candidate)
	) {
		return candidate;
	}
	return path;
}

function draftContains(draft: string, item: string): boolean {
	let from = 0;
	while (from <= draft.length) {
		const at = draft.indexOf(item, from);
		if (at < 0) return false;
		const before = at === 0 ? "" : (draft[at - 1] ?? "");
		const after = draft[at + item.length] ?? "";
		if ((before === "" || /\s/u.test(before)) && (after === "" || /\s/u.test(after))) return true;
		from = at + item.length;
	}
	return false;
}

function pathKind(path: string): "file" | "directory" | "other" {
	try {
		const stat = statSync(path);
		if (stat.isFile()) return "file";
		if (stat.isDirectory()) return "directory";
		return "other";
	} catch {
		return "other";
	}
}

/** Format one DDS or chooser batch for the composer without ever submitting it. */
function formatYaziMentions(
	paths: ReadonlyArray<string>,
	options: {
		/** Yazi's directory for the pick; it resolves a relative raw path and nothing else. */
		cwd: string;
		/** PanCode's workspace, which mentions resolve against, so it is what a mention is relative to. */
		workspace: string;
		draft: string;
		statPath?: (path: string) => "file" | "directory" | "other";
		maxPaths?: number;
		maxChars?: number;
	},
): YaziMentionBatch {
	const maxPaths = options.maxPaths ?? YAZI_PICK_MAX_PATHS;
	const maxChars = options.maxChars ?? YAZI_PICK_MAX_CHARS;
	const inspect = options.statPath ?? pathKind;
	const rendered: string[] = [];
	const seen = new Set<string>();
	let mentions = 0;
	let plainPaths = 0;
	let duplicates = 0;
	let truncated = Math.max(0, paths.length - maxPaths);

	const candidates = paths.slice(0, maxPaths);
	for (const [index, rawPath] of candidates.entries()) {
		const absolute = isAbsolute(rawPath) ? rawPath : resolve(options.cwd, rawPath);
		if (seen.has(absolute)) {
			duplicates += 1;
			continue;
		}
		seen.add(absolute);
		const kind = inspect(absolute);
		let display = relativeWhenInside(absolute, options.workspace);
		if (kind === "directory" && display !== "/" && !display.endsWith("/")) display = `${display}/`;
		const mention = kind === "file" && !containsAsciiWhitespace(display);
		const item = mention ? `@${display}` : `\`${display.replaceAll("`", "\\`")}\``;
		if (draftContains(options.draft, item)) {
			duplicates += 1;
			continue;
		}
		const nextLength = rendered.length === 0 ? item.length : rendered.join(" ").length + 1 + item.length;
		if (nextLength > maxChars) {
			truncated += candidates.length - index;
			break;
		}
		rendered.push(item);
		if (mention) mentions += 1;
		else plainPaths += 1;
	}

	return {
		text: rendered.join(" "),
		inserted: rendered.length,
		mentions,
		plainPaths,
		duplicates,
		truncated,
	};
}

function appendDraft(draft: string, addition: string): string {
	if (addition.length === 0) return draft;
	if (draft.length === 0) return addition;
	return `${draft.replace(/\s+$/u, "")} ${addition}`;
}

/** Own the only path from a Yazi decision into the interactive composer. */
export function createYaziBridge(deps: YaziBridgeDeps): YaziBridge {
	const openSession = deps.openSession ?? createYaziSession;
	let active: YaziSession | null = null;
	let paneCwd: string | null = null;
	let droppedLines = 0;
	let disposed = false;
	let generation = 0;
	/** True while `closeActive` closes the session itself; it focuses the composer once, so the chooser callback must not. */
	let closingActive = false;
	let explicitTouched = false;
	let explicitlyShown = false;
	let livenessTimer: NodeJS.Timeout | null = null;
	let sawLine = false;
	/** PanCode's cwd when Yazi last learned it, so a plain reveal never drags Yazi back to it. */
	let syncedCwd: string | null = null;
	let tail: Promise<unknown> = Promise.resolve();
	/** Opens, hides and closes touch one pane; running them in order keeps a fast key pair from racing. */
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const run = tail.then(task, task);
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const clearLiveness = (): void => {
		if (livenessTimer) clearTimeout(livenessTimer);
		livenessTimer = null;
	};

	const armLiveness = (ownGeneration: number, profileMode: YaziProfileMode): void => {
		clearLiveness();
		livenessTimer = setTimeout(() => {
			if (disposed || ownGeneration !== generation || sawLine || active === null) return;
			if (!deps.mux?.available()) {
				// Transient host loss cannot prove the process died or close its pane;
				// preserve the existing session and transport until authoritative host evidence.
				explicitlyShown = false;
				return;
			}
			const stale = active;
			if (stale.visibility() === "hidden" || !explicitlyShown) {
				// Nobody asked to switch into this tab yet (or it was hidden again), so a silent
				// failure closes it quietly; the next explicit open reports what went wrong.
				explicitlyShown = false;
				void serial(async () => {
					if (disposed || ownGeneration !== generation || sawLine || active !== stale) return;
					if ((await stale.close()) !== false && active === stale) {
						active = null;
					}
				});
				return;
			}
			void serial(async () => {
				if (disposed || ownGeneration !== generation || sawLine || active !== stale) return;
				if (!deps.mux?.available()) {
					explicitlyShown = false;
					return;
				}
				const closed = await stale.close();
				if (closed === false) {
					explicitlyShown = false;
					return;
				}
				if (active === stale) active = null;
				if (disposed || ownGeneration !== generation) return;
				deps.notice("warning", "the files pane did not report back in time; reopening it in pick mode");
				try {
					const reopened = await start("chooser", profileMode, false, true);
					if (reopened.status === "missing-binary") deps.notice("warning", reopened.detail);
					else if (reopened.status === "profile-error" || reopened.status === "unavailable") {
						deps.notice("warning", `files pane could not reopen in pick mode: ${reopened.reason}`);
					}
				} catch (error: unknown) {
					const reason = error instanceof Error ? error.message : String(error);
					deps.notice("warning", `files pane could not reopen in pick mode: ${reason}`);
				}
			});
		}, deps.livenessMs ?? YAZI_LIVENESS_MS);
		livenessTimer.unref();
	};

	const insert = (paths: ReadonlyArray<string>, cwd: string): void => {
		const draft = deps.getDraft();
		const batch = formatYaziMentions(paths, {
			cwd,
			workspace: deps.getCwd(),
			draft,
			...(deps.statPath ? { statPath: deps.statPath } : {}),
		});
		if (batch.inserted === 0) {
			if (batch.truncated > 0) {
				deps.notice(
					"warning",
					`${batch.truncated} file-pane path${batch.truncated === 1 ? " was" : "s were"} omitted by the pick limits`,
				);
			}
			return;
		}
		deps.setDraft(appendDraft(draft, batch.text));
		deps.requestRender();
		// The pick is the end of the operator's trip into the files pane, so the
		// keyboard comes back to the composer without a click.
		void deps.mux?.focusSelf();
		deps.notice(
			"info",
			`${batch.inserted} ${batch.inserted === 1 ? "path" : "paths"} from the files pane added to the draft`,
		);
		if (batch.plainPaths > 0) {
			deps.notice(
				"info",
				`${batch.plainPaths} ${batch.plainPaths === 1 ? "path was" : "paths were"} inserted as plain text because directories and spaced paths cannot be file mentions`,
			);
		}
		if (batch.truncated > 0) {
			deps.notice(
				"warning",
				`${batch.truncated} file-pane path${batch.truncated === 1 ? " was" : "s were"} omitted by the pick limits`,
			);
		}
	};

	const runFallbackChooser = async (profileMode: YaziProfileMode): Promise<YaziBridgeOpenResult> => {
		const result = await runYaziTerminalChooser({
			cwd: deps.getCwd(),
			profileMode,
			stopUi: deps.stopUi ?? (() => {}),
			startUi: deps.startUi ?? (() => {}),
			requestRender: deps.requestRender,
		});
		if (result.status === "chosen") {
			paneCwd = result.choice.cwd;
			insert(result.choice.paths, result.choice.cwd);
		}
		if (result.status === "chosen" || result.status === "cancelled") {
			return { status: "opened", mode: "chooser", paneId: null, existing: false };
		}
		return result;
	};

	const start = async (
		mode: YaziSessionMode,
		profileMode: YaziProfileMode,
		hidden = false,
		focus = !hidden,
	): Promise<YaziBridgeOpenResult> => {
		const mux = deps.mux;
		if (!mux?.available()) return { status: "unavailable", reason: "the pane layer is not available" };
		generation += 1;
		const ownGeneration = generation;
		const token = (deps.pickToken ?? randomUUID)();
		sawLine = false;
		explicitlyShown = !hidden && focus;
		paneCwd = deps.getCwd();
		syncedCwd = paneCwd;
		const result = await openSession({
			mux,
			mode,
			profileMode,
			cwd: deps.getCwd(),
			...(hidden ? { hidden: true } : {}),
			pickToken: token,
			onEvent: (event: YaziEvent) => {
				if (disposed || ownGeneration !== generation) return;
				sawLine = true;
				if (event.kind === "cd") {
					paneCwd = event.cwd;
					return;
				}
				if (event.values[0] !== token) {
					droppedLines += 1;
					return;
				}
				if (event.kind === YAZI_DOCK_EVENT) {
					deps.onDockKey?.();
					return;
				}
				insert(event.values.slice(1), paneCwd ?? deps.getCwd());
			},
			onChooser: (choice) => {
				if (disposed || closingActive || ownGeneration !== generation) return;
				paneCwd = choice.cwd;
				if (choice.paths.length > 0) insert(choice.paths, choice.cwd);
				// A cancelled pick still ends the trip; the composer gets the keyboard back.
				else void deps.mux?.focusSelf();
			},
			onStopped: () => {
				if (ownGeneration !== generation) return;
				clearLiveness();
				explicitlyShown = false;
				active = null;
			},
		});
		if (result.status !== "opened") return result;
		if (disposed || ownGeneration !== generation) {
			await result.session.close({ detachOnUnreachable: disposed });
			return { status: "unavailable", reason: "the file pane was closed while it was opening" };
		}
		active = result.session;
		// An explicit open moves keyboard focus to the dedicated files tab; a boot-composed
		// or parked open keeps focus on PanCode's composer.
		if (!hidden && focus) {
			const focused = await mux.focusPane(result.session.pane.paneId);
			if (!focused) {
				explicitlyShown = false;
				if (!mux.available()) {
					// Transient host loss right after creating the pane: keep `active` and its
					// transport intact so explicit fallback does not destroy a live Files process.
					return { status: "unavailable", reason: "the pane host is not reachable" };
				}
				await mux.liveSnapshot?.();
				if (!mux.available()) {
					return { status: "unavailable", reason: "the pane host is not reachable" };
				}
				if (mode === "companion" && active === result.session) {
					armLiveness(ownGeneration, profileMode);
				}
				return { status: "unavailable", reason: "could not focus the files tab" };
			}
		}
		if (mode === "companion") {
			armLiveness(ownGeneration, profileMode);
		}
		return { status: "opened", mode, paneId: result.session.pane.paneId, existing: false };
	};

	/**
	 * Authoritative host state governs whether `active` still exists. A transient
	 * transport drop leaves the tracked record in `mux.list()` so monitoring and
	 * transport stay intact until a close event, reconnect resync, or successful
	 * `liveSnapshot()` confirms the pane left.
	 */
	const trackedSession = (): YaziSession | null => {
		if (active === null) return null;
		const mux = deps.mux;
		if (mux && !mux.list().some((record) => record.ref.paneId === active?.pane.paneId)) {
			clearLiveness();
			explicitlyShown = false;
			active = null;
			return null;
		}
		return active;
	};

	const closeActive = async (): Promise<boolean> => {
		explicitTouched = true;
		explicitlyShown = false;
		const session = trackedSession();
		if (session === null) return false;
		if (!deps.mux?.available()) return false;
		// The close tells pane-gone listeners at once, so a chooser session would report a cancelled pick and focus the
		// composer on its own; this close focuses it below instead. A failed close restores the callback.
		closingActive = true;
		let closed: boolean;
		try {
			closed = await session.close();
		} finally {
			closingActive = false;
		}
		if (closed === false) return false;
		generation += 1;
		clearLiveness();
		if (active === session) active = null;
		// Closing the tab the operator was looking at would otherwise leave
		// focus wherever herdr puts it after a close, which is not the composer.
		await deps.mux.focusSelf();
		return true;
	};

	const openNow = async (
		options: { once?: boolean; hidden?: boolean; focus?: boolean; ifClosed?: boolean } = {},
	): Promise<YaziBridgeOpenResult> => {
		if (disposed) return { status: "unavailable", reason: "the files pane bridge is closed" };
		const existing = trackedSession();
		if (options.ifClosed && explicitTouched) {
			return existing && deps.mux?.available()
				? { status: "opened", mode: existing.mode, paneId: existing.pane.paneId, existing: true }
				: { status: "unavailable", reason: "the files tab was already managed by the operator", skipped: true };
		}
		if (!options.ifClosed) explicitTouched = true;
		const settings = deps.getSettings?.() ?? { mode: "companion", profile: "managed", followCwd: true };
		const focus = options.focus ?? !options.hidden;
		const nonblocking = options.hidden === true || options.ifClosed === true || options.focus === false;
		if (!deps.mux?.available()) {
			// Boot preparation, background opens, and non-focus wakes must never fall through
			// to a blocking full-screen chooser if the host dropped after scheduling.
			// Transient host loss does not prove an existing Files pane died: preserve
			// `active` and its transport across explicit fallback until authoritative host evidence.
			if (nonblocking) {
				return { status: "unavailable", reason: "a background or boot files tab needs a connected pane host" };
			}
			return await runFallbackChooser(settings.profile);
		}
		if (options.ifClosed && existing !== null) {
			return { status: "opened", mode: existing.mode, paneId: existing.pane.paneId, existing: true };
		}
		if (existing) {
			if (options.hidden) {
				explicitlyShown = false;
				if (existing.visibility() === "visible") {
					const reason = await existing.hide();
					if (reason !== null) return { status: "unavailable", reason };
				}
				return { status: "opened", mode: existing.mode, paneId: existing.pane.paneId, existing: true };
			}
			const revealed = existing.visibility() === "hidden";
			const wantsExplicitWatch = !options.ifClosed && focus;
			const needsLivenessUpgrade = wantsExplicitWatch && !sawLine && existing.mode === "companion" && !explicitlyShown;
			if (revealed || needsLivenessUpgrade) clearLiveness();
			let confirmedGone = false;
			if (revealed) {
				const reason = await existing.show();
				if (reason !== null) {
					if (!deps.mux.available()) {
						if (!nonblocking) return await runFallbackChooser(settings.profile);
						return { status: "unavailable", reason: "a background or boot files tab needs a connected pane host" };
					}
					await deps.mux.liveSnapshot?.();
					if (!deps.mux.available()) {
						if (!nonblocking) return await runFallbackChooser(settings.profile);
						return { status: "unavailable", reason: "a background or boot files tab needs a connected pane host" };
					}
					if (trackedSession() === null) {
						confirmedGone = true;
					} else {
						if (!sawLine && existing.mode === "companion" && active === existing) {
							armLiveness(generation, settings.profile);
						}
						return { status: "unavailable", reason };
					}
				}
			}
			if (!confirmedGone && focus) {
				const focused = await deps.mux.focusPane(existing.pane.paneId);
				if (!focused) {
					if (!deps.mux.available()) {
						if (!nonblocking) return await runFallbackChooser(settings.profile);
						return { status: "unavailable", reason: "a background or boot files tab needs a connected pane host" };
					}
					await deps.mux.liveSnapshot?.();
					if (!deps.mux.available()) {
						if (!nonblocking) return await runFallbackChooser(settings.profile);
						return { status: "unavailable", reason: "a background or boot files tab needs a connected pane host" };
					}
					if (trackedSession() === null) {
						confirmedGone = true;
					} else {
						if ((revealed || needsLivenessUpgrade) && !sawLine && existing.mode === "companion" && active === existing) {
							armLiveness(generation, settings.profile);
						}
						return { status: "unavailable", reason: "could not focus the files tab" };
					}
				}
			}
			if (!confirmedGone) {
				if (wantsExplicitWatch) {
					explicitlyShown = true;
				}
				if ((revealed || needsLivenessUpgrade) && !sawLine && existing.mode === "companion" && active === existing) {
					armLiveness(generation, settings.profile);
				}
				const cwd = deps.getCwd();
				// Follow PanCode's directory only when it moved: a reveal keeps Yazi where
				// the operator left it.
				if (settings.followCwd && cwd !== syncedCwd && (await existing.pushCwd(cwd))) {
					paneCwd = cwd;
					syncedCwd = cwd;
				}
				return {
					status: "opened",
					mode: existing.mode,
					paneId: existing.pane.paneId,
					existing: true,
					...(revealed ? { revealed: true } : {}),
				};
			}
		}
		const mode = options.once || settings.profile === "user" ? "chooser" : settings.mode;
		const started = await start(mode, settings.profile, options.hidden === true, focus);
		if (started.status === "unavailable" && !nonblocking && !deps.mux.available()) {
			return await runFallbackChooser(settings.profile);
		}
		return started;
	};

	const hideNow = async (): Promise<YaziBridgeHideResult> => {
		explicitTouched = true;
		explicitlyShown = false;
		const session = trackedSession();
		if (session === null) {
			return { status: "unavailable", reason: "the files tab is not open" };
		}
		if (!deps.mux?.available()) {
			return { status: "unavailable", reason: "the pane host is not reachable" };
		}
		const reason = await session.hide();
		return reason === null ? { status: "hidden" } : { status: "unavailable", reason };
	};

	return {
		open: (options) => serial(() => openNow(options)),
		hide: () => serial(hideNow),
		close(): Promise<boolean> {
			if (disposed) return Promise.resolve(false);
			return serial(closeActive);
		},
		isOpen(): boolean {
			return trackedSession() !== null;
		},
		visibility(): "visible" | "hidden" | "closed" {
			return trackedSession()?.visibility() ?? "closed";
		},
		status(): Readonly<YaziBridgeStatus> {
			const current = trackedSession();
			const snapshot = current?.snapshot();
			return {
				mode: current?.mode ?? "closed",
				paneId: current?.pane.paneId ?? null,
				paneCwd: paneCwd ?? snapshot?.paneCwd ?? null,
				lastLineAt: snapshot?.lastLineAt ?? null,
				droppedLines,
			};
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			explicitlyShown = false;
			generation += 1;
			clearLiveness();
			const closing = active;
			active = null;
			if (closing) void closing.close({ detachOnUnreachable: true });
		},
	};
}
