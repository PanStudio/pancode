// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import { quoteWindowsArgument } from "./windows-launcher.js";

/** cmd takes a line of 8191 characters. */
const CMD_LINE_MAX = 8000;

/**
 * How to start `file` so that cmd, PowerShell and .NET programs below it write UTF-8: a pipe gets their console's code
 * page, 437 or 850, where a character the page lacks is lost before PanCode can decode it. Every start has a hidden
 * console of its own and only a program inside it can set its page, so cmd does that and then runs `file`, for about
 * 55 ms. What cmd cannot pass on, a line too long or with a control character, starts directly, as does all but an .exe.
 */
export function utf8ConsoleStart(
	file: string,
	args: ReadonlyArray<string>,
	env: NodeJS.ProcessEnv,
): { file: string; args: ReadonlyArray<string>; windowsVerbatimArguments?: true } {
	const direct = { file, args };
	if (process.platform !== "win32") return direct;
	const program = /[/\\]/u.test(file) ? file : findExecutableOnPath(file, { env });
	// A program that is not there starts directly too, for the spawn error the caller reports.
	if (program === null || !existsSync(program) || !/\.exe$/iu.test(program)) return direct;
	if (/\p{Cc}/u.test([program, ...args].join(""))) return direct;
	// Every character cmd reads is escaped, quotes too, so cmd never sees a quoted part and passes each word as it is.
	const words = [program.replaceAll("/", "\\"), ...args].map(quoteWindowsArgument);
	const line = words.map((word) => word.replace(/[()\][%!^"`<>&|;,= *?]/gu, "^$&")).join(" ");
	if (line.length > CMD_LINE_MAX) return direct;
	const tools = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
	return {
		file: join(tools, "cmd.exe"),
		args: ["/d", "/s", "/c", `"${join(tools, "chcp.com")} 65001 >nul & ${line}"`],
		windowsVerbatimArguments: true,
	};
}
