// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptions, spawn } from "node:child_process";
import { join } from "node:path";
import { resolvePython3Command } from "../lib/programs/resolve.js";
import { batchLine, CMD_LINE_MAX, win32Program } from "./self-update.js";
import { watchWin32Command } from "./win32-command-watch.js";
import { quoteWindowsArgument } from "./windows-launcher.js";

/**
 * Starts a command the project or the user names, such as a check's `npm` or `node`. On Windows it can be a `.cmd`, and
 * cmd, PowerShell and .NET programs below it write UTF-8: a pipe gets their console's code page, 437 or 850, where a
 * character the page lacks is lost before PanCode can decode it. Every start has a hidden console of its own and only a
 * program inside it can set its page, so cmd does that and then runs `file`, for about 55 ms. An .exe whose arguments
 * cmd cannot pass on, too long or with a control character, starts directly; a `.cmd` with such arguments throws.
 */
export function spawnProjectCommand(
	file: string,
	args: ReadonlyArray<string>,
	options: SpawnOptions & { cwd?: string },
): ChildProcess {
	const line = process.platform === "win32" ? cmdLine(file, args, options) : null;
	if (line === null) return spawn(file, args, options);
	const tools = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
	const start = Date.now();
	const child = spawn(
		join(tools, "cmd.exe"),
		["/d", "/e:on", "/v:off", "/s", "/c", `"${join(tools, "chcp.com")} 65001 >nul & ${line}"`],
		{
			...options,
			windowsVerbatimArguments: true,
		},
	);
	if (child.pid !== undefined) child.once("exit", watchWin32Command(String(child.pid), start));
	return child;
}

/**
 * Starts a program the user configured or installed, such as an MCP server's `npx` or the `codex` CLI, with three pipes
 * and in a process group of its own. npm installs these as a `.cmd` on Windows, which a direct start does not see: it
 * takes the next `.exe` of that name on PATH, or finds none. So a `.cmd` runs through cmd, and any other program as it is.
 */
export function spawnConfiguredCommand(
	command: string,
	args: ReadonlyArray<string>,
	options: SpawnOptions & { cwd?: string | undefined; env: NodeJS.ProcessEnv },
): ChildProcessWithoutNullStreams {
	const win32 = process.platform === "win32";
	const all: SpawnOptions = { detached: !win32, windowsHide: true, stdio: "pipe", ...options };
	const program = win32 ? win32Program(command, options.cwd ?? process.cwd(), options.env) : null;
	const line = program === null ? null : batchLine(program, args);
	const start = Date.now();
	const child =
		line === null
			? spawn(command, args, all)
			: spawn(process.env.ComSpec || "cmd.exe", ["/d", "/e:on", "/v:off", "/s", "/c", `"${line}"`], {
					...all,
					windowsVerbatimArguments: true,
				});
	// Windows ends cmd with PanCode and nothing below it, so a killed PanCode left the program running.
	if (line !== null && !all.detached && child.pid !== undefined)
		child.once("exit", watchWin32Command(String(child.pid), start));
	return child as ChildProcessWithoutNullStreams;
}

/**
 * `file` and `args` as cmd reads them, or null when it has to start directly. An .exe is not quoted as a `.cmd` is: a
 * batch file reads its arguments a second time, which only `""` for a quote survives, and CommandLineToArgvW, which
 * many an .exe uses, ends the argument there.
 */
function cmdLine(file: string, args: ReadonlyArray<string>, options: SpawnOptions & { cwd?: string }): string | null {
	const env = options.env ?? process.env;
	let program = win32Program(file, options.cwd ?? process.cwd(), env);
	if (program === null && /^python3?$/iu.test(file)) {
		// Windows has Python as `python` or only as its launcher `py`. A direct start would find the stub that sends the
		// user to the Store and exits 9009, as if Python had run and failed.
		const python = resolvePython3Command({ env });
		if (python === null) throw new Error(`spawn ${file} ENOENT`);
		program = python.file;
		args = [...python.prefixArgs, ...args];
	}
	// A program that is not there starts directly too, for the spawn error the caller reports.
	if (program === null) return null;
	const batch = batchLine(program, args);
	if (batch !== null) return batch;
	if (!/\.exe$/iu.test(program) || /\p{Cc}/u.test([program, ...args].join(""))) return null;
	// Every character cmd reads is escaped, quotes too, so cmd never sees a quoted part and passes each word as it is.
	const words = [program, ...args].map(quoteWindowsArgument);
	const line = words.map((word) => word.replace(/[()\][%!^"`<>&|;,= *?]/gu, "^$&")).join(" ");
	return line.length > CMD_LINE_MAX ? null : line;
}
