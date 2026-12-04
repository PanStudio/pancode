// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import type { FleetHostSettings } from "../../core/defaults.js";
import { describeFleetHostInstall, executeFleetHostInstall, prepareFleetHostInstall } from "./fleet-host-install.js";
import { fleetHost, removeFleetHost, sameMachineConflict, sameMachineHolder, testFleetHost } from "./fleet-hosts.js";
import type { FleetPreflightRecord } from "./fleet-preflight.js";

export type FleetHostSetupOutcome = "ready" | "install-previewed" | "needs-attention" | "unreachable";

export interface FleetHostSetupOptions {
	projectRoot?: string;
	/** Execute an install the probe calls for; without it setup previews the install and stops. */
	yes: boolean;
	/** This setup run registered the host, so a refusal that the entry itself causes removes it again. */
	added?: boolean;
	/** Test seam for the SSH client binary. */
	sshBinary?: string;
	write: (line: string) => void;
}

export interface FleetHostSetupResult {
	outcome: FleetHostSetupOutcome;
	/** The recorded check, or the observation that stopped setup before recording. */
	record: FleetPreflightRecord;
	/** False when setup stopped before recording; it has already written why. */
	recorded: boolean;
}

/** Entries setup may replace: the remote PATH default and installs that setup itself made. */
function setupManagesEntry(host: FleetHostSettings): boolean {
	const entry = host.pancodeEntry?.trim();
	if (entry === undefined || entry === "" || entry === "pancode worker") return true;
	return /^"\$HOME\/\.local\/share\/pancode\/workers\/[0-9a-f]{64}\/node_modules\/\.bin\/pancode" worker$/u.test(entry);
}

function destination(host: FleetHostSettings): string {
	return `${host.user !== undefined ? `${host.user}@` : ""}${host.host}${host.port !== undefined ? ` -p ${host.port}` : ""}`;
}

/**
 * Probe, install when the host lacks this exact build, then record the
 * preflight that admits it. Rerunning after every rebuild is the intended use,
 * so a host that already runs this build is only re-recorded.
 */
export async function setupFleetHost(id: string, options: FleetHostSetupOptions): Promise<FleetHostSetupResult> {
	const projectRoot = resolve(options.projectRoot ?? process.cwd());
	const host = fleetHost(id);
	const write = options.write;
	write(`${id}: checking ${destination(host)} over SSH`);
	const ssh = options.sshBinary !== undefined ? { sshBinary: options.sshBinary } : {};
	const probe = await testFleetHost(id, projectRoot, { record: false, verifyProject: false, ...ssh });
	if (!probe.checks.reachable) {
		write(`  ${probe.detail ?? "unreachable"}`);
		write(
			`  Setup needs key-based SSH and a known host key. Run 'ssh ${destination(host)} true' once to accept the host key, then rerun setup.`,
		);
		return { outcome: "unreachable", record: probe, recorded: false };
	}
	// Installing on a machine another host holds would only end in a failed check.
	const twin = sameMachineHolder(id, probe.machine);
	if (twin !== null) {
		probe.ok = false;
		probe.detail = sameMachineConflict(id, probe.machine);
		if (options.added === true) {
			removeFleetHost(id);
			write(`  host '${id}' is the same machine as host '${twin}', so setup did not keep the '${id}' entry it added.`);
			write(
				`  Use host '${twin}' for this machine. To reach it under this name or address instead, run 'pancode fleet hosts remove ${twin}', then rerun this setup.`,
			);
		} else {
			write(`  ${probe.detail}`);
			write(
				`  Remove one entry with 'pancode fleet hosts remove ${id}' or 'pancode fleet hosts remove ${twin}', then rerun setup for the one you keep.`,
			);
		}
		return { outcome: "needs-attention", record: probe, recorded: false };
	}
	if (!probe.checks.pancodePresent || !probe.checks.versionMatch) {
		if (!setupManagesEntry(fleetHost(id))) {
			write(`  ${probe.detail ?? "the worker entry does not run this build"}`);
			write(
				"  This host uses a custom fleet.hosts[].pancodeEntry, which setup does not replace. Point it at this build, or remove the entry so setup can manage the install.",
			);
			return { outcome: "needs-attention", record: probe, recorded: false };
		}
		write(`  ${probe.detail ?? "the host does not run this build"}`);
		const plan = await prepareFleetHostInstall(id);
		try {
			write(
				describeFleetHostInstall(plan)
					.split("\n")
					.map((line) => `  ${line}`)
					.join("\n"),
			);
			if (!options.yes) {
				write(`  Run 'pancode fleet hosts setup ${id} --yes' to install and record.`);
				return { outcome: "install-previewed", record: probe, recorded: false };
			}
			await executeFleetHostInstall(plan);
			write("  Installed and version-verified.");
		} finally {
			plan.cleanup();
		}
	}
	const record = await testFleetHost(id, projectRoot, { record: true, ...ssh });
	return { outcome: record.ok ? "ready" : "needs-attention", record, recorded: true };
}
