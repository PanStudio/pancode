// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import { watchWin32Command } from "./win32-command-watch.js";
import { quoteWindowsArgument } from "./windows-launcher.js";

/** cmd takes a line of 8191 characters. */
const CMD_LINE_MAX = 8000;

/**
 * Starts `file` so that cmd, PowerShell and .NET programs below it write UTF-8: a pipe gets their console's code page,
 * 437 or 850, where a character the page lacks is lost before PanCode can decode it. Every start has a hidden console
 * of its own and only a program inside it can set its page, so cmd does that and then runs `file`, for about 55 ms.
 * What cmd cannot pass on, a line too long or with a control character, starts directly, as does all but an .exe.
 */
export function spawnUtf8Console(file: string, args: ReadonlyArray<string>, options: SpawnOptions): ChildProcess {
	const line = process.platform === "win32" ? cmdLine(file, args, options.env) : null;
	if (line === null) return spawn(file, args, options);
	const tools = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
	const start = Date.now();
	const child = spawn(join(tools, "cmd.exe"), ["/d", "/s", "/c", `"${join(tools, "chcp.com")} 65001 >nul & ${line}"`], {
		...options,
		windowsVerbatimArguments: true,
	});
	if (child.pid !== undefined) child.once("exit", watchWin32Command(String(child.pid), start));
	return child;
}

/** `file` and `args` as cmd reads them, or null when it has to start directly. */
function cmdLine(file: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv | undefined): string | null {
	const program = /[/\\]/u.test(file) ? file : findExecutableOnPath(file, env && { env });
	// A program that is not there starts directly too, for the spawn error the caller reports.
	if (program === null || !existsSync(program) || !/\.exe$/iu.test(program)) return null;
	if (/\p{Cc}/u.test([program, ...args].join(""))) return null;
	// Every character cmd reads is escaped, quotes too, so cmd never sees a quoted part and passes each word as it is.
	const words = [program.replaceAll("/", "\\"), ...args].map(quoteWindowsArgument);
	const line = words.map((word) => word.replace(/[()\][%!^"`<>&|;,= *?]/gu, "^$&")).join(" ");
	return line.length > CMD_LINE_MAX ? null : line;
}
