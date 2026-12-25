// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { formatBootTrace } from "../core/boot-trace.js";
import type { PancodeSettings } from "../core/config.js";
import { validateSettingsFile } from "../core/config.js";
import { allowCopilotKeychain } from "../core/copilot-keychain.js";
import { writeDiagnostic } from "../core/diagnostics.js";
import { initializePancodeHome } from "../core/init.js";
import { consumeLauncherNotice } from "../core/launcher-notice.js";
import type { RestartTarget } from "../core/restart-handoff.js";
import { hasPendingRestartIntent } from "../core/restart-intent.js";
import { applyCallRoutes, mainRoute } from "../core/route-layers.js";
import { withRunOverrides } from "../core/run-overrides.js";
import { findBuiltinRuntimeBootMetadata } from "../core/runtimes/boot-manifest.js";
import { formatSettingsLayerWarning } from "../core/settings-layer-diagnostics.js";
import { readLayeredSettings, readStrictLayeredSettings, type SettingsOrigin } from "../core/settings-layers.js";
import {
	consumeLauncherWindowMarker,
	managedHerdrRef,
	reportHomeSession,
	terminalHost,
} from "../core/terminal-host.js";
import { pancodeStatePath } from "../core/xdg.js";
import type { BootOptions } from "../entry/boot-options.js";
import {
	classifyDefaultConnection,
	describeKeptChatRoute,
	describeVerdict,
	homeIsReturning,
	type RuntimeComponentInspector,
} from "./default-connection.js";
import type { HomeScreenResult, RunHomeScreenOptions } from "./home-screen.js";
import { precheckProjectTrust } from "./project-trust-precheck.js";
import { terminalColumns, wrapPlain } from "./text-layout.js";

/** A startup notice wrapped to the terminal, so a 60-column first run does not break it mid-word at the edge. */
function wrapToTerminal(text: string): string {
	return `${wrapPlain(text, terminalColumns(process.stdout) - 1).join("\n")}\n`;
}

/** Headless and ACP keep their established non-TUI transports even when an
 * embedding process leaves the interactive marker in the environment. */
function terminalLeaseEligible(
	options: Pick<BootOptions, "headless" | "acp">,
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return !options.headless && !options.acp && env.PANCODE_INTERACTIVE === "1";
}

/** Whether the user settings name a main route (directly or via a route set), read without creating or migrating the home. */
function chatRouteChosen(routeSet: string | undefined): boolean {
	const { settings, issues } = validateSettingsFile();
	if (issues.length > 0) return true;
	const projected = routeSet === undefined ? settings : applyCallRoutes(settings, { routeSet });
	return mainRoute(projected) !== null;
}

/** Whether effective settings turn the home screen off, read without creating or migrating the home. */
function homeSettingOff(): boolean {
	try {
		return readLayeredSettings(process.cwd()).settings.interface.home === "off";
	} catch {
		return validateSettingsFile().settings.interface.home === "off";
	}
}

/**
 * Whether a non-terminal stdin carries bytes: a regular file with content, or a pipe whose first chunk arrives
 * before it ends or a short wait passes. A closed or silent pipe, /dev/null and a terminal carry none.
 */
async function stdinHasData(waitMs = 150): Promise<boolean> {
	if (process.stdin.isTTY) return false;
	let stat: import("node:fs").Stats;
	try {
		stat = (await import("node:fs")).fstatSync(0);
	} catch {
		return false;
	}
	if (stat.isFile()) return stat.size > 0;
	if (!stat.isFIFO()) return false;
	return new Promise<boolean>((resolve) => {
		const done = (value: boolean): void => {
			clearTimeout(timer);
			process.stdin.off("readable", onReadable);
			process.stdin.off("end", onEnd);
			process.stdin.pause();
			resolve(value);
		};
		const onReadable = (): void => done(process.stdin.readableLength > 0);
		const onEnd = (): void => done(false);
		const timer = setTimeout(() => done(false), waitMs);
		process.stdin.on("readable", onReadable);
		process.stdin.on("end", onEnd);
	});
}

interface PancodeCommandDependencies {
	bootOrchestrator: typeof import("../entry/orchestrator.js").bootOrchestrator;
	inspectRuntimeComponent?: RuntimeComponentInspector;
}

const DEFAULT_DEPENDENCIES: PancodeCommandDependencies = {
	bootOrchestrator: async (options) => {
		const { bootOrchestrator } = await import("../entry/orchestrator.js");
		return bootOrchestrator(options);
	},
};

function missingComponentExitMessage(verdict: ReturnType<typeof classifyDefaultConnection>): string {
	return `${describeVerdict(verdict)}\nYour saved chat route is kept and no other connection is used. Or run \`pancode configure\` to choose another route.\n`;
}

function postSetupUnusableMessage(
	settings: Readonly<PancodeSettings>,
	verdict: ReturnType<typeof classifyDefaultConnection>,
): string {
	if (verdict.kind === "no-connection" && settings.connections.length > 0) {
		if (settings.connections.length === 1) {
			const [saved] = settings.connections;
			if (saved !== undefined) {
				const chatCapable = findBuiltinRuntimeBootMetadata(saved.runtime)?.kind === "http";
				if (chatCapable) {
					const target = saved.defaultModel ? `${saved.id}/${saved.defaultModel}` : saved.id;
					return `Connection '${saved.id}' was saved, but no chat route is set. Choose one with \`pancode routes set main ${target}\` or \`pancode routes plan --apply\`. Startup canceled.\n`;
				}
				return `Connection '${saved.id}' was saved, but '${saved.runtime}' cannot drive chat and no chat route is set. Add a chat-capable connection with \`pancode configure\`, or choose a route with \`pancode routes set main <connection/model>\`. Startup canceled.\n`;
			}
		}
		const names = settings.connections.map((entry) => entry.id).join(", ");
		return `Saved connections (${names}) have no chat route set. Choose one with \`pancode routes set main <connection/model>\` or \`pancode routes plan --apply\`. Startup canceled.\n`;
	}
	return `${describeVerdict(verdict)} Configuration did not complete; startup canceled.\n`;
}

interface RouteGateState {
	startupSettings: PancodeSettings | undefined;
	startupSettingsSources: Record<string, SettingsOrigin> | undefined;
	setupRan: boolean;
	lastKeptRouteNotice: string | null;
}

/**
 * Validate and, when appropriate, adopt or configure the effective chat route for the current working directory.
 * Runs for the launch directory before the home screen and again whenever the home screen or workspace picker
 * switches into a different project folder.
 */
async function evaluateInteractiveRouteGate(
	options: BootOptions,
	deps: PancodeCommandDependencies,
	existingHome: boolean,
	readStartupSettings: () => PancodeSettings,
	state: RouteGateState,
): Promise<number | null> {
	const settings = state.startupSettings ?? readStartupSettings();
	const routed = applyCallRoutes(settings, options.route);
	let verdict = classifyDefaultConnection(routed, deps.inspectRuntimeComponent);
	// The first boot after an upgrade installs a component the new version needs instead of stopping on it,
	// once per upgrade, unless updates are opted out or the install came from a bundle file.
	if (verdict.kind === "missing-component") {
		const { claimComponentRestore, inspectInstallation } = await import("../domains/install/index.js");
		if (claimComponentRestore(inspectInstallation().installer?.pinSource === "bundle-file")) {
			const { restoreConfiguredRuntimeComponents } = await import("../domains/install/runtime-components.js");
			const say = (text: string): void => void process.stderr.write(`PanCode: ${text}\n`);
			await restoreConfiguredRuntimeComponents(
				{ completedStep: say, note: say, warn: say, commandAdvice: () => undefined },
				{ settings: routed },
			);
			verdict = classifyDefaultConnection(routed, deps.inspectRuntimeComponent);
		}
	}
	let detected = false;
	// A saved chat route stays the user's choice when it cannot be used: no
	// other connection is borrowed for the session. One that only lacks its
	// credential still opens, unavailable; one that cannot drive a session at
	// all (or lacks its runtime SDK component) stops here with the reason and
	// command. An unset route keeps discovery below.
	const keptRoute =
		(existingHome || verdict.kind === "missing-component") &&
		verdict.kind !== "usable" &&
		verdict.kind !== "no-connection";
	if (keptRoute) {
		if (verdict.kind === "missing-component") {
			process.stderr.write(missingComponentExitMessage(verdict));
			return 2;
		}
		if (verdict.kind !== "missing-credential") {
			process.stderr.write(
				`${describeVerdict(verdict)} Your saved chat route is kept and no other connection is used. Run \`pancode configure\` to fix it.\n`,
			);
			return 2;
		}
		const notice = wrapToTerminal(describeKeptChatRoute(routed, verdict));
		if (notice !== state.lastKeptRouteNotice) {
			process.stdout.write(notice);
			state.lastKeptRouteNotice = notice;
		}
	} else if (existingHome && verdict.kind !== "usable") {
		const { adoptDetectedChatRoute, describeAdoptedRoute } = await import("./detect-chat-routes.js");
		const adopted = await adoptDetectedChatRoute(
			settings,
			async (question, defaultYes) => {
				const { createInterface } = await import("node:readline/promises");
				const { askYesNo } = await import("./ask.js");
				const rl = createInterface({ input: process.stdin, output: process.stdout });
				try {
					return await askYesNo(rl, wrapToTerminal(question).trimEnd(), defaultYes);
				} finally {
					rl.close();
				}
			},
			options.route?.routeSet,
		);
		if (adopted) {
			state.startupSettings = adopted.settings;
			state.startupSettingsSources = undefined;
			detected = true;
			process.stdout.write(wrapToTerminal(`${describeAdoptedRoute(adopted)} Change it with /config.`));
		}
	}
	if (!detected && !keptRoute && verdict.kind !== "usable") {
		// The one next action, and that nothing else can run until it is done (HI02).
		process.stdout.write(
			wrapToTerminal(
				`${describeVerdict(verdict)} PanCode needs a model before it can do anything else, so setup starts now.`,
			),
		);
		const { runConfigureCommand } = await import("./configure.js");
		const configured = await runConfigureCommand([], process.stdin, process.stdout, true);
		if (configured !== 0) return configured;
		state.setupRan = true;
		state.startupSettings = readStartupSettings();
		const configuredVerdict = classifyDefaultConnection(state.startupSettings, deps.inspectRuntimeComponent);
		if (configuredVerdict.kind !== "usable" && configuredVerdict.kind !== "missing-credential") {
			process.stderr.write(postSetupUnusableMessage(state.startupSettings, configuredVerdict));
			return 2;
		}
	}
	return null;
}

async function runHomeWithFocusRelaunch(
	homeOptions: RunHomeScreenOptions,
	launcherWindow: boolean,
): Promise<{ outcome: Exclude<HomeScreenResult, { kind: "relaunch" }> } | { exited: number }> {
	const [{ runHomeScreen }, { pendingInstalledVersion }, handoff] = await Promise.all([
		import("./home-screen.js"),
		import("../core/running-build.js"),
		import("../core/restart-handoff.js"),
	]);
	const failed = new Set<string>();
	const armed: { value: { version: string; target: RestartTarget } | null } = { value: null };
	const { notice: initialNotice, ...rest } = homeOptions;
	let notice = initialNotice;
	for (;;) {
		const outcome = await runHomeScreen({
			...rest,
			...(notice !== undefined ? { notice } : {}),
			onFocusIn: () => {
				const target = handoff.resolveRestartTarget();
				const pending = target.switched ? (target.version ?? target.root) : pendingInstalledVersion();
				if (pending === null || failed.has(pending)) return false;
				if (handoff.restartPreflight(target) !== null) {
					failed.add(pending);
					return false;
				}
				armed.value = { version: pending, target };
				return true;
			},
		});
		notice = undefined;
		if (outcome.kind !== "relaunch") return { outcome };
		const pending = armed.value;
		armed.value = null;
		if (!pending) continue;
		// The new process reads this terminal itself; a raw mode the home screen held on Windows goes back first (#53).
		(await import("./select.js")).releaseRawMode();
		const launched = await handoff.relaunchCurrentProcess({
			target: pending.target,
			preserveLauncherWindow: launcherWindow,
		});
		if (launched.started) return { exited: launched.code };
		failed.add(pending.version);
	}
}

type StartupWorkspaceOutcome =
	| {
			readonly ok: true;
			readonly options: BootOptions;
			readonly launchCwd: string;
			readonly savedWorkspaceTarget: boolean;
			readonly notice: string | null;
	  }
	| { readonly ok: false; readonly exitCode: number };

async function applyStartupPantermWorkspace(
	options: BootOptions,
	launchCwd: string,
	env: NodeJS.ProcessEnv,
): Promise<StartupWorkspaceOutcome> {
	const { reattachSavedHostTab, resolveStartupPantermWorkspace } = await import("./panterm-workspace.js");
	const workspace = await resolveStartupPantermWorkspace(env);
	if (workspace.kind === "unresolved") {
		return { ok: true, options, launchCwd, savedWorkspaceTarget: false, notice: workspace.notice };
	}
	if (workspace.kind === "ordinary") {
		return {
			ok: true,
			options: { ...options, pantermWorkspace: { paneId: workspace.paneId, savedTarget: false } },
			launchCwd,
			savedWorkspaceTarget: false,
			notice: null,
		};
	}
	if (workspace.kind === "invalid") {
		process.stderr.write(`pancode: cannot open saved workspace tab: ${workspace.message}\n`);
		return { ok: false, exitCode: 2 };
	}
	if (workspace.kind === "attach") {
		try {
			process.chdir(workspace.realCwd);
		} catch {
			// Best-effort chdir; attach connects over the live session's Unix socket regardless of cwd.
		}
		const [{ bindPantermWorkspace }, { runSessionAttach }] = await Promise.all([
			import("../lib/panterm/control.js"),
			import("./session-attach.js"),
		]);
		await bindPantermWorkspace(workspace.paneId, { cwd: workspace.realCwd, session: workspace.session }, { env }).catch(
			() => undefined,
		);
		const exitCode = await runSessionAttach([workspace.session, "--role", "pair"]);
		return { ok: false, exitCode };
	}
	if (workspace.kind === "host") {
		const exitCode = await reattachSavedHostTab(workspace, env);
		return { ok: false, exitCode };
	}
	if (workspace.kind === "target") {
		try {
			process.chdir(workspace.realCwd);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			process.stderr.write(`pancode: cannot open saved workspace folder ${workspace.realCwd}: ${detail}\n`);
			return { ok: false, exitCode: 2 };
		}
		const { resume: _ignoredResume, ...restOptions } = options;
		return {
			ok: true,
			options: {
				...restOptions,
				pantermWorkspace: {
					paneId: workspace.paneId,
					savedTarget: true,
					...(workspace.session.length > 0 ? { savedSessionId: workspace.session } : {}),
				},
			},
			launchCwd: workspace.realCwd,
			savedWorkspaceTarget: true,
			notice: workspace.notice ?? null,
		};
	}
	return { ok: true, options, launchCwd, savedWorkspaceTarget: false, notice: null };
}

async function startPersistentTerminal(args: readonly string[]): Promise<number> {
	const { runPersistentTerminal } = await import("./remote-tab.js");
	return runPersistentTerminal({ args });
}

/** Besides a restart, the ways a start opens on a session, as src/entry/boot/resume.ts takes them. */
const opensOnSession = ({ resume, pantermWorkspace }: BootOptions): boolean =>
	pantermWorkspace?.savedSessionId !== undefined || (resume !== undefined && resume.kind !== "picker");

export async function runPancodeCommand(
	requested: BootOptions & { persistentArgs?: readonly string[] } = {},
	dependencies: Partial<PancodeCommandDependencies> = {},
): Promise<number> {
	const deps = { ...DEFAULT_DEPENDENCIES, ...dependencies };
	reportHomeSession(false);
	// Consume and delete the one-launch window marker and launcher notice unconditionally so no child pane, tool,
	// subshell, or restart handoff ever inherits them.
	const launcherWindow = consumeLauncherWindowMarker(process.env);
	const pantermHost = terminalHost(process.env).panterm !== null;
	let pendingLauncherNotice = consumeLauncherNotice(process.env);
	let launchCwd = process.cwd();
	if (requested.persistentArgs) return startPersistentTerminal(requested.persistentArgs);
	let options = requested;
	if (options.attach !== undefined && process.platform === "win32") {
		const { ATTACH_WINDOWS_ERROR } = await import("../domains/attach/socket.js");
		process.stderr.write(`pancode: ${ATTACH_WINDOWS_ERROR}\n`);
		return 2;
	}
	if (options.sessionFile !== undefined || (options.skillPaths !== undefined && options.skillPaths.length > 0)) {
		// Resolve relative CLI path flags against the original launch directory before any workspace, home-screen, or picker chdir.
		options = {
			...options,
			...(options.sessionFile !== undefined ? { sessionFile: resolve(launchCwd, options.sessionFile) } : {}),
			...(options.skillPaths !== undefined && options.skillPaths.length > 0
				? { skillPaths: options.skillPaths.map((entry) => resolve(launchCwd, entry)) }
				: {}),
		};
	}
	// Bare `pancode` (no subcommand) boots interactive mode implicitly, but only
	// when stdin is a real TTY. Piped or /dev/null stdin (used by verify.ts,
	// CI runners, and non-interactive scripts) should fall through to the
	// bannered non-interactive boot so those scripts do not hang on the TUI.
	// Explicit PANCODE_INTERACTIVE=1 still forces interactive mode. A piped
	// stdout (`pancode | tee log`) has no terminal to draw on either.
	if (
		!options.headless &&
		!options.acp &&
		process.env.PANCODE_INTERACTIVE === undefined &&
		process.stdin.isTTY &&
		process.stdout.isTTY
	) {
		process.env.PANCODE_INTERACTIVE = "1";
	}
	const interactive = terminalLeaseEligible(options);
	if (options.attach !== undefined && !interactive && !options.headless && !options.acp) {
		process.stderr.write("pancode: --attach requires an interactive terminal\n");
		return 2;
	}
	if (interactive && pantermHost && launcherWindow) {
		void import("../lib/panterm/window-launch.js")
			.then(({ syncWindowSettings }) => syncWindowSettings("restoreOnLaunch"))
			.catch(() => undefined);
	}
	// Query PanTerm for a saved workspace target before any folder, Home, `last-project`, restart, or `--resume`
	// selection runs. Only directly hosted, attended PanCode processes with their own decimal `PANTERM_PANE` ask.
	let savedWorkspaceTarget = false;
	let pendingWorkspaceRecoveryNotice: string | null = null;
	if (interactive && pantermHost && process.env.PANTERM_CONTROL?.trim() && process.env.PANTERM_PANE) {
		const resolved = await applyStartupPantermWorkspace(options, launchCwd, process.env);
		if (!resolved.ok) return resolved.exitCode;
		options = resolved.options;
		launchCwd = resolved.launchCwd;
		savedWorkspaceTarget = resolved.savedWorkspaceTarget;
		pendingWorkspaceRecoveryNotice = resolved.notice;
	}
	const restartHandoff =
		!options.headless && !options.acp && !savedWorkspaceTarget && hasPendingRestartIntent(pancodeStatePath(), launchCwd);
	// `--resume <id|prefix>` resolves with `/resume`'s own resolver before any prompt or the shell takes the terminal,
	// so a miss or an ambiguous prefix ends the launch with exit 2; the orchestrator then receives the full id.
	if (!savedWorkspaceTarget && options.resume?.kind === "id" && !options.headless && !options.acp) {
		const requestedId = options.resume.id;
		const [
			{ openingListing, resolveSessionTarget },
			{ listSessionListing, sessionWithMissingCwd },
			{ formatUnreadableSessionMessage },
		] = await Promise.all([
			import("../domains/session/names.js"),
			import("../domains/session/history.js"),
			import("../engine/session.js"),
		]);
		const opening = openingListing(process.cwd(), requestedId);
		const listing = opening?.listing ?? listSessionListing(process.cwd());
		const match = opening ?? resolveSessionTarget(listing.sessions, requestedId);
		let id = "id" in match ? match.id : undefined;
		if (id === undefined) {
			const unreadable = listing.unreadable.find((entry) => entry.id === requestedId);
			if (unreadable) {
				process.stderr.write(`pancode: ${formatUnreadableSessionMessage(unreadable)}\n`);
				return 1;
			}
			id ??= sessionWithMissingCwd(requestedId)?.id;
		}
		if (id === undefined) {
			if ("miss" in match) process.stderr.write(`pancode: ${match.miss}\n`);
			return 2;
		}
		options = { ...options, resume: { ...options.resume, id } };
	}
	// On first interactive Windows/WSL launcher boot when both installs share the Start Menu root, offer the sibling once.
	if (
		interactive &&
		launcherWindow &&
		!savedWorkspaceTarget &&
		!restartHandoff &&
		options.resume === undefined &&
		options.attach === undefined &&
		!process.env.PANCODE_MAIL_LAUNCH?.trim() &&
		(process.platform === "win32" ||
			(process.platform === "linux" && (Boolean(process.env.WSL_DISTRO_NAME) || Boolean(process.env.WSL_INTEROP))))
	) {
		const { offerWindowsLauncherChoice } = await import("./gui.js");
		if (await offerWindowsLauncherChoice()) return 130;
	}
	// A task piped to bare `pancode` would be discarded by the bannered boot; point at `run -`, the only spelling that
	// reads stdin (SPEC 6.2).
	if (!options.headless && !options.acp && process.env.PANCODE_INTERACTIVE === undefined && (await stdinHasData())) {
		process.stderr.write("pancode: a task on stdin needs a subcommand; use: pancode run -\n");
		return 2;
	}
	// ACP (and the GUI's sessions over it) and the interactive TUI have an operator to answer a keychain
	// prompt; headless runs and the non-interactive boot keep the Copilot runtime's keychain closed.
	if (options.acp || interactive) allowCopilotKeychain();
	let canonicalCwd: string | undefined;
	let canonicalHome: string | undefined;
	let concern: "home" | "system" | null = null;
	let deferWorkspaceCheck = false;
	let deferHomeCheck = false;
	let pantermHomeBoot = false;
	if (!options.headless && !options.acp) {
		const [{ realpathSync }, { homedir }, { workspaceConcern }] = await Promise.all([
			import("node:fs"),
			import("node:os"),
			import("../core/workspace-concern.js"),
		]);
		canonicalCwd = realpathSync(launchCwd);
		canonicalHome = realpathSync(homedir());
		concern = workspaceConcern(canonicalCwd, canonicalHome);
		// A PanTerm launcher window in the home folder boots straight into Panos at home with no pre-boot menu and no
		// confirmation card. Tabs opened for a project folder, a resume, or a staged child session are excluded; a
		// `/restart` handoff from an active home session preserves the marker so `homeSession` survives restart.
		pantermHomeBoot =
			!savedWorkspaceTarget &&
			interactive &&
			launcherWindow &&
			pantermHost &&
			options.resume === undefined &&
			!process.env.PANCODE_MAIL_LAUNCH?.trim() &&
			canonicalCwd === canonicalHome;
		// `interface.launchTarget: last-project` opens the first tab of a new window in the last project instead, read at
		// every window open; a gone project, a later tab or a restart keeps Home.
		if (pantermHomeBoot && !restartHandoff && pendingLauncherNotice === null) {
			const { launchTargetFolder } = await import("../lib/panterm/window-launch.js");
			const folder = await launchTargetFolder(canonicalHome).catch(() => null);
			try {
				if (folder !== null) {
					process.chdir(folder);
					canonicalCwd = folder;
					concern = workspaceConcern(folder, canonicalHome);
					pantermHomeBoot = false;
				}
			} catch {
				// The project vanished after it was found; the tab stays on Home.
			}
		}
		if (pantermHomeBoot) reportHomeSession(true);
		// Keep a workspace-recovery notice independent of real launcher notices until after `launchTarget: last-project`.
		if (pendingWorkspaceRecoveryNotice !== null) {
			pendingLauncherNotice =
				pendingLauncherNotice !== null
					? `${pendingLauncherNotice} ${pendingWorkspaceRecoveryNotice}`
					: pendingWorkspaceRecoveryNotice;
			pendingWorkspaceRecoveryNotice = null;
		}
		// Plain project folders (`concern === null`) skip pre-setup settings reads, select.js, and workspace confirmation.
		// Broad folders (`home`/`system`) defer when Home, first-run setup, or a live `/restart` handoff handles them.
		if (concern !== null && !restartHandoff && !pantermHomeBoot) {
			const mayOpenHome =
				!savedWorkspaceTarget &&
				interactive &&
				options.resume === undefined &&
				options.attach === undefined &&
				(await import("./select.js")).canSelect();
			deferHomeCheck = mayOpenHome && !homeSettingOff();
			deferWorkspaceCheck =
				!deferHomeCheck &&
				interactive &&
				options.route?.routes?.main === undefined &&
				!chatRouteChosen(options.route?.routeSet);
			if (!deferWorkspaceCheck && !deferHomeCheck) {
				const { confirmStartupWorkspace } = await import("./workspace-check.js");
				if (
					!(await confirmStartupWorkspace(
						canonicalCwd,
						pendingLauncherNotice !== null ? { notice: pendingLauncherNotice } : undefined,
					))
				)
					return 1;
				pendingLauncherNotice = null;
				if (process.cwd() !== launchCwd) {
					canonicalCwd = realpathSync(process.cwd());
					concern = workspaceConcern(canonicalCwd, canonicalHome);
				}
			}
		}
	}
	const routeState: RouteGateState = {
		startupSettings: undefined,
		startupSettingsSources: undefined,
		setupRan: false,
		lastKeptRouteNotice: null,
	};
	// The project-layer notice already printed, so the trusted rereads below print only a new one.
	let projectWarning: string | null = null;
	let hasStartupProjectWarning = false;
	const readStartupSettings = (): PancodeSettings => {
		const layered = readStrictLayeredSettings(process.cwd());
		const warning = formatSettingsLayerWarning(layered);
		if (warning !== null && warning !== projectWarning) writeDiagnostic(warning);
		projectWarning = warning;
		hasStartupProjectWarning = true;
		routeState.startupSettings = layered.settings;
		routeState.startupSettingsSources = layered.sources;
		return layered.settings;
	};
	let existingHome = false;
	let routeGateEvaluated = false;
	let willOpenHome = false;
	if (interactive) {
		existingHome = homeIsReturning();
		initializePancodeHome();
		// The user file remains a strict gate. Project layers retain their
		// established best-effort diagnostics, but every subsequent boot phase
		// consumes this same effective snapshot.
		routeState.startupSettings = readStartupSettings();
		const homeSetting = routeState.startupSettings.interface.home;
		// Inside PanTerm, PanTerm's process env keeps PANCODE_LAUNCHER_WINDOW=1 so user-opened tabs (`tab +`) also
		// boot Panos at home; a tab opened via the control channel for a project folder or a resume inherits that env
		// and must not be treated as a launcher window.
		const effectiveLauncherWindow = pantermHost ? false : launcherWindow;
		// Decide from cheap inputs first: plain project launches, saved workspace tabs, and PanTerm home boots skip select.js and home-screen.js.
		if (
			!savedWorkspaceTarget &&
			!pantermHomeBoot &&
			options.resume === undefined &&
			options.attach === undefined &&
			!restartHandoff &&
			homeSetting !== "off" &&
			canonicalCwd !== undefined &&
			canonicalHome !== undefined &&
			(effectiveLauncherWindow || concern !== null)
		) {
			const { canSelect } = await import("./select.js");
			if (canSelect()) {
				const { homeScreenEligible } = await import("../domains/session/home-entries.js");
				willOpenHome = homeScreenEligible({
					headless: Boolean(options.headless),
					acp: Boolean(options.acp),
					terminalLease: true,
					canSelect: true,
					resume: false,
					restartHandoff: false,
					launcherWindow: effectiveLauncherWindow,
					setting: homeSetting,
					env: process.env,
					cwd: canonicalCwd,
					home: canonicalHome,
				});
			}
		}
		// Returning users opening on Home must not be blocked by the launch directory's route gate before picking a
		// project that may have its own usable route; run the route gate after Home chooses a destination. First-run
		// setup (`!existingHome`) and non-Home launches still evaluate the route gate immediately.
		if (!(existingHome && willOpenHome)) {
			const gateExit = await evaluateInteractiveRouteGate(options, deps, existingHome, readStartupSettings, routeState);
			if (gateExit !== null) return gateExit;
			routeGateEvaluated = true;
		}
	} else if (!options.headless && !options.acp) {
		try {
			const effective = readLayeredSettings(process.cwd()).settings;
			const verdict = classifyDefaultConnection(applyCallRoutes(effective, options.route), deps.inspectRuntimeComponent);
			if (verdict.kind === "missing-component") {
				process.stderr.write(`${describeVerdict(verdict)}\n`);
			}
		} catch {
			// Unreadable settings surface through the normal boot path.
		}
	}
	let homeHandled = false;
	let starter: string | undefined;
	if (
		willOpenHome &&
		routeState.startupSettings?.interface.home !== "off" &&
		canonicalCwd !== undefined &&
		canonicalHome !== undefined
	) {
		const beforeHome = process.cwd();
		const homeResult = await runHomeWithFocusRelaunch(
			{
				cwd: canonicalCwd,
				home: canonicalHome,
				launcherWindow,
				...(pendingLauncherNotice !== null ? { notice: pendingLauncherNotice } : {}),
				starters: async () => (await import("../domains/plugins/index.js")).offeredStarters(),
			},
			launcherWindow,
		);
		pendingLauncherNotice = null;
		if ("exited" in homeResult) return homeResult.exited;
		const outcome = homeResult.outcome;
		if (outcome.kind === "exit") return 0;
		if (outcome.kind === "cancel") return 1;
		homeHandled = true;
		if (outcome.kind === "start-here") {
			const [{ realpathSync }, { workspaceConcern }] = await Promise.all([
				import("node:fs"),
				import("../core/workspace-concern.js"),
			]);
			canonicalCwd = realpathSync(process.cwd());
			concern = workspaceConcern(canonicalCwd, canonicalHome);
		} else if (process.cwd() !== beforeHome) {
			const [{ realpathSync }, { workspaceConcern }] = await Promise.all([
				import("node:fs"),
				import("../core/workspace-concern.js"),
			]);
			canonicalCwd = realpathSync(process.cwd());
			concern = workspaceConcern(canonicalCwd, canonicalHome);
			// Only explicit `start-here` (after its broad-folder confirmation) approves a broad workspace. If a TOCTOU
			// symlink swap moved an open/resume target into home or a system folder, require explicit confirmation.
			if (concern !== null) {
				homeHandled = false;
				deferHomeCheck = true;
			}
			projectWarning = null;
			routeState.startupSettings = readStartupSettings();
			routeGateEvaluated = false;
		}
		if (!routeGateEvaluated) {
			const gateExit = await evaluateInteractiveRouteGate(options, deps, true, readStartupSettings, routeState);
			if (gateExit !== null) return gateExit;
			routeGateEvaluated = true;
		}
		if (outcome.kind === "resume") {
			options = { ...options, resume: { kind: "id", id: outcome.id } };
		}
		starter = outcome.starter;
	}
	if (
		!homeHandled &&
		!restartHandoff &&
		!pantermHomeBoot &&
		concern !== null &&
		(deferWorkspaceCheck || deferHomeCheck)
	) {
		const beforeWorkspaceCheck = process.cwd();
		const [{ confirmStartupWorkspace }, { workspaceConcern }] = await Promise.all([
			import("./workspace-check.js"),
			import("../core/workspace-concern.js"),
		]);
		if (
			!(await confirmStartupWorkspace(beforeWorkspaceCheck, {
				afterSetup: routeState.setupRan,
				...(pendingLauncherNotice !== null ? { notice: pendingLauncherNotice } : {}),
			}))
		) {
			if (!routeState.setupRan) return 1;
			process.stdout.write(wrapToTerminal("Your model is set up. cd into a project folder and run pancode there."));
			return 0;
		}
		pendingLauncherNotice = null;
		if (process.cwd() !== beforeWorkspaceCheck) {
			const { realpathSync } = await import("node:fs");
			canonicalCwd = realpathSync(process.cwd());
			concern = canonicalHome !== undefined ? workspaceConcern(canonicalCwd, canonicalHome) : null;
			if (options.pantermWorkspace?.savedTarget) {
				options = { ...options, pantermWorkspace: { paneId: options.pantermWorkspace.paneId, savedTarget: false } };
			}
			// The picker chdir'd into a project; reload settings and re-run the route gate for the chosen workspace.
			projectWarning = null;
			routeState.startupSettings = readStartupSettings();
			const gateExit = await evaluateInteractiveRouteGate(options, deps, true, readStartupSettings, routeState);
			if (gateExit !== null) return gateExit;
		}
	}
	let trustCardNotices: string[] | undefined;
	if (interactive) {
		// One card for the repository's own configuration, before anything reads it into the session (S-76).
		const trustCheck = precheckProjectTrust(process.cwd());
		if (trustCheck.hasUntrustedSurface) {
			const managedLaunch =
				(process.env.PANCODE_MAIL_LAUNCH?.trim() ?? "").length > 0 ||
				(managedHerdrRef() !== null && (await import("../lib/herdr/remote-tab-host.js")).isManagedRemoteTabSession());
			const { launchTrustNotices, runProjectTrustCard } = await import("./project-trust-card.js");
			const outcome = managedLaunch ? "skipped" : await runProjectTrustCard(process.cwd());
			// Quitting the card opens no session, like declining the workspace check.
			if (outcome === "quit") return 1;
			if (outcome === "trusted" || (typeof outcome === "object" && outcome.kind === "partial")) {
				// The layers the card just trusted can replace the user's connections; that notice was not printed untrusted.
				const trustedSettings = readStartupSettings();
				const trustedVerdict = classifyDefaultConnection(
					applyCallRoutes(trustedSettings, options.route),
					deps.inspectRuntimeComponent,
				);
				if (trustedVerdict.kind === "missing-component") {
					process.stderr.write(missingComponentExitMessage(trustedVerdict));
					return 2;
				}
			}
			// The per-file notices are held after the card: a skipped card is answered by the header's `/trust`
			// reminder, and a trusted project names what its connections still need, also after `/trust`'s restart.
			trustCardNotices = launchTrustNotices(outcome, process.cwd(), routeState.startupSettings);
		} else if (trustCheck.hasTrustedProjectConnections && routeState.startupSettings !== undefined) {
			const { launchTrustNotices } = await import("./project-trust-card.js");
			trustCardNotices = launchTrustNotices("none", process.cwd(), routeState.startupSettings);
		}
	}
	let terminalLease: import("../interactive/terminal-lease.js").TerminalLease | undefined;
	try {
		if (interactive) {
			// A Windows prompt before this (setup, home, trust) holds raw mode. The TUI restores the mode it found when it
			// stops for an editor or a restart, so it has to find line mode (#53).
			if (process.platform === "win32") (await import("./select.js")).releaseRawMode();
			// Ask for the background before the lease owns stdin and before the
			// theme is created, so the palette matches a dark or light terminal.
			const { probeTerminalBackground } = await import("../core/terminal-background.js");
			await probeTerminalBackground();
			const { createProcessTerminalLease, instantShellEnabled } = await import("../interactive/terminal-lease.js");
			// A starter needs the lease too: its editor is the message box the text waits in (#117).
			if (instantShellEnabled() || starter !== undefined) {
				let stage0FrameId: number | null = null;
				const { withHostInterface } = await import("../core/terminal-host.js");
				const shellSources = routeState.startupSettingsSources ?? readLayeredSettings(process.cwd()).sources;
				// The probe above has named the terminal, so PanTerm's interface values apply from the first frame.
				const shellSettings = withHostInterface(
					routeState.startupSettings ?? readLayeredSettings(process.cwd()).settings,
					(path) => shellSources[path] !== undefined,
				);
				terminalLease = createProcessTerminalLease({
					settings:
						options.autonomy === undefined
							? shellSettings
							: { ...shellSettings, safety: { ...shellSettings.safety, autonomy: options.autonomy } },
					resumes: restartHandoff || opensOnSession(options),
					onStage0Commit: (frameId) => {
						stage0FrameId = frameId;
					},
				});
				if (stage0FrameId !== null) {
					const line = formatBootTrace("Stage 0 shell commit", `frameId=${stage0FrameId}`);
					if (line) terminalLease.deferDiagnostic("stderr", line);
				}
				if (starter !== undefined) {
					terminalLease.editor.setText(starter);
					terminalLease.tui.requestRender();
				}
			}
		}
		// The shell is on screen and taking keys, so Stage 1 loads in slices instead of one long block.
		if (terminalLease) {
			const { preloadStage1 } = await import("../entry/stage1-preload.js");
			await preloadStage1(terminalLease.abortSignal);
		}
		// The same run-overrides transport `run` uses (c16-E), so workers inherit the ceiling too.
		const result = await withRunOverrides(
			options.maxContextTokens === undefined ? {} : { maxContextTokens: options.maxContextTokens },
			() =>
				deps.bootOrchestrator({
					...options,
					...(routeState.startupSettings ? { startupSettings: routeState.startupSettings } : {}),
					...(routeState.startupSettingsSources !== undefined
						? { startupSettingsSources: routeState.startupSettingsSources }
						: {}),
					...(hasStartupProjectWarning ? { startupProjectWarning: projectWarning } : {}),
					...(trustCardNotices !== undefined ? { trustCardNotices } : {}),
					...(pendingLauncherNotice !== null ? { launcherNotice: pendingLauncherNotice } : {}),
					...(terminalLease ? { terminalLease } : {}),
				}),
		);
		return result.exitCode;
	} catch (error) {
		// Ctrl+C or a signal closed the lease while Stage 1 was hydrating, and boot
		// stopped at its next phase boundary. The shutdown that closed the lease
		// restores the terminal and sets the process exit code.
		if (terminalLease?.abortSignal.aborted && error === terminalLease.abortSignal.reason) return 0;
		try {
			await terminalLease?.fail();
		} catch (cleanupError) {
			// Preserve the established boot failure as the primary error. The lease
			// has already attempted every restoration step and reached `closed`.
			process.stderr.write(
				`PanCode: terminal cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n`,
			);
		}
		throw error;
	}
}
