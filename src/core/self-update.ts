// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import path from "node:path";
import { findExecutableOnPath, win32ExecutableCandidates } from "../lib/programs/resolve.js";

/**
 * Package-manager launches (npm, pnpm, npx). On Windows these are `.cmd`
 * shims, which CreateProcess cannot run and Node refuses to spawn without a
 * shell since its 2024 batch-file fix. They go through `cmd.exe /d /s /c`
 * instead, and only with arguments cmd.exe cannot reinterpret, so no quoting
 * is needed and nothing in an argument becomes a second command.
 */
const SAFE_CMD_ARG = /^[A-Za-z0-9@._+=:/\\,-]+$/u;

/** cmd takes a line of 8191 characters; the rest is for what goes around a command. */
export const CMD_LINE_MAX = 8000;

export function packageManagerLaunch(
	command: "npm" | "pnpm" | "npx",
	args: ReadonlyArray<string>,
	platform: NodeJS.Platform = process.platform,
	comSpec: string | undefined = process.env.ComSpec,
): { file: string; args: string[] } {
	if (platform !== "win32") return { file: command, args: [...args] };
	for (const arg of args)
		if (!SAFE_CMD_ARG.test(arg))
			throw new Error(`Refusing to pass ${JSON.stringify(arg)} to ${command}.cmd through cmd.exe`);
	return { file: comSpec || "cmd.exe", args: ["/d", "/s", "/c", `${command}.cmd`, ...args] };
}

/**
 * Quoted for cmd.exe and for the program behind the batch file at once. Both read `""` inside quotes as a quote that
 * does not end them, so `&` stays text each time a batch file passes `%*` on. `%cd:~,%` is an empty substring, which
 * keeps the `%` before it from starting a variable.
 */
function cmdQuoted(text: string): string {
	return `"${text.replace(/(\\*)("|$)/gu, "$1$1$2$2").replaceAll("%", "%%cd:~,%")}"`;
}

/** The file a Windows shell runs for `command`, a path from `cwd` or a name on `env`'s PATH; null when there is none. */
export function win32Program(command: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
	if (!/[\\/]/u.test(command)) return findExecutableOnPath(command, { env });
	return win32ExecutableCandidates(path.resolve(cwd, command)).find((candidate) => existsSync(candidate)) ?? null;
}

/** The cmd.exe line that runs a `.cmd` or `.bat` with every argument whole, or null when `program` is neither. */
export function batchLine(program: string, args: ReadonlyArray<string>): string | null {
	if (!/\.(?:cmd|bat)$/iu.test(program)) return null;
	const refuse = (why: string) => new Error(`${path.basename(program)} runs through cmd.exe, ${why}`);
	if (args.some((arg) => /[\r\n]/u.test(arg))) throw refuse("and an argument with a line break would end there");
	const line = [cmdQuoted(program), ...args.map((arg) => (SAFE_CMD_ARG.test(arg) ? arg : cmdQuoted(arg)))].join(" ");
	if (line.length > CMD_LINE_MAX) throw refuse(`which takes ${CMD_LINE_MAX} characters, and its arguments are longer`);
	return line;
}

/**
 * How to spawn a command the user configured, such as an MCP server's `npx`. A Windows command that is a `.cmd` or
 * `.bat` runs through cmd.exe; any other command is spawned as it is.
 */
export function configuredCommandLaunch(
	command: string,
	args: ReadonlyArray<string>,
	{ cwd = process.cwd(), env }: { cwd?: string | undefined; env: NodeJS.ProcessEnv },
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
	const line = process.platform === "win32" ? batchLine(win32Program(command, cwd, env) ?? "", args) : null;
	if (line === null) return { file: command, args: [...args], windowsVerbatimArguments: false };
	return {
		file: process.env.ComSpec || "cmd.exe",
		args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${line}"`],
		windowsVerbatimArguments: true,
	};
}
