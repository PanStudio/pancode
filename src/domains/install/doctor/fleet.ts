// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../../../core/config.js";
import type { DoctorFinding } from "../doctor.js";

/**
 * Asynchronous doctor sweep: walks settings.connections and fingerprints any
 * protocol-compatible URL that responds as a known native server (LM Studio,
 * Ollama). Emits a WARN finding so the user knows to switch to the native
 * runtime for proper resident-model lifecycle management. Network-bound and
 * therefore not part of the synchronous `runDoctor()` core; CI calls the core,
 * the CLI optionally invokes this on top.
 */
/**
 * Fleet preflight sweep: probes every configured fleet node over its real
 * SSH channel (reachability, version-matched pancode, path parity for the
 * current project root, writable remote state dir) and persists the verdicts
 * to the durable preflight store that dispatch placement consults. A failing
 * node is a WARN (ineligible for placement), never fatal.
 */
export async function runDoctorFleetChecks(
	projectRoot: string = process.cwd(),
	options: { fix?: boolean } = {},
): Promise<DoctorFinding[]> {
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch {
		return [];
	}
	const nodes = settings.fleet?.nodes ?? [];
	if (nodes.length === 0) return [];
	const { recordFleetPreflight, fleetPreflightVerdict, fleetNodeSandboxSummary } = await import(
		"../../dispatch/fleet-preflight.js"
	);
	const { rejectSameMachineNodes, testFleetNode } = await import("../../dispatch/fleet-nodes.js");
	const records = await Promise.all(
		nodes.map((node) => testFleetNode(node.id, projectRoot, { sharedProbe: options.fix === true })),
	);
	// Each probe saw only earlier records, so two entries for one machine checked together both passed.
	rejectSameMachineNodes(records);
	const eligibleBefore =
		options.fix === true ? new Map(nodes.map((node) => [node.id, fleetPreflightVerdict(node, projectRoot).ok])) : null;
	// Placement admits a node only from a stored record. Plain doctor observes;
	// --fix is the run that may write state, so it is the one that records.
	let recorded = options.fix === true;
	if (recorded) {
		try {
			recordFleetPreflight(records);
		} catch {
			recorded = false;
		}
	}
	return records.map((record, index) => {
		const node = nodes[index];
		const eligible = node !== undefined && fleetPreflightVerdict(node, projectRoot).ok;
		const repaired = recorded && record.ok && eligible && eligibleBefore?.get(record.nodeId) !== true;
		const connections = record.connections
			.map(
				(fact) =>
					`${fact.connectionId}: network=${fact.reachable}, listingAccess=${fact.authentication ?? "unknown"}, model=${fact.modelAvailable}, runtime=${fact.runtimeCompatible}`,
			)
			.join("; ");
		// Native workers are refused on a node with no sandbox (or no network isolation unless their egress is open)
		// unless it opts in, which a required sandbox ignores.
		const mode = settings.safety.sandbox;
		const sandboxUsable =
			record.sandbox?.available === true &&
			(mode !== "required" || record.sandbox.degraded === undefined) &&
			(settings.safety.egress.workers.mode === "open" || record.sandbox.network === null);
		const unsandboxedRefused =
			!sandboxUsable && mode !== "off" && (mode === "required" || node?.allowUnsandboxed !== true);
		const refusedWorkers = record.sandbox?.available ? "native workers needing network isolation" : "native workers";
		const sandbox = `${fleetNodeSandboxSummary(record.sandbox)}${unsandboxedRefused ? `, ${refusedWorkers} refused (allowUnsandboxed admits them unless safety.sandbox is required)` : ""}`;
		return {
			ok: true,
			level: record.ok && !unsandboxedRefused ? ("ok" as const) : ("warn" as const),
			name: `fleet node ${record.nodeId}`,
			detail: record.ok
				? `checks passed; ${eligible ? "eligible from recorded preflight" : `not admitted, run fleet nodes test ${record.nodeId} --record`}${recorded ? " (recorded)" : ""}: ${record.host}, pancode ${record.remoteVersion}, project=${record.project?.kind ?? "not verified"}, ${sandbox}; ${connections}${record.note ? `; note: ${record.note}` : ""}`
				: `needs attention: ${record.detail ?? "preflight failed"}${record.sandbox !== null && (!record.sandbox.available || record.sandbox.backend === null) ? `; ${sandbox}` : ""}`,
			...(repaired ? { repaired: true } : {}),
		};
	});
}
