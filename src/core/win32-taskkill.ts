// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Build the `taskkill.exe /PID <pid> /T [/F]` spawn specification for terminating a Windows process tree. */
export function win32TaskkillSpec(
	pid: number,
	force: boolean,
): {
	command: "taskkill.exe";
	args: string[];
	options: { stdio: "ignore"; windowsHide: true };
} {
	return {
		command: "taskkill.exe",
		args: ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])],
		options: { stdio: "ignore", windowsHide: true },
	};
}
