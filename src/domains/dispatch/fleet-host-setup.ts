// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import type { FleetHostSettings } from "../../core/defaults.js";
import { shellQuote } from "../../core/shell-quote.js";
import {
	describeFleetHostCheckout,
	describeFleetHostSync,
	executeFleetHostCheckout,
	executeFleetHostSync,
	prepareFleetHostCheckout,
	prepareFleetHostSync,
} from "./fleet-host-checkout.js";
import { describeFleetHostInstall, executeFleetHostInstall, prepareFleetHostInstall } from "./fleet-host-install.js";
import { fleetHost, removeFleetHost, sameMachineConflict, sameMachineHolder, testFleetHost } from "./fleet-hosts.js";
import type { FleetPreflightRecord } from "./fleet-preflight.js";

type FleetHostSetupOutcome = "ready" | "previewed" | "needs-attention" | "unreachable";

interface FleetHostSetupOptions {
	projectRoot?: string;
	/** Execute the install and checkout the probe calls for; without it setup previews them and stops. */
	yes: boolean;
	/** Ask after displaying the prepared changes, while the reviewed artifacts are still held. */
	confirm?: () => Promise<boolean>;
	/** This setup run registered the host, so a refusal that the entry itself causes removes it again. */
	added?: boolean;
	/** Test seam for the SSH client binary. */
	sshBinary?: string;
	write: (line: string) => void;
}

interface FleetHostSetupResult {
	outcome: FleetHostSetupOutcome;
	/** The recorded check, or the observation that stopped setup before recording. */
	record: FleetPreflightRecord;
	/** False when setup stopped before recording; it has already written why. */
	recorded: boolean;
	/** On a preview, one line per change setup would make on the host, for a confirm card too short for the details. */
	steps?: string[];
}

const MANAGED_CLI_PATH_RE = /^\/.*\/workers\/[0-9a-f]{64}\/node_modules\/\.bin\/pancode$/u;
const CONTROL_CHARS = /\p{Cc}/u;

/** Entries setup may replace: the remote PATH default and installs that setup itself made. */
function setupManagesEntry(host: FleetHostSettings): boolean {
	const entry = host.pancodeEntry?.trim();
	if (entry === undefined || entry === "" || entry === "pancode worker") return true;
	if (!entry.endsWith(" worker")) return false;
	const cliPart = entry.slice(0, -" worker".length);
	if (cliPart.length < 2 || !cliPart.startsWith("'") || !cliPart.endsWith("'")) return false;
	const unquoted = cliPart.slice(1, -1).replaceAll("'\\''", "'");
	if (shellQuote(unquoted) !== cliPart) return false;
	if (CONTROL_CHARS.test(unquoted)) return false;
	return MANAGED_CLI_PATH_RE.test(unquoted);
}

function destination(host: FleetHostSettings): string {
	return `${host.user !== undefined ? `${host.user}@` : ""}${host.host}${host.port !== undefined ? ` -p ${host.port}` : ""}`;
}

function copyIdDestination(host: FleetHostSettings): string {
	const target = `${host.user !== undefined ? `${host.user}@` : ""}${host.host}`;
	return host.port !== undefined ? `-p ${host.port} ${target}` : target;
}

/**
 * Probe, install when the host lacks this exact build, create the project's checkout when the host has none at this
 * path or fast-forward it when it is behind, then record the preflight that admits it. Rerunning after every rebuild is the intended use, so a host that
 * already runs this build is only re-recorded.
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
		const detail = probe.detail ?? "";
		if (/tailscale ssh requires an additional check|login\.tailscale\.com\/a\//iu.test(detail)) {
			write(
				"  This computer asks you to confirm in a browser before it lets you in, so unattended work would stop. Use an SSH key, or change that rule in Tailscale.",
			);
		} else if (/spawn ssh ENOENT/iu.test(detail)) {
			write(
				`  ssh is not installed on this computer; install the OpenSSH client (Debian/Ubuntu: sudo apt-get install -y openssh-client; Fedora: sudo dnf install -y openssh-clients; Arch: sudo pacman -S openssh), then run 'pancode fleet hosts setup ${id}'.`,
			);
		} else {
			// A name or network failure is not a key problem; sending the operator to accept a host key would not fix it.
			write(
				/could not resolve|name or service not known|nodename nor servname|no route to host|network is unreachable|connection refused|timed out/iu.test(
					detail,
				)
					? `  Check the address and that ${host.host} is on and reachable from this machine, then run 'pancode fleet hosts setup ${id}'.`
					: `  Setup needs key-based SSH and a known host key. Create a key with 'ssh-keygen -t ed25519' if ~/.ssh has none, then copy it with 'ssh-copy-id ${copyIdDestination(host)}'. Run 'ssh ${destination(host)} true' once to accept the host key, then run 'pancode fleet hosts setup ${id}'.`,
			);
		}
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
	const needsInstall = !probe.checks.pancodePresent || !probe.checks.versionMatch;
	if (needsInstall && !setupManagesEntry(fleetHost(id))) {
		write(`  ${probe.detail ?? "the worker entry does not run this build"}`);
		write(
			`  This host uses a custom fleet.hosts[].pancodeEntry, which setup does not replace. Point it at this build, or remove the entry so setup can manage the install, then run 'pancode fleet hosts setup ${id}'.`,
		);
		return { outcome: "needs-attention", record: probe, recorded: false };
	}
	const indent = (text: string) =>
		text
			.split("\n")
			.map((line) => `  ${line}`)
			.join("\n");
	if (needsInstall || !probe.checks.pathParity) write(`  ${probe.detail ?? "the host does not run this build"}`);
	const install = needsInstall ? await prepareFleetHostInstall(id) : null;
	let checkout: Awaited<ReturnType<typeof prepareFleetHostCheckout>> | null = null;
	let sync: Awaited<ReturnType<typeof prepareFleetHostSync>> = null;
	try {
		if (install !== null) write(indent(describeFleetHostInstall(install)));
		// The probe found no project at this path, so the first add can bring it instead of a hand clone on every host.
		if (!probe.checks.pathParity) {
			checkout = await prepareFleetHostCheckout(host, projectRoot);
			write(indent("refusal" in checkout ? checkout.refusal : describeFleetHostCheckout(checkout)));
		} else {
			// A change that landed here leaves every host behind, and only this checkout can bring it the new commits.
			sync = await prepareFleetHostSync(host, projectRoot);
			if (sync !== null) write(indent("refusal" in sync ? sync.refusal : describeFleetHostSync(sync)));
		}
		const plannedCheckout = checkout !== null && !("refusal" in checkout) ? checkout : null;
		const plannedSync = sync !== null && !("refusal" in sync) ? sync : null;
		if (install === null && plannedCheckout === null && plannedSync === null) {
			// Nothing to change on the host; the recorded check below says what still stands in the way.
		} else if (!options.yes && !(await options.confirm?.())) {
			const steps = [
				...(install !== null ? ["install"] : []),
				...(plannedCheckout !== null ? ["create the checkout"] : []),
				...(plannedSync !== null ? ["fast-forward the checkout"] : []),
			];
			write(`  Run 'pancode fleet hosts setup ${id} --yes' to ${steps.join(" and ")}, then record.`);
			const headline = (text: string): string => text.split("\n")[0] ?? text;
			return {
				outcome: "previewed",
				record: probe,
				recorded: false,
				steps: [
					...(install !== null ? [headline(describeFleetHostInstall(install))] : []),
					...(plannedCheckout !== null ? [headline(describeFleetHostCheckout(plannedCheckout))] : []),
					...(plannedSync !== null ? [headline(describeFleetHostSync(plannedSync))] : []),
				],
			};
		}
		if (install !== null) {
			await executeFleetHostInstall(install);
			write("  Installed and version-verified.");
		}
		if (plannedCheckout !== null) {
			// A refused or failed clone is this host's finding; the recorded check below still runs, and setup --all
			// goes on to the next host.
			try {
				await executeFleetHostCheckout(plannedCheckout);
				write(`  Created ${plannedCheckout.root} at commit ${plannedCheckout.head.slice(0, 8)}.`);
			} catch (error) {
				write(`  ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (plannedSync !== null) {
			try {
				await executeFleetHostSync(plannedSync);
				write(
					`  Fast-forwarded ${plannedSync.root} from ${plannedSync.from.slice(0, 8)} to ${plannedSync.to.slice(0, 8)}.`,
				);
			} catch (error) {
				write(`  ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	} finally {
		install?.cleanup();
		if (checkout !== null && !("refusal" in checkout)) checkout.cleanup();
		if (sync !== null && !("refusal" in sync)) sync.cleanup();
	}
	const record = await testFleetHost(id, projectRoot, { record: true, ...ssh });
	return { outcome: record.ok ? "ready" : "needs-attention", record, recorded: true };
}
