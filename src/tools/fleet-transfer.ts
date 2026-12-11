// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { readSettings } from "../core/config.js";
import { shellQuote } from "../core/shell-quote.js";
import { ToolNames } from "../core/tool-names.js";
import { type FleetTransferEndpoint, parseFleetTransferEndpoint } from "../domains/dispatch/fleet-transfer-endpoint.js";
import { LOCAL_HOST_ID } from "../domains/dispatch/transport.js";
import type { ToolSpec } from "./tool-spec.js";

/** Both sides as `<host>:<path>` endpoints, or null when either is missing. */
function endpoints(args: Record<string, unknown>): { from: FleetTransferEndpoint; to: FleetTransferEndpoint } | null {
	if (typeof args.from !== "string" || !args.from.trim() || typeof args.to !== "string" || !args.to.trim()) return null;
	return { from: parseFleetTransferEndpoint(args.from), to: parseFleetTransferEndpoint(args.to) };
}

/**
 * The copy as the shell command it amounts to, so the classifier, judge and path policy decide it like the same
 * `ssh`/`rsync` line typed into bash: the SSH address is the registered one, and a local path is a local write or read.
 */
function transferSafetyCommand(args: Record<string, unknown>): string {
	const sides = endpoints(args);
	if (sides === null) return "rsync";
	const { from, to } = sides;
	const hosts = readSettings().fleet.hosts;
	const address = (id: string) => {
		const host = hosts.find((item) => item.id === id);
		return host === undefined ? id : `${host.user ? `${host.user}@` : ""}${host.host}`;
	};
	const destPath = to.path.trim() ? to.path : from.path;
	const remote = (id: string, path: string) => shellQuote(`${address(id)}:${path}`);
	if (from.host !== LOCAL_HOST_ID && to.host !== LOCAL_HOST_ID)
		return `ssh ${shellQuote(address(from.host))} rsync -a ${shellQuote(from.path)} ${remote(to.host, destPath)}`;
	return `rsync -a ${from.host === LOCAL_HOST_ID ? shellQuote(from.path) : remote(from.host, from.path)} ${to.host === LOCAL_HOST_ID ? shellQuote(destPath) : remote(to.host, destPath)}`;
}

/** Copy between this machine and fleet hosts, or host to host, through the same primitive as `pancode fleet transfer`. */
export function createFleetTransferTool(): ToolSpec {
	return {
		name: ToolNames.FleetTransfer,
		description:
			'Copy a file or directory between this machine and a registered fleet host, or straight from one host to another, with rsync over SSH. from and to are "<host>:<path>" with a registered host id ("local:<path>" or a bare path is this machine); "<host>:" as to keeps the source path, and a relative host path is relative to the SSH user\'s home. Host to host, rsync runs on the source host so the bytes never pass through this machine; when the source cannot reach the destination over SSH the copy is refused. A destination that is an existing directory or ends in / receives the source under its own name. Reports bytes, files and time after checking the destination.',
		parameters: Type.Object({
			from: Type.String({ description: 'Source as "<host>:<path>", e.g. "gpu-01:/data/run1"' }),
			to: Type.String({ description: 'Destination as "<host>:<path>", or "<host>:" for the same path' }),
		}),
		baseActionClass: "execute",
		executionMode: "sequential",
		safetyCall(args) {
			return { tool: ToolNames.Bash, args: { command: transferSafetyCommand(args) } };
		},
		async run(args, options) {
			const sides = endpoints(args);
			if (sides === null) return { kind: "error", message: 'fleet_transfer needs from and to as "<host>:<path>"' };
			const { describeFleetTransfer, FleetTransferRefused, transferFleetPath } = await import(
				"../domains/dispatch/fleet-transfer.js"
			);
			try {
				const result = await transferFleetPath(sides.from, sides.to, {
					...(options?.signal !== undefined ? { signal: options.signal } : {}),
				});
				return { kind: "ok", output: describeFleetTransfer(result), details: { ...result } };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					kind: "error",
					message: `fleet_transfer ${error instanceof FleetTransferRefused ? "refused" : "failed"}: ${message}`,
				};
			}
		},
	};
}
