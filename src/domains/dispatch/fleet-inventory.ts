// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { agentsRoute } from "../../core/route-layers.js";
import type { SchedulingContract } from "../scheduling/contract.js";
import { sessionFleetHost } from "./fleet-placement-preference.js";
import { fleetHostSandboxSummary, fleetPreflightVerdict, readFleetPreflightRecords } from "./fleet-preflight.js";

function short(value: string): string {
	return [...value]
		.map((char) => (char.charCodeAt(0) < 32 ? " " : char))
		.join("")
		.slice(0, 100);
}

/** Static host configuration for the cached system prompt; changes only when fleet settings change. */
export function renderFleetInventory(settings: Readonly<PancodeSettings> | undefined): string {
	const hosts = settings?.fleet.hosts ?? [];
	if (hosts.length === 0) return "";
	const standingHost = settings ? (agentsRoute(settings).hosts[0] ?? null) : null;
	const rows = [
		"# Worker fleet",
		`Placement: standing=${standingHost ?? "unset"}; unpinned default=local.`,
		`local: configured capacity=${settings?.fleet.concurrency ?? "unknown"}.`,
	];
	for (const host of hosts.slice(0, 8)) {
		rows.push(
			`${short(host.id)}: SSH ${short(host.host)}; capacity=${host.maxWorkers}; declared labels=${(host.labels ?? []).slice(0, 6).map(short).join(",") || "none"}.`,
		);
	}
	if (hosts.length > 8) rows.push(`${hosts.length - 8} more hosts omitted; fleet hosts list shows all.`);
	rows.push(
		"Delegated ACP peers are separate helpers, not SSH capacity or evidence of access to these files. Catalog presence does not prove generation support or model residency. Resource observations and checks may be stale.",
	);
	return rows.join("\n");
}

/** Live fleet readiness, preflight timestamps and observations for the turn reminder. */
export function renderFleetObservations(
	settings: Readonly<PancodeSettings> | undefined,
	scheduling: SchedulingContract | undefined,
	cwd: string,
	sessionId: string,
): string {
	const hosts = settings?.fleet.hosts ?? [];
	if (hosts.length === 0) return "";
	const records = readFleetPreflightRecords();
	const rows = [
		"# Worker fleet observations",
		`Placement: session=${sessionFleetHost(sessionId, settings) ?? "unset"}.`,
	];
	for (const host of hosts.slice(0, 8)) {
		const record = records.find((item) => item.hostId === host.id && item.projectRoot === cwd);
		const verdict = fleetPreflightVerdict(host, cwd, records);
		const snapshot = scheduling?.fleet?.get(host.id);
		const resources = record?.resources;
		rows.push(
			`${short(host.id)}: readiness=${snapshot?.state === "offline" ? "offline" : verdict.ok ? "ready for this project" : record ? "needs attention" : "not checked"}; checkedAt=${short(record?.checkedAt ?? "never")}; observed CPU=${resources?.cpuCount ?? "unknown"}, RAM bytes=${resources?.totalMemoryBytes ?? "unknown"}, GPUs=${resources?.gpuCount ?? "unknown"}, VRAM bytes=${resources?.vramBytes ?? "unknown"}; OS ${short(fleetHostSandboxSummary(record?.sandbox ?? null))}; project=${record?.project?.kind ?? "unverified"}.`,
		);
		for (const connection of (record?.connections ?? []).slice(0, 2))
			rows.push(
				`  connection=${short(connection.connectionId)}: network=${connection.reachable}; listing access=${connection.authentication ?? "unknown"}; catalog model=${connection.modelAvailable}; runtime=${connection.runtimeCompatible}; observed=${short(connection.probedAt)}.`,
			);
	}
	return rows.join("\n");
}
