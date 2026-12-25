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

/**
 * How to spawn a command the user configured, such as an MCP server's `npx`. A Windows command that is a `.cmd` or
 * `.bat` runs through cmd.exe, and every argument reaches it whole; any other command is spawned as it is.
 */
export function configuredCommandLaunch(
	command: string,
	args: ReadonlyArray<string>,
	{ cwd = process.cwd(), env }: { cwd?: string | undefined; env: NodeJS.ProcessEnv },
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
	const found =
		process.platform !== "win32"
			? undefined
			: /[\\/]/u.test(command)
				? win32ExecutableCandidates(path.resolve(cwd, command)).find((candidate) => existsSync(candidate))
				: findExecutableOnPath(command, { env });
	if (!found || !/\.(?:cmd|bat)$/iu.test(found))
		return { file: command, args: [...args], windowsVerbatimArguments: false };
	if (args.some((arg) => /[\r\n]/u.test(arg)))
		throw new Error(`${path.basename(found)} runs through cmd.exe, and an argument with a line break would end there`);
	const line = [cmdQuoted(found), ...args.map((arg) => (SAFE_CMD_ARG.test(arg) ? arg : cmdQuoted(arg)))].join(" ");
	return {
		file: process.env.ComSpec || "cmd.exe",
		args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${line}"`],
		windowsVerbatimArguments: true,
	};
}
