// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * End a finished command once stdout has taken everything it wrote. fetch keeps connecting to a silent address for
 * 10 s after the probe that asked gave up, and would hold the process open that long. Call it from the command's
 * handler: the command itself also runs inside a test's process.
 */
export function exitOnceWritten(code: number): number {
	process.stdout.write("", (error) => {
		// A reader that closed early is the stdout error handler's to answer, with SIGPIPE's status.
		if (!error) process.exit(code);
	});
	return code;
}
