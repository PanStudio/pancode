// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** What Node lists for a process whose work is done: its standard streams, and requests nobody waits for. */
const LEFT_BEHIND = new Set(["PipeWrap", "TTYWrap", "TCPSocketWrap", "ConnectWrap"]);

/**
 * End a finished command that only its outgoing sockets still hold. fetch keeps connecting to a silent address for
 * 10 s after the probe that asked gave up, and the process with it. Output or a file still being written, a timer, a
 * child and a server that listens are each listed under another name and keep the process until they are done.
 */
export function endWithOpenRequests(): void {
	setInterval(() => {
		const held = process.getActiveResourcesInfo();
		if (held.includes("TCPSocketWrap") && held.every((kind) => LEFT_BEHIND.has(kind))) process.exit();
	}, 50).unref();
}
