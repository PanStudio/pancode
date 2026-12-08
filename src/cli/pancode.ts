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
import {
	consumeApprovedWorkspaceToken,
	isInsidePancodePaneHost,
	isLaunchedInPancodePaneHost,
} from "../core/pane-host-socket.js";
import { presetRoute } from "../core/presets.js";
import type { RestartTarget } from "../core/restart-handoff.js";
import { hasPendingRestartIntent } from "../core/restart-intent.js";
import { isRestartHandoff } from "../core/restart-status.js";
import { withRunOverrides } from "../core/run-overrides.js";
import { presetLeaves } from "../core/session-routing.js";
import { formatSettingsLayerWarning } from "../core/settings-layer-diagnostics.js";
import { readLayeredSettings, readStrictLayeredSettings, type SettingsOrigin } from "../core/settings-layers.js";
import { consumeLauncherWindowMarker } from "../core/terminal-host.js";
import { pancodeStatePath } from "../core/xdg.js";
import type { BootOptions } from "../entry/boot-options.js";
import { applyRouteOverlay } from "../entry/route-overlay.js";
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

/** Whether the user settings name a chat connection or a preset chat slot, read without creating or migrating the home. */
function chatRouteChosen(preset: string | undefined): boolean {
	const { settings, issues } = validateSettingsFile();
	const presets = { ...settings.presets, use: preset ?? settings.presets.use };
	return issues.length > 0 || Boolean(settings.chat.connection) || presetRoute({ presets }, "chat") !== null;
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
	install: typeof import("../domains/install/index.js"),
	readStartupSettings: () => PancodeSettings,
	state: RouteGateState,
): Promise<number | null> {
	const settings = state.startupSettings ?? readStartupSettings();
	const routed = applyRouteOverlay(settings, options.route);
	let verdict = classifyDefaultConnection(routed, deps.inspectRuntimeComponent);
	// The first boot after an upgrade installs a component the new version needs instead of stopping on it,
	// once per upgrade, unless updates are opted out or the install came from a bundle file.
	if (
		verdict.kind === "missing-component" &&
		install.claimComponentRestore(install.inspectInstallation().installer?.pinSource === "bundle-file")
	) {
		const { restoreConfiguredRuntimeComponents } = await import("../domains/install/runtime-components.js");
		const say = (text: string): void => void process.stderr.write(`PanCode: ${text}\n`);
		await restoreConfiguredRuntimeComponents(
			{ completedStep: say, note: say, warn: say, commandAdvice: () => undefined },
			{ settings: routed },
		);
		verdict = classifyDefaultConnection(routed, deps.inspectRuntimeComponent);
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
			options.route?.preset,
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
		const configuredVerdict = classifyDefaultConnection(
			presetLeaves(state.startupSettings),
			deps.inspectRuntimeComponent,
		);
		if (configuredVerdict.kind !== "usable" && configuredVerdict.kind !== "missing-credential") {
			process.stderr.write(`${describeVerdict(configuredVerdict)} Configuration did not complete; startup canceled.\n`);
			return 2;
		}
	}
	return null;
}

export async function runHomeWithFocusRelaunch(
	homeOptions: RunHomeScreenOptions,
	launcherWindow: boolean,
	hooks: {
		runHome?: typeof import("./home-screen.js").runHomeScreen;
		pendingVersion?: () => string | null;
		resolveTarget?: () => RestartTarget;
		preflight?: (target: RestartTarget) => string | null;
		relaunch?: (target: RestartTarget, preserveLauncherWindow: boolean) => Promise<{ started: boolean; code: number }>;
	} = {},
): Promise<{ outcome: Exclude<HomeScreenResult, { kind: "relaunch" }> } | { exited: number }> {
	const [{ runHomeScreen }, { readPancodeVersion }, { pendingInstalledVersion }, handoff] = await Promise.all([
		import("./home-screen.js"),
		import("../core/package-root.js"),
		import("../core/running-build.js"),
		import("../core/restart-handoff.js"),
	]);
	if (!hooks.pendingVersion) {
		try {
			readPancodeVersion();
		} catch {
			/* Unreadable package.json defers version check. */
		}
	}
	const failed = new Set<string>();
	const armed: { value: { version: string; target: RestartTarget } | null } = { value: null };
	const { notice: initialNotice, ...rest } = homeOptions;
	let notice = initialNotice;
	for (;;) {
		const outcome = await (hooks.runHome ?? runHomeScreen)({
			...rest,
			...(notice !== undefined ? { notice } : {}),
			onFocusIn: () => {
				const target = (hooks.resolveTarget ?? handoff.resolveRestartTarget)();
				const pending = target.switched
					? (target.version ?? target.root)
					: (hooks.pendingVersion ?? pendingInstalledVersion)();
				if (pending === null || failed.has(pending)) return false;
				if ((hooks.preflight ?? handoff.restartPreflight)(target) !== null) {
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
		const launched = hooks.relaunch
			? await hooks.relaunch(pending.target, launcherWindow)
			: await handoff.relaunchCurrentProcess({ target: pending.target, preserveLauncherWindow: launcherWindow });
		if (launched.started) return { exited: launched.code };
		failed.add(pending.version);
	}
}

export async function runPancodeCommand(
	requested: BootOptions = {},
	dependencies: Partial<PancodeCommandDependencies> = {},
): Promise<number> {
	const deps = { ...DEFAULT_DEPENDENCIES, ...dependencies };
	// Consume and delete the one-launch window marker and launcher notice unconditionally so no child pane, tool,
	// subshell, or restart handoff ever inherits them.
	const launcherWindow = consumeLauncherWindowMarker(process.env);
	let pendingLauncherNotice = consumeLauncherNotice(process.env);
	const launchCwd = process.cwd();
	let options = requested;
	const restartHandoff = !options.headless && !options.acp && hasPendingRestartIntent(pancodeStatePath(), launchCwd);
	if (options.sessionFile !== undefined || (options.skillPaths !== undefined && options.skillPaths.length > 0)) {
		// Resolve relative CLI path flags against the original launch directory before any home-screen or picker chdir.
		options = {
			...options,
			...(options.sessionFile !== undefined ? { sessionFile: resolve(launchCwd, options.sessionFile) } : {}),
			...(options.skillPaths !== undefined && options.skillPaths.length > 0
				? { skillPaths: options.skillPaths.map((entry) => resolve(launchCwd, entry)) }
				: {}),
		};
	}
	// `--resume <id|prefix>` resolves with `/resume`'s own resolver before any prompt or the shell takes the terminal,
	// so a miss or an ambiguous prefix ends the launch with exit 2; the orchestrator then receives the full id.
	if (options.resume?.kind === "id" && !options.headless && !options.acp) {
		const requestedId = options.resume.id;
		const [
			{ resolveSessionTarget },
			{ listSessionListing, sessionWithMissingCwd, validateReadableSessionForHome },
			{ formatUnreadableSessionMessage },
		] = await Promise.all([
			import("../domains/session/names.js"),
			import("../domains/session/history.js"),
			import("../engine/session.js"),
		]);
		const listing = listSessionListing(process.cwd());
		const match = resolveSessionTarget(listing.sessions, requestedId);
		let id = "id" in match ? match.id : undefined;
		if (id === undefined) {
			const unreadable = listing.unreadable.find((entry) => entry.id === requestedId);
			if (unreadable) {
				process.stderr.write(`pancode: ${formatUnreadableSessionMessage(unreadable)}\n`);
				return 1;
			}
			// A session recorded under a symlink alias is only admitted from a Home-launched pane host handoff, and
			// only after verifying its transcript is readable; ordinary CLI resume keeps exact-cwd + missing-cwd rules.
			if (isLaunchedInPancodePaneHost()) {
				const { realpathSync } = await import("node:fs");
				const viaHome = validateReadableSessionForHome(requestedId, realpathSync(process.cwd()));
				if (viaHome.ok) id = viaHome.meta.id;
				else if (viaHome.unreadable) {
					process.stderr.write(`pancode: ${viaHome.message}\n`);
					return 1;
				}
			}
			id ??= sessionWithMissingCwd(requestedId)?.id;
		}
		if (id === undefined) {
			if ("miss" in match) process.stderr.write(`pancode: ${match.miss}\n`);
			return 2;
		}
		options = { ...options, resume: { ...options.resume, id } };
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
	// A task piped to bare `pancode` would be discarded by the bannered boot; point at `run -`, the only spelling that
	// reads stdin (SPEC 6.2).
	if (!options.headless && !options.acp && process.env.PANCODE_INTERACTIVE === undefined && (await stdinHasData())) {
		process.stderr.write("pancode: a task on stdin needs a subcommand; use: pancode run -\n");
		return 2;
	}
	const insidePaneHost = isInsidePancodePaneHost();
	if (terminalLeaseEligible(options) && insidePaneHost) {
		// Every completed hosted process releases its workspace, including a
		// crash or signal exit, so its utility processes and sockets cannot linger. Interactive
		// shutdown ends the process itself, so the exit event is the one place
		// every clean path passes through. Registered before the first early return (a refused
		// home, a declined folder, an unusable route), or the launcher stays attached to the pane's shell.
		const { captureFailureForLauncher, clearWorkspaceExit, markWorkspaceExit, markWorkspacePid } = await import(
			"../domains/panes/workspace/exit-marker.js"
		);
		clearWorkspaceExit();
		markWorkspacePid();
		captureFailureForLauncher();
		process.once("exit", (code) => {
			if (!isRestartHandoff()) markWorkspaceExit(process.env, code);
		});
	}
	// ACP (and the GUI's sessions over it) and the interactive TUI have an operator to answer a keychain
	// prompt; headless runs and the non-interactive boot keep the Copilot runtime's keychain closed.
	const interactive = terminalLeaseEligible(options);
	if (options.acp || interactive) allowCopilotKeychain();
	let canonicalCwd: string | undefined;
	let canonicalHome: string | undefined;
	let concern: "home" | "system" | null = null;
	let workspaceApprovedByLauncher = false;
	let approvedBroadWorkspace: string | undefined;
	let deferWorkspaceCheck = false;
	let deferHomeCheck = false;
	if (!options.headless && !options.acp) {
		const [{ realpathSync }, { homedir }, { workspaceConcern }] = await Promise.all([
			import("node:fs"),
			import("node:os"),
			import("./workspace-concern.js"),
		]);
		canonicalCwd = realpathSync(launchCwd);
		canonicalHome = realpathSync(homedir());
		concern = workspaceConcern(canonicalCwd, canonicalHome);
		// Consume and delete the one-shot workspace approval token unconditionally so neither child tools
		// nor later commands inside the pane can inherit or replay it.
		workspaceApprovedByLauncher = consumeApprovedWorkspaceToken(canonicalCwd, {
			insidePaneHost,
			terminalLease: interactive,
		});
		if (workspaceApprovedByLauncher && concern !== null) approvedBroadWorkspace = canonicalCwd;
		// Plain project folders (`concern === null`) skip pre-setup settings reads, select.js, and workspace confirmation.
		// Broad folders (`home`/`system`) defer when Home, first-run setup, or a live `/restart` handoff handles them.
		if (concern !== null && !workspaceApprovedByLauncher && !restartHandoff) {
			const mayOpenHome =
				interactive && !insidePaneHost && options.resume === undefined && (await import("./select.js")).canSelect();
			deferHomeCheck = mayOpenHome && !homeSettingOff();
			deferWorkspaceCheck =
				!deferHomeCheck &&
				interactive &&
				options.route?.connection === undefined &&
				!chatRouteChosen(options.route?.preset);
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
					approvedBroadWorkspace = concern !== null ? canonicalCwd : undefined;
				} else {
					approvedBroadWorkspace = canonicalCwd;
				}
			}
		}
	} else {
		// Always clear any inherited one-shot approval token on headless/ACP boots too.
		consumeApprovedWorkspaceToken(null, { insidePaneHost, terminalLease: false });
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
	let installModule: typeof import("../domains/install/index.js") | undefined;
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
		installModule = await import("../domains/install/index.js");
		installModule.repairSettingsAfterUpgrade();
		// The user file remains a strict gate. Project layers retain their
		// established best-effort diagnostics, but every subsequent boot phase
		// consumes this same effective snapshot.
		routeState.startupSettings = readStartupSettings();
		const homeSetting = routeState.startupSettings.interface.home;
		// Decide from cheap inputs first: plain project launches skip select.js, home-entries.js, and home-screen.js.
		if (
			!insidePaneHost &&
			options.resume === undefined &&
			!restartHandoff &&
			homeSetting !== "off" &&
			canonicalCwd !== undefined &&
			canonicalHome !== undefined &&
			(launcherWindow || concern !== null)
		) {
			const { canSelect } = await import("./select.js");
			if (canSelect()) {
				const { homeScreenEligible } = await import("./home-entries.js");
				willOpenHome = homeScreenEligible({
					headless: Boolean(options.headless),
					acp: Boolean(options.acp),
					terminalLease: true,
					canSelect: true,
					resume: false,
					restartHandoff: false,
					launcherWindow,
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
			const gateExit = await evaluateInteractiveRouteGate(
				options,
				deps,
				existingHome,
				installModule,
				readStartupSettings,
				routeState,
			);
			if (gateExit !== null) return gateExit;
			routeGateEvaluated = true;
		}
	} else if (!options.headless && !options.acp) {
		try {
			const effective = readLayeredSettings(process.cwd()).settings;
			const verdict = classifyDefaultConnection(applyRouteOverlay(effective, options.route), deps.inspectRuntimeComponent);
			if (verdict.kind === "missing-component") {
				process.stderr.write(`${describeVerdict(verdict)}\n`);
			}
		} catch {
			// Unreadable settings surface through the normal boot path.
		}
	}
	let homeHandled = false;
	let fromHome = false;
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
			},
			launcherWindow,
		);
		pendingLauncherNotice = null;
		if ("exited" in homeResult) return homeResult.exited;
		const outcome = homeResult.outcome;
		if (outcome.kind === "exit") return 0;
		if (outcome.kind === "cancel") return 1;
		homeHandled = true;
		fromHome = true;
		if (outcome.kind === "start-here") {
			const [{ realpathSync }, { workspaceConcern }] = await Promise.all([
				import("node:fs"),
				import("./workspace-concern.js"),
			]);
			canonicalCwd = realpathSync(process.cwd());
			concern = workspaceConcern(canonicalCwd, canonicalHome);
			approvedBroadWorkspace = concern !== null ? canonicalCwd : undefined;
		} else if (process.cwd() !== beforeHome) {
			const [{ realpathSync }, { workspaceConcern }] = await Promise.all([
				import("node:fs"),
				import("./workspace-concern.js"),
			]);
			canonicalCwd = realpathSync(process.cwd());
			concern = workspaceConcern(canonicalCwd, canonicalHome);
			// Only explicit `start-here` (after its broad-folder confirmation) approves a broad workspace. If a TOCTOU
			// symlink swap moved an open/resume target into home or a system folder, require explicit confirmation.
			approvedBroadWorkspace = undefined;
			if (concern !== null) {
				homeHandled = false;
				deferHomeCheck = true;
			}
			projectWarning = null;
			routeState.startupSettings = readStartupSettings();
			routeGateEvaluated = false;
		}
		if (!routeGateEvaluated && installModule !== undefined) {
			const gateExit = await evaluateInteractiveRouteGate(
				options,
				deps,
				true,
				installModule,
				readStartupSettings,
				routeState,
			);
			if (gateExit !== null) return gateExit;
			routeGateEvaluated = true;
		}
		if (outcome.kind === "resume") {
			options = { ...options, resume: { kind: "id", id: outcome.id } };
		}
	}
	if (
		!homeHandled &&
		!restartHandoff &&
		concern !== null &&
		!workspaceApprovedByLauncher &&
		(deferWorkspaceCheck || deferHomeCheck)
	) {
		const beforeWorkspaceCheck = process.cwd();
		const [{ confirmStartupWorkspace }, { workspaceConcern }] = await Promise.all([
			import("./workspace-check.js"),
			import("./workspace-concern.js"),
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
			approvedBroadWorkspace = concern !== null ? canonicalCwd : undefined;
			// The picker chdir'd into a project; reload settings and re-run the route gate for the chosen workspace.
			projectWarning = null;
			routeState.startupSettings = readStartupSettings();
			if (installModule !== undefined) {
				const gateExit = await evaluateInteractiveRouteGate(
					options,
					deps,
					true,
					installModule,
					readStartupSettings,
					routeState,
				);
				if (gateExit !== null) return gateExit;
			}
		} else if (canonicalCwd !== undefined) {
			approvedBroadWorkspace = canonicalCwd;
		}
	}
	const startupSettings = routeState.startupSettings;
	if (startupSettings) {
		// The workspace launcher runs after the configuration gate, so a first
		// run answers its questions in the plain terminal, and before the lease,
		// so nothing has claimed the terminal the pane host is about to take.
		const { maybeLaunchWorkspace, withWorkspaceHandover } = await import("./workspace-launch.js");
		const launched = await withWorkspaceHandover(
			{
				launchCwd,
				...(approvedBroadWorkspace !== undefined ? { approvedWorkspace: approvedBroadWorkspace } : {}),
				...(fromHome || pendingLauncherNotice !== null ? { reattach: false } : {}),
				...(pendingLauncherNotice !== null ? { launcherNotice: pendingLauncherNotice } : {}),
			},
			() => maybeLaunchWorkspace(options, startupSettings),
		);
		if (launched !== null) return launched;
	}
	let trustCardNotices: string[] | undefined;
	if (interactive) {
		// One card for the repository's own configuration, before anything reads it into the session (S-76).
		// It runs after the workspace relaunch so only the process that hosts the session asks.
		const trustCheck = precheckProjectTrust(process.cwd());
		if (trustCheck.hasUntrustedSurface) {
			const { launchTrustNotices, runProjectTrustCard } = await import("./project-trust-card.js");
			const outcome = await runProjectTrustCard(process.cwd());
			// Quitting the card opens no session, like declining the workspace check.
			if (outcome === "quit") return 1;
			if (outcome === "trusted" || (typeof outcome === "object" && outcome.kind === "partial")) {
				// The layers the card just trusted can replace the user's connections; that notice was not printed untrusted.
				const trustedSettings = readStartupSettings();
				const trustedVerdict = classifyDefaultConnection(
					applyRouteOverlay(trustedSettings, options.route),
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
			// Ask for the background before the lease owns stdin and before the
			// theme is created, so the palette matches a dark or light terminal.
			const { awaitHandedTerminalSize, probeTerminalBackground } = await import("../core/terminal-background.js");
			await probeTerminalBackground();
			// Last before the lease, so everything above already ran while the pane host's client attached.
			await awaitHandedTerminalSize();
			const { createProcessTerminalLease, instantShellEnabled } = await import("../interactive/terminal-lease.js");
			if (instantShellEnabled()) {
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
					onStage0Commit: (frameId) => {
						stage0FrameId = frameId;
					},
				});
				if (stage0FrameId !== null) {
					const line = formatBootTrace("Stage 0 shell commit", `frameId=${stage0FrameId}`);
					if (line) terminalLease.deferDiagnostic("stderr", line);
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
