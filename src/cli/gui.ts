// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePackageRoot } from "../core/package-root.js";
import type { DoctorFinding } from "../domains/install/doctor.js";
import { printError } from "./argv.js";
import { leaves as guiLeaves } from "./specs/gui.js";

export interface PhoneAccessChoice {
	label: string;
	value: string;
}

export interface PhoneAccessUi {
	choose(heading: string[], choices: ReadonlyArray<PhoneAccessChoice>): Promise<string | null>;
	say(line: string): void;
	link(url: string): void;
}

export type PhoneAccessMode = "suggest" | "asked";
export type PhoneAccessOutcome = "on" | "declined" | "unavailable";

export async function offerPhoneAccess(
	ui: PhoneAccessUi,
	mode: PhoneAccessMode,
	packageRoot?: string,
): Promise<PhoneAccessOutcome> {
	const entry = join(packageRoot ?? resolvePackageRoot(), "dist/gui/server.js");
	if (!existsSync(entry)) return "unavailable";
	try {
		const server = await import(pathToFileURL(entry).href);
		if (typeof server.offerPhoneAccess !== "function") return "unavailable";
		return (await server.offerPhoneAccess(ui, mode)) as PhoneAccessOutcome;
	} catch {
		return "unavailable";
	}
}

export async function inspectGuiBackground(fix: boolean): Promise<DoctorFinding[]> {
	const root = resolvePackageRoot();
	const entry = join(root, "dist/gui/server.js");
	const server = await import(pathToFileURL(entry).href);
	return server.inspectGuiBackground(fix);
}

export async function offerWindowsLauncherChoice(packageRoot?: string): Promise<boolean> {
	if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
	const entry = join(packageRoot ?? resolvePackageRoot(), "dist/gui/server.js");
	if (!existsSync(entry)) return false;
	try {
		const server = await import(pathToFileURL(entry).href);
		if (typeof server.offerWindowsLauncherChoice !== "function") return false;
		return Boolean(
			await server.offerWindowsLauncherChoice(async (prompt: Parameters<typeof import("./select.js").promptSelect>[0]) =>
				(await import("./select.js")).promptSelect(prompt),
			),
		);
	} catch {
		return false;
	}
}

const HELP = `PanCode graphical application

Usage:
  pancode gui [--path </app/path>] [--open | --no-open] [--foreground | --reuse-background]
              [--port <0-65535>] [--listen <ip>] [--tailnet] [--idle-exit <duration>] [--log-file <file>]
              [--token-stdin]
${guiLeaves.map((leaf) => `  pancode ${leaf.usage}`).join("\n")}

Open this machine's PanCode in a browser. Its projects and sessions stay on
this machine, even when the browser is on a phone or another computer.
Use the machine switcher for a registered SSH host; use --listen when the
other device only needs a browser.

A browser or desktop app window opens by itself only from a local interactive
terminal on a desktop; over SSH PanCode never opens a browser and prints the
URL instead. --open opens on local desktops, --no-open never does. --foreground
always starts a private server, and so does any of --port, --listen, --tailnet,
--idle-exit <duration> or --log-file. --path opens a particular page.
--reuse-background fails instead of starting a private server when the
background app cannot be used.
--token-stdin reads the launch token from stdin for a private server.

--tailnet publishes this machine's loopback app over HTTPS on your Tailscale
network through foreground tailscale serve, accepting only this machine's
published tailnet name and owner login. Sign-ins at that address survive
restarts for up to 7 days of silence and can be revoked in Settings. You can
also turn on phone access and show a sign-in QR code from pancode configure
(Workspace, Use PanCode from a phone) or terminal Settings.

--listen <ip> also serves the app on that address of this machine, such as its
tailnet address, so a browser on another machine of your tailnet, homelab or
cluster can open it. Leave it running. For a fresh network link, run pancode gui
--no-open in another terminal on the same machine and PanCode home. The link is
plain HTTP: use it only on a network you trust end to end.

On Linux with a systemd user session, on macOS through a launchd agent and on
native Windows through a logon task, background install keeps the app at a
stable address from login, so the browser can install it as an app. That
address is 127.0.0.1:4343, or 127.0.0.1:7373 while another program holds 4343;
--port pins a different one. Background restart loads a newly installed
version; --if-idle leaves it alone while work is active. --handover transfers a
verified idle service from another installation while retaining its address and credentials. Stop
stops it until the next login or the next pancode gui, and uninstall also
removes its login, desktop and Windows entries.
Under WSL, background install also adds a PanCode Start Menu shortcut and a
sign-in entry on Windows. The shortcut wakes WSL, starts the app and brings
its window to the front, opening a Chrome or Edge app window only when none
is open; the sign-in entry only wakes WSL and starts it. pancode gui
focuses the open window the same way, and --path then shows that page in it.
On native Windows PowerShell and local WSL2, pancode gui opens the installed
PanCode desktop app (or a standalone Chrome/Edge app window) rather than a
browser tab. Your CLI, terminal interface, headless runs, and graphical app
use the same PanCode runtime, configuration and sessions, and the graphical
app lists every project the terminal interface has worked in.
`;

function isParseArgsUsageError(error: unknown): boolean {
	const code =
		typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
			? error.code
			: undefined;
	return code?.startsWith("ERR_PARSE_ARGS_") === true;
}

export async function runGuiCommand(args: string[]): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	try {
		const root = resolvePackageRoot();
		process.env.PANCODE_PACKAGE_ROOT = root;
		const entry = join(root, "dist/gui/server.js");
		if (!existsSync(entry)) {
			printError("The graphical application has not been built here. Run `pnpm run build` in this checkout.");
			return 2;
		}
		// A URL keeps this a separate entry; bundling it into the command chunk
		// would change import.meta.url and the worker/client paths beside it.
		const server = await import(pathToFileURL(entry).href);
		await server.main(args);
		return Number(process.exitCode ?? 0);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Could not start the graphical application.";
		printError(message);
		if (isParseArgsUsageError(error)) {
			process.stderr.write("see: pancode gui --help\n");
			return 2;
		}
		return 1;
	}
}

/** Separate packaged entry; inspection never starts a listener or opens a browser. */
interface GuiUninstallPlan {
	items: Array<{ label: string; path: string }>;
	/**
	 * Graphical-application files this build can see and cannot remove, because it
	 * carries no application bundle to verify their ownership or stop their service.
	 * Uninstall reports them and leaves them, together with the state they depend on.
	 */
	unmanaged: Array<{ label: string; path: string }>;
	/** A desktop launcher another installation wrote; uninstall keeps it and the state its service may read. */
	foreign: Array<{ label: string; path: string }>;
	remove(): Promise<void>;
}

/** The command that removes what `unmanaged` lists, from a build that includes the application. */
export const GUI_UNINSTALL_ADVICE = {
	lead: "To remove them, run from a build that includes the graphical application:",
	command: "pancode gui background uninstall && pancode gui launcher uninstall",
} as const;

export async function prepareGuiUninstall(options: {
	stateDir: string;
	desktopPrefix: string;
	packageRoot?: string;
	backgroundOnly?: boolean;
}): Promise<GuiUninstallPlan> {
	// Most CLI-only installs have no web lifecycle files. Keep that path lazy,
	// including checkouts whose optional web bundle has not been built yet.
	const paths = [
		{ label: "Graphical background service", path: join(options.stateDir, "gui/background") },
		{ label: "Desktop launcher", path: join(options.desktopPrefix, "applications/dev.pancode.PanCode.desktop") },
		{
			label: "Desktop launcher ownership record",
			path: join(options.desktopPrefix, "applications/dev.pancode.PanCode.desktop.owner.json"),
		},
	];
	const present = paths.filter(({ path }, index) => {
		if (options.backgroundOnly && index !== 0) return false;
		try {
			lstatSync(path);
			return true;
		} catch (error) {
			if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
			throw error;
		}
	});
	if (!present.length)
		return {
			items: [],
			unmanaged: [],
			foreign: [],
			remove: async () => {
				const current = await prepareGuiUninstall(options);
				if (current.items.length || current.unmanaged.length || current.foreign.length)
					throw new Error("A web installation appeared during confirmation; run uninstall again.");
			},
		};
	const packageRoot = options.packageRoot ?? resolvePackageRoot();
	const entry = join(packageRoot, "dist/gui/server.js");
	// A terminal-only build has no bundle. Deleting these files blind could strand a running systemd
	// unit or remove a launcher another installation owns, so they are reported and left alone.
	if (!existsSync(entry)) return { items: [], unmanaged: present, foreign: [], remove: async () => {} };
	const server = await import(pathToFileURL(entry).href);
	const plan = await server.prepareGuiUninstall({ ...options, packageRoot });
	return { ...plan, unmanaged: [] };
}
