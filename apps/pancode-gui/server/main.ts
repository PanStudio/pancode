// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import { backgroundCapability } from "../contracts/launch-capability.js";
import { Supervisor } from "./acp/supervisor.js";
import { createApp } from "./app.js";
import { networkHosts } from "./http/auth.js";
import { backgroundEnvironment } from "./launcher/background-config.js";
import type { PhoneAccessMode, PhoneAccessOutcome, PhoneAccessUi } from "./launcher/phone.js";
import { listenPorts } from "./launcher/ports.js";
import { restrictNetwork } from "./network-policy.js";
import { listenAddress, serverOptions } from "./options.js";
import {
	getVersionInfo,
	leavePlacesOpen,
	markPancodeAgentProcess,
	ownerState,
	qrMatrix,
	qrTextRows,
	registerRunningBuild,
	relaunchPancodeProcessEnv,
	resolvePackageRoot,
	resolvePancodeDirs,
	runningBuildId,
	startDailyUpdates,
	startedUnderPancodeAgent,
	terminalBackground,
} from "./pancode/http-shims.js";
import { autoOpenBrowser, focusAppWindow, isSshSession, openApp, startPrivateGui } from "./process-policy.js";
import { type RelaunchSteps, relaunchWindow } from "./relaunch-model.js";
import { CliRunner } from "./services/cli-runner.js";
import { ClientRegistry, tailnetDevicesFile } from "./services/clients.js";
import { ConnectionsService } from "./services/connections-cli.js";
import { ContestService } from "./services/contests.js";
import { EventHub } from "./services/event-hub.js";
import { EvidenceService } from "./services/evidence.js";
import { FleetService } from "./services/fleet.js";
import { HostAttachments, readyPort } from "./services/host-attach.js";
import { HostsService } from "./services/hosts.js";
import { HubService } from "./services/hub.js";
import { IdleExit } from "./services/idle-exit.js";
import { lifecycleLog } from "./services/log.js";
import { OperationRegistry } from "./services/operations.js";
import { ProblemReportsService } from "./services/problem-reports.js";
import { ProgramsService } from "./services/programs.js";
import { ProjectReviewService } from "./services/project-review.js";
import { ReportsService } from "./services/reports.js";
import { SessionService } from "./services/sessions.js";
import { SettingsService } from "./services/settings.js";
import { SetupService } from "./services/setup.js";
import { SystemService } from "./services/system.js";
import { TelemetryService } from "./services/telemetry.js";
import { TraceService } from "./services/traces.js";
import { WorkspaceService } from "./services/workspaces.js";
import { AppFiles } from "./state/files.js";
import { TailnetServeManager } from "./tailnet-serve.js";
import { readStdinToken } from "./token-stdin.js";
import { WorkerHost } from "./worker/host.js";

export { prepareGuiUninstall } from "./launcher/uninstall.js";
export { openBrowser } from "./process-policy.js";

export async function offerWindowsLauncherChoice(
	select: Parameters<typeof import("./launcher/windows.js").offerWindowsLauncherChoice>[1],
): Promise<boolean> {
	const [{ defaultBackgroundDir }, { offerWindowsLauncherChoice: offer }] = await Promise.all([
		import("./launcher/background.js"),
		import("./launcher/windows.js"),
	]);
	return offer(await defaultBackgroundDir(), select);
}

export async function offerPhoneAccess(ui: PhoneAccessUi, mode: PhoneAccessMode): Promise<PhoneAccessOutcome> {
	const [{ defaultBackgroundDir }, { offerPhoneAccess: offer }] = await Promise.all([
		import("./launcher/background.js"),
		import("./launcher/phone.js"),
	]);
	return offer(
		await defaultBackgroundDir(),
		{
			node: process.execPath,
			entry: fileURLToPath(import.meta.url),
			icon: join(resolvePackageRoot(), "dist/gui/client/icon-192.png"),
		},
		ui,
		mode,
	);
}

function printTailnetQr(url: string): void {
	if (!process.stderr.isTTY) return;
	let matrix: boolean[][];
	try {
		matrix = qrMatrix(url);
	} catch {
		// QR encoding is best-effort (long URLs exceed QR capacity); the URL line above is already printed.
		return;
	}
	const rows = qrTextRows(matrix, terminalBackground() !== "light");
	if (rows.length === 0 || (process.stderr.columns || 80) < (rows[0]?.length ?? 0)) return;
	process.stderr.write(`${rows.join("\n")}\n`);
}

declare const __PANCODE_GUI_BUNDLED__: boolean;
const bundled = typeof __PANCODE_GUI_BUNDLED__ !== "undefined" && __PANCODE_GUI_BUNDLED__;
export async function inspectGuiBackground(fix: boolean) {
	const { defaultBackgroundDir, inspectBackground } = await import("./launcher/background.js");
	return inspectBackground(
		await defaultBackgroundDir(),
		{
			node: process.execPath,
			entry: fileURLToPath(import.meta.url),
			icon: join(resolvePackageRoot(), "dist/gui/client/icon-192.png"),
		},
		fix,
	);
}

let ownedPrivate: { child: ReturnType<typeof startPrivateGui>; port: number; token: string } | null = null;
export function closeOwnedGuiServer() {
	ownedPrivate?.child.stdin.end();
}
/**
 * Reuse a verified running GUI in this home, or this process's parent-EOF private server for `pagePath`,
 * starting a new parent-EOF private server only when none is live. Mints a fresh single-use launch ticket
 * only when `mintTicket` is true.
 */
export async function resolveGuiSessionLink(
	pagePath: string,
	mintTicket = true,
): Promise<{ url: string | null; plainUrl: string }> {
	const { path } = serverOptions(["--path", pagePath]);
	const { discoverApp, appLinks } = await import("./launcher/foreground.js");
	const running = await discoverApp("ssh");
	if (running) {
		const plainUrl = `http://127.0.0.1:${running.port}${path}`;
		return { url: mintTicket ? await appLinks(running, path).local() : null, plainUrl };
	}
	const { launchTicket, remoteServerMeta } = await import("./local-server.js");
	if (ownedPrivate) {
		const current = ownedPrivate;
		const plainUrl = `http://127.0.0.1:${current.port}${path}`;
		if (!mintTicket) {
			if (await remoteServerMeta(current.port, current.port, current.token)) return { url: null, plainUrl };
		} else {
			const ticket = await launchTicket(current.port, current.token);
			if (ticket) return { url: `${plainUrl}#ticket=${ticket}`, plainUrl };
		}
		if (current.child.exitCode === null && current.child.signalCode === null)
			throw new Error(
				mintTicket ? "The local web server did not issue a launch ticket." : "The local web server did not answer.",
			);
		if (ownedPrivate === current) ownedPrivate = null;
	}
	const token = randomBytes(32).toString("base64url");
	const child = startPrivateGui(fileURLToPath(import.meta.url), path, token, {
		...relaunchPancodeProcessEnv(),
		PANCODE_PACKAGE_ROOT: resolvePackageRoot(),
	});
	const { port } = await readyPort(child, 20_000, "Local web server", "Web server").catch((error: unknown) => {
		child.stdin.end();
		child.kill("SIGTERM");
		throw error;
	});
	child.stdout.resume();
	for (const handle of [child.stdin, child.stdout, child.stderr, child]) (handle as { unref?: () => void }).unref?.();
	if (child.exitCode === null && child.signalCode === null) {
		ownedPrivate = { child, port, token };
		child.once("exit", () => {
			if (ownedPrivate?.child === child) ownedPrivate = null;
		});
	}
	const plainUrl = `http://127.0.0.1:${port}${path}`;
	if (!mintTicket) return { url: null, plainUrl };
	const ticket = await launchTicket(port, token);
	if (!ticket) throw new Error("The local web server issued no launch ticket.");
	return { url: `${plainUrl}#ticket=${ticket}`, plainUrl };
}
export async function main(args = process.argv.slice(2)) {
	const appClient = fileURLToPath(new URL(bundled ? "./client/" : "../dist/client/", import.meta.url));
	const clientDir =
		bundled || existsSync(join(appClient, "index.html")) ? appClient : join(resolvePackageRoot(), "dist/gui/client");
	const launch = () =>
		process.env.PANCODE_DESKTOP_NODE
			? {
					node: process.env.PANCODE_DESKTOP_NODE,
					entry: join(resolvePackageRoot(), "dist/gui/server.js"),
					icon: join(resolvePackageRoot(), "dist/gui/client/icon-192.png"),
				}
			: {
					node: process.execPath,
					...(!bundled ? { loader: fileURLToPath(import.meta.resolve("tsx")) } : {}),
					entry: fileURLToPath(import.meta.url),
					icon: join(clientDir, "icon-192.png"),
				};
	if (args[0] === "managed-background") {
		const { background } = await import("./launcher/background.js");
		const root = resolvePackageRoot();
		await background(args.slice(1), {
			node: process.env.PANCODE_DESKTOP_NODE || process.execPath,
			entry: join(root, "dist/gui/server.js"),
			icon: join(root, "dist/gui/client/icon-192.png"),
		});
		return;
	}
	if (args[0] === "background") {
		const { background } = await import("./launcher/background.js");
		await background(args.slice(1), launch());
		return;
	}
	if (args[0] === "launcher") {
		const { launcher } = await import("./launcher/install.js");
		await launcher(args.slice(1), launch());
		return;
	}
	const values = serverOptions(args);
	// A session's /web starts this file without the command that marks the process, so it marks itself.
	if (values.tokenStdin) markPancodeAgentProcess();
	const open = !isSshSession(process.env) && (values.open === "always" || (values.open === "auto" && autoOpenBrowser()));
	// True when the launcher focused the window it owns instead of opening the link.
	const openLink = (href: string, reuse = false) =>
		openApp(href, process.env, undefined, reuse && !values.newWindow, { newWindow: values.newWindow }).then(
			(result) => {
				if (values.newWindow && result === "handed-off") {
					console.error(
						"[pancode:gui] Browser opener cannot guarantee a separate window; handed the open request to the opener.",
					);
				}
				return result === "focused";
			},
			() => {
				console.error("[pancode:gui] Could not open PanCode. Open the printed URL manually.");
				return false;
			},
		);
	// A person at a terminal gets guidance; a pipe, a script or a test gets only the link on stdout.
	const hint = (line: string) => {
		if (process.stderr.isTTY) console.error(`[pancode:gui] ${line}`);
	};
	const reopen = async (
		local: () => Promise<string>,
		network: () => Promise<string | null>,
		tailnetLink: () => Promise<string | null>,
		ask: RelaunchSteps["ask"],
	) => {
		console.log(`[pancode:gui] ${await local()}`);
		const away = await network();
		if (away) console.log(`[pancode:gui] From another machine: ${away}`);
		const secure = await tailnetLink();
		if (secure) {
			console.log(`[pancode:gui] On Tailscale: ${secure}`);
			printTailnetQr(secure);
		}
		if (!open) return;
		if (values.newWindow) {
			await openLink(await local(), false);
			return;
		}
		const outcome = await relaunchWindow(values.path, {
			ask,
			focus: () => focusAppWindow(),
			open: async (reuse) => openLink(await local(), reuse),
		});
		if (outcome !== "opened") hint("Brought the open PanCode window forward.");
		if (outcome === "page-not-shown")
			console.error(
				"[pancode:gui] The open window was brought forward but could not be shown that page. Open the printed URL in it.",
			);
	};
	let backgroundAbsent = false;
	if (values.reuse === "preferred") {
		const { discoverApp, appLinks } = await import("./launcher/foreground.js");
		const running = await discoverApp("network-link");
		if (running) {
			const { local, network, tailnet } = appLinks(running, values.path);
			const { showPage } = await import("./local-server.js");
			return reopen(local, network, tailnet, (path) => showPage(running.port, running.token, path));
		}
	}
	if (values.reuse !== "never") {
		const background = await import("./launcher/background.js");
		const directory = await background.defaultBackgroundDir();
		const version = getVersionInfo().pancode;
		const reused = startedUnderPancodeAgent()
			? {
					kind: "unavailable" as const,
					reason: "A PanCode agent started this command, so it gets no sign-in to the background app.",
				}
			: values.reuse === "required"
				? await background
						.tryStartBackground(directory, resolvePackageRoot(), undefined, undefined, launch())
						.then((url) => (url ? { kind: "open" as const, url, running: null } : { kind: "absent" as const }))
				: await background.preferBackground(
						directory,
						resolvePackageRoot(),
						undefined,
						undefined,
						process.platform,
						version,
						launch(),
					);
		if (reused.kind === "open") {
			const url = new URL(values.path, reused.url);
			if ("restartedFrom" in reused)
				console.error(
					`[pancode:gui] Restarted the idle background app from PanCode ${reused.restartedFrom} to ${reused.running ?? version}.`,
				);
			if ("warning" in reused && reused.warning) console.error(`[pancode:gui] Warning: ${reused.warning}`);
			if (reused.running && reused.running !== version)
				console.error(
					`[pancode:gui] The background app is still running PanCode ${reused.running}; this installation is ${version}. Restart it to use this version: pancode gui background restart`,
				);
			return reopen(
				() => background.ticketUrl(directory, url.href),
				() => background.networkTicketUrl(directory, url.href),
				() => background.tailnetTicketUrl(directory, url.href),
				(path) => background.showBackgroundPage(directory, Number(url.port || 80), path),
			);
		}
		// The flag's promise is that no second server starts. With no background app there is nothing to reuse.
		if (values.reuse === "required")
			throw new Error(
				reused.kind === "unavailable"
					? reused.reason
					: "--reuse-background found no background app for this installation. Install one with pancode gui background install, or run pancode gui without the flag.",
			);
		if (reused.kind === "unavailable")
			console.error(`[pancode:gui] ${reused.reason} Starting a private server for this terminal instead.`);
		backgroundAbsent = reused.kind === "absent";
	}
	if (bundled && values.fixture) throw new Error("Fabricated tool fixtures are available in source mode only.");
	// A fresh launch token on every start: a copy of an earlier one, and its credentials, open nothing.
	const persistent = values.persistent
		? await (await import("./launcher/background.js")).rotateBackgroundToken(values.persistent)
		: undefined;
	if (persistent) Object.assign(process.env, backgroundEnvironment(persistent));
	const port = persistent?.port ?? values.port;
	const address = persistent?.listen === undefined ? values.listen : listenAddress(persistent.listen);
	const tailnetEnabled = persistent?.tailnet === true || values.tailnet;
	// Read before anything starts, so a parent that sends nothing costs no workers or children.
	const stdinToken = values.tokenStdin ? await readStdinToken(process.stdin) : undefined;
	if (values.attachRunning) {
		if (process.stdin.isTTY || process.stdout.isTTY) throw new Error("An attachment requires private pipes.");
		const { discoverApp, AmbiguousGuiError } = await import("./launcher/foreground.js");
		const running = await discoverApp("ssh").catch((error: unknown) => {
			if (error instanceof AmbiguousGuiError) console.log("[pancode:gui] ambiguous");
			throw error;
		});
		if (running) {
			const { serveAttachProofs } = await import("./launcher/attach-pipe.js");
			await serveAttachProofs(running.port, running.token, () => ownerState(running) === "alive");
			return;
		}
	}
	const releaseFetch = restrictNetwork();
	if (!existsSync(join(clientDir, "index.html")))
		throw new Error("Client build is missing. Run pnpm --filter pancode-gui build before starting.");
	const scratch = values.fixture ? await mkdtemp(join(tmpdir(), "pancode-gui-fixture-")) : undefined;
	const env = scratch
		? {
				...process.env,
				PATH: "",
				PANCODE_HOME: scratch,
				...Object.fromEntries(
					["CONFIG", "DATA", "STATE", "CACHE"].map((role) => [`PANCODE_${role}_DIR`, join(scratch, role.toLowerCase())]),
				),
			}
		: process.env;
	const settings = { fixture: values.fixture, installDelayMs: 900, operator: !startedUnderPancodeAgent() };
	if (!scratch) {
		registerRunningBuild("gui");
		// The startup version is cached before an in-place upgrade can overwrite package.json.
		getVersionInfo();
		// The GUI has no footer: a native install updates itself in the background, as a terminal session does.
		startDailyUpdates(releaseFetch);
	}
	const compiledDirectory = bundled ? new URL("./", import.meta.url) : undefined;
	const reads = new WorkerHost("reads", settings, env, compiledDirectory),
		ops = new WorkerHost("ops", settings, env, compiledDirectory);
	const hub = new EventHub(),
		operations = new OperationRegistry(hub);
	const stateRoot = scratch ? join(scratch, "state") : resolvePancodeDirs().state;
	const files = new AppFiles(stateRoot);
	leavePlacesOpen();
	const workspaces = new WorkspaceService(files, reads),
		supervisor = new Supervisor(workspaces, files, hub, env, undefined, undefined, (cwd, sessionId, owner) =>
			ops.call("sessions.recover", { cwd, sessionId, ...owner }),
		);
	try {
		await supervisor.reconcile();
	} catch (error) {
		await supervisor.shutdown();
		await Promise.all([reads.close(), ops.close()]);
		throw error;
	}
	const cli = new CliRunner(env);
	const sessions = new SessionService(supervisor, workspaces, reads, cli);
	// The user's turn limit, read at startup and after the app writes it; until the first read the default holds.
	// A read that fails because the server is already stopping is not news to the user (it followed a --tailnet
	// refusal with a worker-queue error), so only a read failing while the server runs is reported.
	let stoppingReads = false;
	const settingsService = new SettingsService(reads, workspaces, ops, {
		cwd: () => realpath(stateRoot),
		apply: (capacity) => supervisor.setTurnCapacity(capacity),
		failed: (error) => {
			if (stoppingReads) return;
			console.error(
				`[pancode:gui] Could not read interface.guiTurnCapacity; keeping ${supervisor.turnCapacity}: ${error instanceof Error ? error.message : String(error)}`,
			);
		},
	});
	void settingsService.applyTurnCapacity({ background: true });
	const setup = new SetupService(reads, env, workspaces);
	const token = persistent?.token ?? stdinToken ?? randomBytes(32).toString("base64url");
	let log: Awaited<ReturnType<typeof lifecycleLog>>;
	try {
		log = await lifecycleLog(values.logFile);
	} catch (error) {
		await Promise.all([supervisor.shutdown(), cli.close(), reads.close(), ops.close()]);
		if (scratch) await rm(scratch, { recursive: true, force: true });
		throw error;
	}
	let origin = `http://127.0.0.1:${port}`;
	/** What the `--listen` listener answers to once it is bound; a loopback-only server keeps none. */
	let network: string[] = [];
	const attachments = new HostAttachments({
		// Open uses only the installation's registered endpoints, never a project override.
		endpoints: () => reads.call("hosts.endpoints", {}),
		local: () => ({ pancode: getVersionInfo().pancode, build: runningBuildId }),
		hub,
		env,
	});
	// Held here so the opener's URL carries a single-use launch ticket rather than the launch token.
	const clients = new ClientRegistry(Date.now, tailnetDevicesFile(stateRoot));
	const tailnetManager = tailnetEnabled ? new TailnetServeManager(env) : null;
	const isIdle = () => !(operations.activeCount || cli.activeCount || setup.busy) && supervisor.restartSafe;
	const app = createApp({
		token,
		clients,
		origin: () => origin,
		network: () => network,
		tailnet: () => tailnetManager?.access ?? null,
		tailnetError: () => tailnetManager?.error ?? null,
		hub,
		operations,
		toolchain: new ProgramsService(reads, ops, operations, hub),
		traces: new TraceService(reads),
		telemetry: new TelemetryService(reads, (id) => supervisor.knows(id)),
		settings: settingsService,
		setup,
		fleet: new FleetService(reads),
		machines: new HostsService(reads, ops, workspaces, operations, attachments),
		attachments,
		system: new SystemService(reads, workspaces, ops),
		hubService: new HubService(reads, cli, workspaces, ops),
		review: new ProjectReviewService(cli, workspaces),
		reports: new ReportsService(cli, workspaces),
		problemReports: new ProblemReportsService(ops, workspaces),
		evidence: new EvidenceService(reads, cli, workspaces, operations),
		contests: new ContestService(reads, cli, workspaces, operations),
		connections: new ConnectionsService(cli, workspaces, settingsService, operations, supervisor),
		sessions,
		idle: isIdle,
		clientDir,
		pwa: !!persistent,
		desktopManaged: () => !!values.persistent && existsSync(join(dirname(values.persistent), "windows.json")),
		...(process.env.NODE_ENV === "test"
			? {
					runtime: async () => ({
						server: { entry: import.meta.url, packageRoot: resolvePackageRoot(), execArgv: process.execArgv },
						reads: await reads.call("runtime.info", {}),
						ops: await ops.call("runtime.info", {}),
					}),
				}
			: {}),
	});
	// The background app prefers its configured port and falls back to the next documented one when another
	// program owns it; launchers probe the same ports in the same order. A private server never falls back,
	// because its caller named the port or asked for any free one.
	const candidates = persistent ? listenPorts(port) : [port];
	// Service managers probe HTTP readiness, not stdout. Neither surface reports ready before publication.
	let accepting = false;
	const listenerFetch = (listener: "loopback" | "network") => (request: Request, env?: object) =>
		accepting ? app.fetch(request, { ...env, pancodeListener: listener }) : new Response(null, { status: 503 });
	const server = createAdaptorServer({ fetch: listenerFetch("loopback"), hostname: "127.0.0.1" });
	// Loopback stays the address launchers, the background app's own tools and fleet attach dial; the address
	// `--listen` names is a second listener on the same port for browsers on other machines.
	const remote = address ? createAdaptorServer({ fetch: listenerFetch("network"), hostname: address }) : undefined;
	const listeners = remote ? [server, remote] : [server];
	let retrying = false;
	// One listener for the whole sequence: a failed attempt leaves its own callback registered.
	server.once("listening", () => void announce().catch(() => fail("could not publish GUI listener")));
	const publishListener = async (port: number, listen: string | null, tailnet: boolean) => {
		// An app an agent started is not listed: the operator's next /web must find only their own.
		if (values.tokenStdin || scratch || closing || startedUnderPancodeAgent()) return;
		const { recordForeground, forgetForeground } = await import("./launcher/foreground.js");
		if (closing) return;
		await recordForeground(port, listen, token, tailnet);
		if (closing) await forgetForeground(token);
		else recorded = true;
	};
	const announce = async () => {
		const { port } = server.address() as AddressInfo;
		origin = `http://127.0.0.1:${port}`;
		// Do not advertise a network address before the second listener holds it.
		let reached: string | null = null;
		if (remote && address) {
			const bound = new Promise<boolean>((resolve) => {
				remote.once("listening", () => resolve(true));
				remote.once("error", () => resolve(false));
			});
			remote.listen(port, address);
			if (await bound) {
				network = networkHosts(address, port, hostname());
				reached = `http://${network[0]}`;
			}
		}
		// The service manager's local readiness deadline is shorter than the two Tailscale probes combined.
		if (tailnetManager && !persistent) {
			const published = await tailnetManager.start(port, false);
			if (closing) return;
			if (!published.ok) {
				console.error(`[pancode:gui] ${published.reason}`);
				console.error(
					"[pancode:gui] --tailnet needs Tailscale signed in on this computer; `pancode gui` without --tailnet serves this computer only.",
				);
				fail(`tailnet error: ${published.reason}`, false);
				return;
			}
		}
		// A plain launch uses the service manager for managed apps, even when they listen on the network.
		await publishListener(port, reached && !persistent ? (address ?? null) : null, !!tailnetManager && !persistent);
		if (closing) return;
		accepting = true;
		// A single-use ticket, never the launch token: the printed link and the opener's argv each spend their own.
		const launchUrl = () => `${origin}${values.path}#ticket=${clients.launchTicket().ticket}`;
		if (scratch) console.log(`[pancode:gui] Fabricated tool fixture; isolated state: ${scratch}`);
		// A parent that wrote the token over stdin already holds it; its ready line carries only the address.
		console.log(
			persistent
				? `[pancode:gui] Background app ready at ${origin}.`
				: values.tokenStdin
					? `[pancode:gui] ${origin}${values.path}`
					: `[pancode:gui] ${launchUrl()}`,
		);
		void log.write(`Listening at ${origin}; idle exit ${values.idleLabel ?? "disabled"}.`).catch(failLog);
		if (!persistent) {
			hint(
				values.idleMs === undefined
					? "PanCode runs while this terminal stays open. Press Ctrl+C to stop it."
					: "PanCode stops after it has been idle. Press Ctrl+C to stop it now.",
			);
			if (backgroundAbsent && backgroundCapability(process.platform).available)
				hint(
					"For a stable address that survives this terminal and installs as an app: pancode gui background install --open",
				);
		}
		if (reached) {
			console.log(
				persistent
					? `[pancode:gui] Also listening at ${reached}.`
					: `[pancode:gui] From another machine: ${reached}${values.path}${values.tokenStdin ? "" : `#ticket=${clients.launchTicket(true).ticket}`}`,
			);
			warnPlaintextListen();
			void log.write(`Listening at ${reached}.`).catch(failLog);
		}
		if (tailnetManager && persistent) await tailnetManager.start(port, true);
		if (closing) return;
		const tailnetUrl = tailnetManager?.access?.origin;
		if (tailnetUrl) {
			if (persistent) {
				console.log(`[pancode:gui] Also available on Tailscale at ${tailnetUrl}.`);
			} else {
				const printed = `${tailnetUrl}${values.path}${values.tokenStdin ? "" : `#ticket=${clients.launchTicket(true).ticket}`}`;
				console.log(`[pancode:gui] On Tailscale: ${printed}`);
				printTailnetQr(printed);
			}
			void log.write(`Published on Tailscale at ${tailnetUrl}.`).catch(failLog);
		}
		if (open)
			void openApp(launchUrl(), process.env, undefined, false, { newWindow: values.newWindow }).then(
				(result) => {
					if (values.newWindow && result === "handed-off") {
						console.error(
							"[pancode:gui] Browser opener cannot guarantee a separate window; handed the open request to the opener.",
						);
					}
				},
				() => {
					console.error("[pancode:gui] Could not open PanCode. Open the printed URL manually.");
					void log.write("Could not open PanCode; server remains available.").catch(failLog);
				},
			);
	};
	let warnedPlaintextListen = false;
	const warnPlaintextListen = () => {
		if (warnedPlaintextListen) return;
		warnedPlaintextListen = true;
		console.error(
			"[pancode:gui] warning: --listen serves plain HTTP on the network without encryption unless tunneled (e.g. Tailscale); use --tailnet for HTTPS.",
		);
	};
	if (remote && address) {
		remote.on("close", () => {
			network = [];
		});
		remote.on("error", (error: NodeJS.ErrnoException) => {
			if (closing) return;
			if (persistent && !remote.listening) {
				if (!retrying) {
					console.error(`[pancode:gui] Cannot listen on ${address} (${error.message}); retrying every 5 seconds.`);
					retrying = true;
					remote.once("listening", () => {
						const { port } = remote.address() as AddressInfo;
						network = networkHosts(address, port, hostname());
						if (!closing) {
							console.log(`[pancode:gui] Also listening at http://${network[0]}.`);
							warnPlaintextListen();
						}
					});
				}
				setTimeout(() => {
					if (!closing) remote.listen((server.address() as AddressInfo).port, address);
				}, 5_000).unref();
				return;
			}
			const own = Object.values(networkInterfaces())
				.flat()
				.filter((entry) => entry && !entry.internal && !entry.address.startsWith("fe80:"))
				.map((entry) => entry?.address);
			console.error(
				`[pancode:gui] Cannot listen on ${address}: ${error.message}. This machine's addresses: ${own.join(", ") || "none"}.`,
			);
			fail(`listen error: ${errorMessage(error)}`, false);
		});
	}
	const listen = () => {
		server.listen(candidates[0], "127.0.0.1");
	};
	const sanitizeLogText = (text: string) => text.replace(/#(?:ticket|token)=[^\s]*/gu, "#<redacted>");
	const errorMessage = (error: unknown) => sanitizeLogText(error instanceof Error ? error.message : String(error));
	const idle =
		values.idleMs === undefined
			? undefined
			: new IdleExit(
					values.idleMs,
					() =>
						!!(
							operations.activeCount ||
							cli.activeCount ||
							setup.busy ||
							reads.pendingCount ||
							ops.pendingCount ||
							supervisor.busy
						),
					() => {
						void close(`idle exit after ${values.idleLabel}`).catch(failClose);
					},
				);
	for (const listener of listeners)
		listener.prependListener("request", (_request, response) => {
			const release = idle?.hold();
			if (release) response.once("close", release);
		});
	let closing = false;
	/** Whether this process published the home's foreground app record, which it withdraws on close. */
	let recorded = false;
	let stopUpgradeWatch: (() => void) | undefined;
	const close = async (reason: string) => {
		if (closing) return;
		closing = true;
		stoppingReads = true;
		accepting = false;
		idle?.stop();
		stopUpgradeWatch?.();
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
		process.removeListener("SIGHUP", onSignal);
		if (values.tokenStdin) {
			process.stdin.removeListener("end", onStdinEnd);
			process.stdin.removeListener("error", onStdinError);
			// The launcher's stdin, read for its end, would keep the process alive after a signal stopped everything else.
			process.stdin.destroy();
		}
		// Flush the stop reason before shutting down workers so an interrupted exit still records why it began.
		await log.write(`Stopping (${reason}).`).catch(() => {
			// A broken log must not block server, worker or child shutdown; the final log write still reports it.
		});
		for (const listener of listeners) {
			listener.close();
			if ("closeAllConnections" in listener) listener.closeAllConnections();
		}
		clients.flush();
		sessions.board.close();
		await Promise.all([
			tailnetManager?.stop() ?? Promise.resolve(),
			supervisor.shutdown(),
			cli.close(),
			setup.close(),
			attachments.stopAll(),
		]);
		await Promise.all([reads.close(), ops.close()]);
		if (scratch) await rm(scratch, { recursive: true, force: true });
		if (recorded) await (await import("./launcher/foreground.js")).forgetForeground(token).catch(() => undefined);
		try {
			await log.write(`Stopped (${reason}); owned work and children settled.`);
		} finally {
			await log.close();
		}
	};
	// `banner` is false when the caller already said why it stops, as a --tailnet or --listen refusal does.
	const fail = (reason: string, banner = true) => {
		if (banner) console.error(`[pancode:gui] Shutting down: ${reason}`);
		process.exitCode = 1;
		void close(reason).catch(() => {
			process.exitCode = 1;
		});
	};
	const failLog = (error: unknown) => {
		fail(`lifecycle log error: ${errorMessage(error)}`);
	};
	const failClose = (error: unknown) => {
		fail(`shutdown error: ${errorMessage(error)}`);
	};
	const onSignal = (signal: NodeJS.Signals) => {
		void close(`signal ${signal}`).catch(failClose);
	};
	const onStdinEnd = () => {
		void close("parent stdin EOF").catch(failClose);
	};
	const onStdinError = (error: Error) => {
		void close(`parent stdin error: ${errorMessage(error)}`).catch(failClose);
	};
	server.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code === "EADDRINUSE" && !server.listening && candidates.length > 1) {
			const busy = candidates.shift();
			console.error(`[pancode:gui] Port ${busy} is in use; trying ${candidates[0]}.`);
			listen();
			return;
		}
		fail(
			error.code === "EADDRINUSE"
				? `port ${candidates[0]} is already in use.${persistent ? "" : " Pass another --port, or --port 0 for any free port."}`
				: `server error: ${errorMessage(error)}`,
		);
	});
	listen();
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	// A closed terminal must not orphan detached children.
	process.once("SIGHUP", onSignal);
	// The background app moves itself to a newer installed PanCode once it is idle, on every upgrade path.
	if (persistent && values.persistent && !scratch && process.env.NODE_ENV !== "test") {
		const { watchInstalledUpgrade } = await import("./launcher/background.js");
		if (!closing)
			stopUpgradeWatch = watchInstalledUpgrade({
				directory: dirname(resolve(values.persistent)),
				isIdle,
				onInPlaceRestart: () => {
					// launchd's KeepAlive starts the same job again, now from the upgraded package.
					process.exitCode = 1;
					void close("restarting for updated PanCode").catch(failClose);
				},
			});
	}
	if (values.tokenStdin) {
		// The parent holds stdin open for the server's lifetime; its end means the parent is gone.
		process.stdin.once("end", onStdinEnd);
		process.stdin.once("error", onStdinError);
		if (process.stdin.readableEnded || process.stdin.destroyed) onStdinEnd();
		else process.stdin.resume();
	}
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	void main().catch((error: unknown) => {
		console.error(`[pancode:gui] ${error instanceof Error ? error.message : "Startup failed."}`);
		process.exitCode = 1;
	});
}
