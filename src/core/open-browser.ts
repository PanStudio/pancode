// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { win32 } from "node:path";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import { launchDetached } from "./safe-exec.js";

/** What an opener needs from the session to reach the operator's desktop; provider keys stay behind. */
const OPENER_SESSION_ENV = [
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"XAUTHORITY",
	"DBUS_SESSION_BUS_ADDRESS",
	"XDG_RUNTIME_DIR",
	"XDG_SESSION_TYPE",
	"XDG_CURRENT_DESKTOP",
	"XDG_DATA_DIRS",
	"XDG_CONFIG_DIRS",
	"DESKTOP_SESSION",
	"BROWSER",
	"WSL_DISTRO_NAME",
	"WSL_INTEROP",
] as const;

function isWsl(env: NodeJS.ProcessEnv): boolean {
	return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

/** True inside an SSH session, where a browser would open on the wrong machine; the GUI and the CLI share it. */
export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
}

/**
 * Whether a browser opened here would appear in front of the operator. An SSH
 * session or a Linux box without a display opens nothing they can see, and an
 * OAuth callback to this machine's localhost cannot arrive from their browser.
 */
export function canOpenBrowser(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (isSshSession(env)) return false;
	if (platform !== "linux") return true;
	if (env.DISPLAY || env.WAYLAND_DISPLAY) return true;
	return isWsl(env) && findExecutableOnPath("wslview", { env, platform }) !== null;
}

interface OpenBrowserOptions {
	/** An explicit chat click (#92) can follow remote HTTP. Provider-supplied links must not opt in. */
	readonly allowRemoteHttp?: boolean;
}

/**
 * Only https: and loopback http: URLs reach a platform opener by default. Provider and
 * device-code servers supply some of these links, so a `file:`, custom-scheme
 * or remote plain-http link is printed, never opened (R1-safety-secrets-07).
 * The opener gets the parsed URL with shell-active characters percent-encoded,
 * never the raw string: `wslview` ends in a double-quoted PowerShell `Start`,
 * where `$(...)` would run (R2-safety-secrets-18). Null means refused.
 */
export function openableUrl(url: string, options?: OpenBrowserOptions): string | null {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: reject controls before URL strips tabs and newlines.
	if (/[\u0000-\u001f\u007f]/u.test(url)) return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol === "http:") {
		const host = parsed.hostname.toLowerCase();
		const loopback = host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/u.test(host);
		if (host.length === 0 || (!loopback && options?.allowRemoteHttp !== true)) return null;
	} else if (parsed.protocol !== "https:") return null;
	return parsed.href.replace(
		/[$`"'();\s]/gu,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
	);
}

/**
 * Never cmd.exe or `start`, which split a URL at `&` and run the rest as a
 * command even with shell:false. The system rundll32 is named by absolute path
 * so a PATH entry cannot stand in for it, as the GUI's opener does.
 */
export function windowsUrlOpener(url: string, env: NodeJS.ProcessEnv = process.env): [string, string[]] | null {
	const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
	if (!win32.isAbsolute(root)) return null;
	return [win32.join(root, "System32", "rundll32.exe"), ["url.dll,FileProtocolHandler", url]];
}

/**
 * The operator's `BROWSER`, read the way gh and git read it: a command split on whitespace that gets the URL
 * in place of a `%s` word part, or as its last argument. It runs without a shell, so the URL stays one
 * argument. Null when BROWSER is unset or blank. xdg-open consults BROWSER only after a desktop's own
 * handler, so on a desktop BROWSER=true still opened a browser; PanCode reads it first.
 */
export function browserEnvOpener(url: string, env: NodeJS.ProcessEnv = process.env): [string, string[]] | null {
	const [command, ...rest] = (env.BROWSER ?? "").trim().split(/\s+/u);
	if (!command) return null;
	const substituted = rest.some((word) => word.includes("%s"));
	return [command, substituted ? rest.map((word) => word.replaceAll("%s", () => url)) : [...rest, url]];
}

/**
 * The command that opens `href` here, chosen without running anything: the operator's `BROWSER`, else the
 * platform opener (wslview on WSL without a display, where xdg-open would find no desktop). Null when Windows
 * has no absolute SystemRoot. `fromBrowserEnv` marks BROWSER, which may be the browser itself.
 */
export function urlOpener(
	href: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; fromBrowserEnv: boolean } | null {
	const chosen = browserEnvOpener(href, env);
	if (chosen) return { command: chosen[0], args: chosen[1], fromBrowserEnv: true };
	const opener: [string, string[]] | null =
		platform === "darwin"
			? ["open", [href]]
			: platform === "win32"
				? windowsUrlOpener(href, env)
				: !env.DISPLAY && !env.WAYLAND_DISPLAY && isWsl(env)
					? ["wslview", [href]]
					: ["xdg-open", [href]];
	return opener ? { command: opener[0], args: opener[1], fromBrowserEnv: false } : null;
}

/**
 * Launches `BROWSER` or the platform opener for `url`, the one opener every surface shares. Returns false when
 * this session has no local browser (an SSH session prints the URL instead) or the URL is refused.
 */
export function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env, options?: OpenBrowserOptions): boolean {
	const href = openableUrl(url, options);
	if (!canOpenBrowser(env) || href === null) return false;
	const platform = process.platform;
	const opener = urlOpener(href, env, platform);
	if (!opener) return false;
	// On POSIX/WSL, run browser openers from / so deep Linux directories cannot
	// exceed Windows MAX_PATH when wslview or xdg-open invokes Windows interop.
	return launchDetached(opener.command, opener.args, {
		source: env,
		passThrough: OPENER_SESSION_ENV,
		...(platform !== "win32" ? { cwd: "/" } : {}),
	});
}
