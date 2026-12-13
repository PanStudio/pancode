// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { describeFleetTransfer, FleetTransferRefused, transferFleetPath } from "../domains/dispatch/fleet-transfer.js";
import { parseFleetTransferEndpoint } from "../domains/dispatch/fleet-transfer-endpoint.js";
import { leaves as fleetLeaves } from "./specs/fleet.js";

function fleetLeafUsage(path: string): string {
	const usage = fleetLeaves.find((leaf) => leaf.path.join(" ") === path)?.usage;
	if (usage === undefined) throw new Error(`missing spec usage for ${path}`);
	return usage;
}

const HELP = `pancode ${fleetLeafUsage("fleet transfer")}

Copy a file or directory between this machine and a registered fleet host, or
straight from one host to another with rsync over SSH.

  <from>, <to>   <host>:<path> on a registered host (local:<path> or a bare path is this machine).
                 A relative host path is relative to the SSH user's home. <host>: alone as
                 <to> keeps the source path.
  --json         print the result as one JSON document

Host to host, this machine runs rsync on the source host over SSH, so the bytes
go straight from source to destination using the destination's registered SSH
address, port and user. When the source host cannot reach the destination over
SSH the copy is refused and nothing is relayed through this machine.
A destination that is an existing directory, or ends in /, receives the source
under its own name; otherwise the destination path becomes the copy. Missing
parent directories are created. The result reports the bytes, file count and
time, after checking that the destination holds the copy.
`;

export async function runFleetTransfer(args: ReadonlyArray<string>): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	const json = args.includes("--json");
	const positional = args.filter((arg) => arg !== "--json");
	const unknown = positional.find((arg) => arg.startsWith("--"));
	if (unknown !== undefined || positional.length !== 2) {
		process.stderr.write(
			`pancode fleet transfer: ${unknown !== undefined ? `unknown flag: ${unknown}` : "needs <from> and <to>"}\n${HELP}`,
		);
		return 2;
	}
	const controller = new AbortController();
	const abort = () => controller.abort();
	process.once("SIGINT", abort);
	process.once("SIGTERM", abort);
	try {
		const result = await transferFleetPath(
			parseFleetTransferEndpoint(positional[0] as string),
			parseFleetTransferEndpoint(positional[1] as string),
			{ signal: controller.signal },
		);
		process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${describeFleetTransfer(result)}\n`);
		return 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (json)
			process.stdout.write(
				`${JSON.stringify({ error: message, refused: error instanceof FleetTransferRefused }, null, 2)}\n`,
			);
		process.stderr.write(
			`pancode fleet transfer: ${error instanceof FleetTransferRefused ? "refused: " : ""}${message}\n`,
		);
		return 1;
	} finally {
		process.off("SIGINT", abort);
		process.off("SIGTERM", abort);
	}
}
