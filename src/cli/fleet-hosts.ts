// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import type { FleetHostSettings } from "../core/defaults.js";
import {
	addFleetHost,
	FILES_LEFT_ON_HOST,
	inspectFleetHosts,
	readActiveLeaseHosts,
	removeFleetHost,
	testFleetHost,
} from "../domains/dispatch/fleet-hosts.js";
import type { FleetPreflightRecord } from "../domains/dispatch/fleet-preflight.js";
import { fleetHostSandboxSummary } from "../domains/dispatch/fleet-preflight.js";
import { leaves as fleetLeaves } from "./specs/fleet.js";

function hostSub(path: string): string {
	const usage = fleetLeaves.find((leaf) => leaf.path.join(" ") === path)?.usage;
	if (usage === undefined) throw new Error(`missing spec usage for ${path}`);
	return usage.startsWith("fleet hosts ") ? usage.slice("fleet hosts ".length) : usage;
}

const HELP = `pancode fleet hosts <command>

Register an SSH machine here to open its GUI or send a worker there.
Opening it shows its projects and sessions. Sending a worker keeps your session here.

  setup <id> [--host <SSH alias or address> and add flags] [--yes]
  setup --all [--yes]                   add the host when --host is given, install this exact build
                                        when the host lacks it, create the project checkout or
                                        fast-forward it when it is behind (preview without --yes),
                                        and record the check; rerun after every rebuild or land
  add <id> --host <SSH alias or address> [--user <name>] [--port <number>]
      [--identity-file <path>] [--entry <worker command>] [--version-command <command>]
      [--labels <comma-separated labels>] [--max-workers <number>] [--test] [--record]
                                        register a host (--max-workers defaults to 1); --test
                                        probes it after adding, --record also records the check
  ${hostSub("fleet hosts discover")}                     list your own computers from Tailscale and SSH config
  ${hostSub("fleet hosts install")}                  preview a user-level install of this exact client; --yes executes
  ${hostSub("fleet hosts programs install")}  preview a user-level remote install of asciinema, copilot-sdk or
                                           claude-sdk pinned by the host's PanCode; --yes executes
  ${hostSub("fleet hosts list")}                         show recorded readiness for this project and check age
  ${hostSub("fleet hosts remove")}                           remove a host without deleting remote files
  ${hostSub("fleet hosts test")}         probe without remote writes; --record updates local eligibility

Only workers need a passing check for this project: the same build and path,
with shared files or a matching clean checkout. Setup previews what is missing.
Opening the GUI needs a compatible build, not a copy of your project.
`;

class HostsUsageError extends Error {}

function parse(
	args: ReadonlyArray<string>,
	flags: ReadonlyArray<string>,
	values: ReadonlyArray<string>,
): { positional: string[]; flags: Set<string>; values: Map<string, string> } {
	const result = { positional: [] as string[], flags: new Set<string>(), values: new Map<string, string>() };
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (flags.includes(arg)) result.flags.add(arg);
		else if (values.includes(arg)) {
			const value = args[++i];
			if (!value || value.startsWith("--")) throw new HostsUsageError(`${arg} needs a value`);
			result.values.set(arg, value);
		} else if (arg.startsWith("-")) throw new HostsUsageError(`unknown flag: ${arg}`);
		else result.positional.push(arg);
	}
	return result;
}

const ADD_VALUE_FLAGS = [
	"--host",
	"--user",
	"--port",
	"--identity-file",
	"--entry",
	"--version-command",
	"--labels",
	"--max-workers",
] as const;

function hostFromFlags(id: string, sshHost: string, values: ReadonlyMap<string, string>): FleetHostSettings {
	const host: FleetHostSettings = {
		id,
		host: sshHost,
		maxWorkers: positiveInteger(values.get("--max-workers") ?? "1", "--max-workers"),
		residency: "observe",
	};
	for (const [flag, key] of [
		["--user", "user"],
		["--identity-file", "identityFile"],
		["--entry", "pancodeEntry"],
		["--version-command", "pancodeVersionCommand"],
	] as const) {
		const value = values.get(flag);
		if (value !== undefined) host[key] = value;
	}
	const port = values.get("--port");
	if (port !== undefined) host.port = positiveInteger(port, "--port");
	const labels = values.get("--labels");
	if (labels !== undefined)
		host.labels = labels
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean);
	return host;
}

function writeRecord(record: FleetPreflightRecord, recorded: boolean): void {
	process.stdout.write(
		`${record.hostId}: ${record.ok ? "checks passed" : "needs attention"}${recorded ? " (recorded)" : " (observation only)"}\n`,
	);
	if (record.project)
		process.stdout.write(
			`  project=${record.project.kind}${record.project.head ? ` commit=${record.project.head}` : ""}\n`,
		);
	if (record.sandbox !== null) process.stdout.write(`  ${fleetHostSandboxSummary(record.sandbox)}\n`);
	if (record.detail) process.stdout.write(`  ${record.detail}\n`);
	if (record.note) process.stdout.write(`  note: ${record.note}\n`);
	for (const fact of record.connections)
		process.stdout.write(
			`  ${fact.connectionId}: network=${fact.reachable} listingAccess=${fact.authentication ?? "unknown"} model=${fact.modelAvailable} runtime=${fact.runtimeCompatible}\n`,
		);
}

/** Registration only checks the requested id, address and flags, so a refusal is a usage error, not a failed step. */
function registerHost(host: FleetHostSettings): void {
	try {
		addFleetHost(host);
	} catch (error) {
		throw new HostsUsageError(error instanceof Error ? error.message : String(error));
	}
}

function positiveInteger(value: string, field: string): number {
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
		throw new HostsUsageError(`${field} needs a positive integer`);
	return Number(value);
}

export async function runFleetHosts(args: ReadonlyArray<string>): Promise<number> {
	if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
		process.stdout.write(HELP);
		return 0;
	}
	try {
		const sub = args[0];
		if (sub === "list") {
			const parsed = parse(args.slice(1), ["--json"], []);
			if (parsed.positional.length) throw new HostsUsageError("list takes no host id");
			const leaseHosts = readActiveLeaseHosts();
			const hosts = inspectFleetHosts(process.cwd(), leaseHosts);
			if (parsed.flags.has("--json")) process.stdout.write(`${JSON.stringify({ hosts }, null, 2)}\n`);
			else {
				process.stdout.write(`local  implicit local worker host  active=${leaseHosts.local ?? 0}\n`);
				for (const item of hosts) {
					const age = item.ageMs === null ? "never" : `${Math.floor(item.ageMs / 60_000)}m ago`;
					const seenMs = item.lastSeenAt !== null ? Date.now() - Date.parse(item.lastSeenAt) : null;
					const lastSeen =
						item.activeWorkers > 0
							? "busy"
							: seenMs !== null && Number.isFinite(seenMs)
								? `${Math.max(0, Math.floor(seenMs / 60_000))}m ago`
								: "never";
					process.stdout.write(
						`${item.host.id}  ${item.host.host}  ${item.readiness}  active=${item.activeWorkers}/${item.host.maxWorkers}  lastSeen=${lastSeen}  checked ${age}  labels=${item.host.labels?.join(",") || "none"}\n`,
					);
					if (item.reason) process.stdout.write(`  ${item.reason}\n`);
				}
				if (!hosts.length)
					process.stdout.write("No remote hosts. Set one up with 'pancode fleet hosts setup <id> --host <host>'.\n");
			}
			return 0;
		}
		if (sub === "remove") {
			const parsed = parse(args.slice(1), [], []);
			if (parsed.positional.length !== 1) throw new HostsUsageError("remove requires one host id");
			const id = parsed.positional[0] as string;
			const running = readActiveLeaseHosts()[id] ?? 0;
			removeFleetHost(id);
			process.stdout.write(`Removed host ${id}. ${FILES_LEFT_ON_HOST}\n`);
			if (running > 0)
				process.stdout.write(
					`  ${running} worker${running === 1 ? " is" : "s are"} still running there; each finishes and returns its result, and no new work goes there.\n`,
				);
			return 0;
		}
		if (sub === "add") {
			const parsed = parse(args.slice(1), ["--test", "--record"], ADD_VALUE_FLAGS);
			const sshHost = parsed.values.get("--host");
			if (parsed.positional.length !== 1 || !sshHost)
				throw new HostsUsageError("add requires one host id and --host <SSH alias or address>");
			const host = hostFromFlags(parsed.positional[0] as string, sshHost, parsed.values);
			registerHost(host);
			process.stdout.write(`Added ${host.id} (${host.host}).\n`);
			if (parsed.flags.has("--test") || parsed.flags.has("--record"))
				return runFleetHosts(["test", host.id, ...(parsed.flags.has("--record") ? ["--record"] : [])]);
			process.stdout.write(`Next: pancode fleet hosts setup ${host.id}\n`);
			return 0;
		}
		if (sub === "setup") {
			const parsed = parse(args.slice(1), ["--yes", "--all"], ADD_VALUE_FLAGS);
			const all = parsed.flags.has("--all");
			if (all ? parsed.positional.length > 0 || parsed.values.size > 0 : parsed.positional.length !== 1)
				throw new HostsUsageError("setup requires one host id, or --all without host flags");
			const known = new Set(readSettings().fleet.hosts.map((host) => host.id));
			const ids = all ? [...known] : [parsed.positional[0] as string];
			let added = false;
			if (!all) {
				const id = ids[0] as string;
				const sshHost = parsed.values.get("--host");
				if (!known.has(id)) {
					if (!sshHost)
						throw new HostsUsageError(`unknown fleet host '${id}'; give --host <SSH alias or address> to add it`);
					registerHost(hostFromFlags(id, sshHost, parsed.values));
					process.stdout.write(`Added ${id} (${sshHost}).\n`);
					added = true;
				} else if (parsed.values.size > 0) {
					throw new HostsUsageError(`host '${id}' already exists; change its connection with remove and add`);
				}
			}
			if (ids.length === 0) {
				process.stdout.write("No remote hosts. Set one up with 'pancode fleet hosts setup <id> --host <host>'.\n");
				return 0;
			}
			const { setupFleetHost } = await import("../domains/dispatch/fleet-host-setup.js");
			let exit = 0;
			for (const id of ids) {
				const result = await setupFleetHost(id, {
					yes: parsed.flags.has("--yes"),
					added,
					write: (line) => process.stdout.write(`${line}\n`),
				});
				if (result.recorded) writeRecord(result.record, true);
				if (result.outcome !== "ready" && result.outcome !== "previewed") exit = 1;
			}
			return exit;
		}
		if (sub === "discover") {
			const parsed = parse(args.slice(1), ["--json"], []);
			if (parsed.positional.length)
				throw new HostsUsageError("discover takes no host id; select a candidate with hosts add");
			const [{ findMyMachines }, { interopUserHome }] = await Promise.all([
				import("../domains/dispatch/fleet-host-discovery.js"),
				import("../core/xdg.js"),
			]);
			const home = interopUserHome();
			const hosts = home === null ? [] : readSettings().fleet.hosts;
			const machines = await findMyMachines({ home, hosts });
			if (parsed.flags.has("--json")) {
				const { computers, ...rest } = machines;
				process.stdout.write(`${JSON.stringify({ ...rest, candidates: computers }, null, 2)}\n`);
				return 0;
			}
			if (machines.self !== null) {
				process.stdout.write(
					`This computer: ${machines.self.dnsName ?? "local"}${machines.self.os ? ` (${machines.self.os})` : ""}\n`,
				);
			}
			if (machines.reason !== null) {
				process.stdout.write(`${machines.reason}\n`);
			}
			if (machines.computers.length > 0) {
				process.stdout.write("Other computers (SSH and worker readiness are not checked):\n");
				for (const c of machines.computers) {
					const kindStatus =
						c.source === "ssh-config"
							? "SSH config"
							: `${c.os ?? "OS unknown"}, ${c.online === true ? "online" : c.online === false ? "offline" : "status unknown"}`;
					const parts = [`${c.name} (${kindStatus})`, c.address];
					if (c.registeredAs !== null) parts.push(`registered as host '${c.registeredAs}'`);
					if (c.note !== null) parts.push(c.note);
					process.stdout.write(`${parts.join("  ")}\n`);
				}
			} else {
				process.stdout.write("No other computers found. You can still add an SSH alias or address directly.\n");
			}
			if (machines.tailscale === "ok" || machines.phones > 0) {
				process.stdout.write(`Phones: ${machines.phones}\n`);
			}
			process.stdout.write("Set one up: pancode fleet hosts setup <id> --host <address>\n");
			return 0;
		}
		if (sub === "install") {
			const parsed = parse(args.slice(1), ["--yes"], []);
			if (parsed.positional.length !== 1) throw new HostsUsageError("install requires one host id");
			const { prepareFleetHostInstall, describeFleetHostInstall, executeFleetHostInstall } = await import(
				"../domains/dispatch/fleet-host-install.js"
			);
			const plan = await prepareFleetHostInstall(parsed.positional[0] as string);
			try {
				process.stdout.write(`${describeFleetHostInstall(plan)}\n`);
				if (!parsed.flags.has("--yes")) {
					process.stdout.write(`Run 'pancode fleet hosts install ${plan.host.id} --yes' to execute.\n`);
					return 0;
				}
				await executeFleetHostInstall(plan);
				process.stdout.write(`Installed and version-verified. Next: pancode fleet hosts setup ${plan.host.id}\n`);
				return 0;
			} finally {
				plan.cleanup();
			}
		}
		if (sub === "programs") {
			const { prepareFleetToolInstall, describeFleetToolInstall, executeFleetToolInstall, FLEET_TOOLS, isFleetTool } =
				await import("../domains/dispatch/index.js");
			const usage = `programs install requires <host-id> and one of ${FLEET_TOOLS.join(", ")}`;
			if (args[1] !== "install") throw new HostsUsageError(usage);
			const parsed = parse(args.slice(2), ["--yes"], []);
			const program = parsed.positional[1];
			if (parsed.positional.length !== 2 || program === undefined || !isFleetTool(program))
				throw new HostsUsageError(usage);
			const plan = prepareFleetToolInstall(parsed.positional[0] as string, program);
			process.stdout.write(`${describeFleetToolInstall(plan)}\n`);
			if (!parsed.flags.has("--yes")) {
				process.stdout.write(`Run 'pancode fleet hosts programs install ${plan.host.id} ${program} --yes' to execute.\n`);
				return 0;
			}
			const output = await executeFleetToolInstall(plan);
			process.stdout.write(`${output.trim()}\n`);
			return 0;
		}
		if (sub === "test") {
			const parsed = parse(args.slice(1), ["--record", "--json"], []);
			if (parsed.positional.length !== 1) throw new HostsUsageError("test requires one host id");
			const record = await testFleetHost(parsed.positional[0] as string, process.cwd(), {
				record: parsed.flags.has("--record"),
			});
			if (parsed.flags.has("--json")) process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
			else {
				writeRecord(record, parsed.flags.has("--record"));
				if (record.ok && !parsed.flags.has("--record"))
					process.stdout.write(`Record this check with: pancode fleet hosts test ${record.hostId} --record\n`);
			}
			return record.ok ? 0 : 1;
		}
		throw new HostsUsageError(`unknown host command '${sub ?? ""}'`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof HostsUsageError) {
			process.stderr.write(`pancode fleet hosts: ${message}\n${HELP}`);
			return 2;
		}
		process.stderr.write(`pancode fleet hosts: ${message}\n`);
		return 1;
	}
}
