// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pane host detection.
 *
 * The pane layer activates only when this process runs inside a pane of
 * PanCode's own host (`HERDR_ENV=1` and `isPancodeHostSocket(HERDR_SOCKET_PATH)`)
 * and that socket answers a `ping` inside one second. Outside that host nothing
 * opens a file descriptor.
 */

import { isPancodeHostSocket } from "../../core/pane-host-socket.js";
import { createMuxClient, type MuxClient } from "./socket-client.js";
import type { MuxLog, MuxMode, MuxSelfLocation, MuxServerInfo } from "./types.js";

const PING_TIMEOUT_MS = 1_000;

export type MuxEnablement = "auto" | "off";

export interface MuxDetection {
	mode: MuxMode;
	socketPath: string | null;
	server: MuxServerInfo | null;
	self: MuxSelfLocation;
	/** Socket paths considered, for doctor output. */
	candidates: ReadonlyArray<string>;
	/** Human-readable reason, safe for session surfaces. */
	reason: string;
}

export interface DetectMuxOptions {
	env?: NodeJS.ProcessEnv;
	enabled?: MuxEnablement;
	pingTimeoutMs?: number;
	log?: MuxLog;
	/** Injection seam for tests; production opens a real client. */
	openClient?: (socketPath: string) => MuxClient;
}

function readSelfLocation(env: NodeJS.ProcessEnv): MuxSelfLocation {
	const read = (key: string): string | null => {
		const value = env[key];
		return typeof value === "string" && value.length > 0 ? value : null;
	};
	return {
		workspaceId: read("HERDR_WORKSPACE_ID"),
		tabId: read("HERDR_TAB_ID"),
		paneId: read("HERDR_PANE_ID"),
	};
}

function none(reason: string, candidates: ReadonlyArray<string> = []): MuxDetection {
	return {
		mode: "none",
		socketPath: null,
		server: null,
		self: { workspaceId: null, tabId: null, paneId: null },
		candidates,
		reason,
	};
}

/**
 * The detected rung plus the live client when one was reached. The client is
 * the same connection the ping went over, so the caller inherits a warm socket
 * rather than reconnecting.
 */
export interface MuxDetectionResult {
	detection: MuxDetection;
	client: MuxClient | null;
}

export async function detectMux(options: DetectMuxOptions = {}): Promise<MuxDetectionResult> {
	const env = options.env ?? process.env;
	const enabled = options.enabled ?? "auto";
	const log = options.log ?? ((): void => undefined);

	if (enabled === "off") {
		return { detection: none("panes are turned off"), client: null };
	}
	const socketPath = env.HERDR_SOCKET_PATH;
	if (env.HERDR_ENV !== "1" || !isPancodeHostSocket(socketPath) || !socketPath) {
		return { detection: none("PanCode is not running inside its pane host"), client: null };
	}

	const candidates = [socketPath];
	const openClient = options.openClient ?? ((path: string) => createMuxClient({ socketPath: path, log }));
	const pingTimeoutMs = options.pingTimeoutMs ?? PING_TIMEOUT_MS;
	const client = openClient(socketPath);
	try {
		const server = await client.ping({ timeoutMs: pingTimeoutMs });
		return {
			detection: {
				mode: "guest",
				socketPath,
				server,
				self: readSelfLocation(env),
				candidates,
				reason: `connected to PanCode's pane host (${server.version})`,
			},
			client,
		};
	} catch (error) {
		log("debug", `mux ping ${socketPath} failed: ${error instanceof Error ? error.message : String(error)}`);
		await client.close().catch(() => undefined);
	}

	return {
		detection: none("PanCode's pane host did not answer", candidates),
		client: null,
	};
}
