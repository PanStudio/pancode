// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ChildProcess, spawn } from "node:child_process";
import { bashShellPath } from "./bash-shell.js";
import { WIN32_COMMAND_ID } from "./win32-taskkill.js";

/**
 * Reads `+ <id> <start>` and `- <id>` lines until PanCode is gone, then ends what the ids still there started: a
 * command's Git Bash programs carry its id, and a program started through cmd has cmd's pid as its parent. Windows gives
 * a pid away again and leaves it on the children of its last owner, so only a child from between the start and PanCode's
 * end is cmd's. A grep asks each program alone, as in win32-taskkill.ts. The first Bash is in the job Node keeps its
 * children in and dies with PanCode; the one it forks is not. It leaves the project's folder, and stays out of /proc,
 * where no Windows program starts. Three rounds, for what a program started while the first looked.
 */
const WATCH = `exec 3<&0
{ declare -A live
while read -r op id start; do if [ "$op" = + ]; then live[$id]=$start; else unset "live[$id]"; fi; done
cd /; gone=$((EPOCHSECONDS + 1)); tools=$1
for round in 1 2 3; do for id in "\${!live[@]}"; do found=()
if [ "$id" = "\${id//-}" ]; then
found=($("$tools/WindowsPowerShell/v1.0/powershell.exe" -NoProfile -NonInteractive -Command "[Console]::Write((Get-CimInstance Win32_Process -Filter 'ParentProcessId=$id' | ? { \\$t = ([DateTimeOffset]\\$_.CreationDate).ToUnixTimeMilliseconds(); \\$t -ge \${live[$id]} -and \\$t -lt \${gone}000 } | % { '/PID', \\$_.ProcessId }) -join ' ')"))
else for each in /proc/[0-9]*; do /usr/bin/grep -qsz "^$0=$id" "$each/environ" && found+=(/PID "$(<"$each/winpid")"); done; fi
[ \${#found[@]} -eq 0 ] || "$tools/taskkill.exe" "\${found[@]}" /T /F
done; done; } <&3 >/dev/null 2>&1 &
wait`;

let watcher: ChildProcess | null = null;

/**
 * Has what commands started ended once PanCode is gone, killed and crashed included. Windows then ends a running shell
 * alone, and there is no sandbox that dies with PanCode as on Linux. One hidden Git Bash per PanCode waits for that,
 * from its first command on. `id` starts the ids of commands, finished ones too, or is the pid of a cmd that runs a
 * program and was started at `start` or later. Answers how to call it off.
 */
export function watchWin32Command(id: string, start = Date.now()): () => void {
	const bash = process.platform === "win32" ? bashShellPath() : null;
	if (bash === null) return () => {};
	if (watcher === null) {
		const root = process.env.SystemRoot ?? "C:\\Windows";
		watcher = spawn(bash, ["-c", WATCH, WIN32_COMMAND_ID, `${root.replaceAll("\\", "/")}/System32`], {
			env: { SystemRoot: root, MSYS2_ARG_CONV_EXCL: "*" },
			stdio: ["pipe", "ignore", "ignore"],
			windowsHide: true,
		});
		watcher.on("error", () => {
			// Without the watcher a killed PanCode leaves the command's children, and nothing else changes.
		});
		watcher.stdin?.on("error", () => {
			// Same: it is gone.
		});
		watcher.unref();
		(watcher.stdin as unknown as { unref?: () => void } | null)?.unref?.();
	}
	const { stdin } = watcher;
	stdin?.write(`+ ${id} ${start}\n`);
	return () => void stdin?.write(`- ${id}\n`);
}
