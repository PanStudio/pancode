// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import {
	detectInteropAgents,
	INTEROP_AGENT_KINDS,
	interopAgentKind,
	interopContext,
	interopProposals,
	isAdoptableKind,
	peerModeCapabilities,
	planInteropReview,
} from "../domains/interop/index.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";

async function interopInspectSnapshot() {
	const report = await detectInteropAgents({ inventory: true });
	const settings = readSettings();
	const proposals = new Set(interopProposals(report, settings).map((proposal) => proposal.kind));
	const entries = planInteropReview(report).flatMap((plan) => plan.entries);
	const adoption = new Map(entries.filter((e) => e.action === "skip").map((entry) => [entry.item, entry]));
	for (const entry of entries) if (entry.action === "install") adoption.set(entry.item, entry);
	const recommended = entries.filter((entry) => entry.recommendation);
	const configured = new Set(settings.integrations.externalAgents.entries.map((agent) => agent.id));
	const configuredRuntimes = new Set(settings.connections.map((connection) => connection.runtime));
	const agents = [];
	for (const record of report.agents) {
		const kind = interopAgentKind(record.kind);
		if (kind === undefined) continue;
		const isConfigured = configured.has(kind.id);
		const acp = kind.acp !== undefined || isConfigured;
		const decision = record.decision === "accepted" || record.decision === "declined" ? record.decision : null;
		const decisionStale = decision !== null && record.decidedFingerprint !== record.fingerprint;
		const modes = peerModeCapabilities(kind, record, {
			configuredAcp: isConfigured,
			configuredConnections: settings.connections,
		});
		agents.push({
			inventory: record.inventory
				? {
						status: record.inventory.status,
						diagnosticCount: record.inventory.diagnostics.length,
						listing: record.inventory.listing,
						counts: record.inventory.items.reduce<Record<string, number>>((counts, item) => {
							counts[item.kind] = (counts[item.kind] ?? 0) + 1;
							return counts;
						}, {}),
						items: record.inventory.items.map((item) => {
							const { kind, name, scope, version, marketplace, installation, enabled } = item;
							const entry = adoption.get(item);
							return {
								kind,
								name,
								scope,
								...(version ? { version } : {}),
								...(marketplace ? { marketplace } : {}),
								...(installation ? { installation } : {}),
								...(enabled !== undefined ? { enabled } : {}),
								adoption: entry?.installed
									? "adopted"
									: !isAdoptableKind(kind)
										? "not adoptable"
										: !entry
											? "grouped"
											: entry.action === "skip"
												? "skipped"
												: "review required",
								...(entry?.recommendation ? { recommendation: entry.recommendation } : {}),
								...(entry?.sourceChanged ? { sourceChanged: true } : {}),
								...(entry?.alsoFrom ? { alsoFrom: entry.alsoFrom } : {}),
							};
						}),
					}
				: null,
			id: kind.id,
			label: kind.label,
			presence: record.presence,
			version: typeof record.version === "string" && record.version.length > 0 ? record.version : null,
			hasUserDirectory: record.installDir !== undefined,
			acp,
			headless: kind.headlessRuntimeId
				? {
						runtimeId: kind.headlessRuntimeId,
						configured: configuredRuntimes.has(kind.headlessRuntimeId),
						binaryPresent: record.binary !== undefined,
					}
				: null,
			modes,
			adapter: kind.acp ? (record.adapter ?? "unknown") : isConfigured ? "unknown" : null,
			configured: isConfigured,
			decision,
			decidedAt: decision === null ? null : (record.decidedAt ?? null),
			decisionStale,
			proposed: proposals.has(kind.id),
			needsNetworkInstall: kind.acp !== undefined && record.adapter !== "present",
		});
	}
	return {
		version: 1,
		generatedAt: new Date().toISOString(),
		detectedAt: report.detectedAt,
		knownKinds: INTEROP_AGENT_KINDS.length,
		recommended: recommended.length,
		context: interopContext(recommended),
		agents,
	};
}

export async function runInteropInspect(args: ReadonlyArray<string>): Promise<number> {
	if (args.length > 1 || (args.length === 1 && args[0] !== "--json")) {
		process.stderr.write("pancode interop inspect: usage: pancode interop inspect [--json]\n");
		return 2;
	}
	const snapshot = await interopInspectSnapshot();
	if (args[0] === "--json") process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
	else {
		if (snapshot.recommended) process.stdout.write(`${snapshot.recommended} recommended; ${snapshot.context}.\n`);
		for (const agent of snapshot.agents) {
			process.stdout.write(
				`${agent.label}: ${agent.presence}; version ${agent.version ?? "unknown"}; ACP ${agent.acp ? (agent.configured ? "configured" : "not configured") : "unsupported"}; adapter ${agent.adapter ?? "unsupported"}; headless ${agent.headless ? `${agent.headless.runtimeId} (${agent.headless.binaryPresent ? "binary installed" : "install CLI"}, ${agent.headless.configured ? "connection configured" : "connection needed"})` : "unsupported"}\n`,
			);
			for (const mode of agent.modes) {
				process.stdout.write(`  ${mode.mode}: ${mode.status}; ${mode.reason}. Next: ${mode.setupAction}\n`);
			}
			process.stdout.write(
				`  Inventory ${agent.inventory?.status ?? "unknown"}: ${
					Object.entries(agent.inventory?.counts ?? {})
						.map(([kind, count]) => `${count} ${kind}`)
						.join(", ") || "none found"
				}\n`,
			);
			for (const item of agent.inventory?.items ?? [])
				process.stdout.write(
					`  ${item.scope} ${item.kind} ${sanitizeCallTargetText(item.name)}${item.version ? ` @ ${sanitizeCallTargetText(item.version)}` : ""}${item.marketplace ? ` (${sanitizeCallTargetText(item.marketplace)})` : ""}; ${item.sourceChanged ? "source changed" : item.recommendation ? `recommended: ${item.recommendation}` : item.adoption}${item.alsoFrom ? ` Also in ${item.alsoFrom.join(", ")}.` : ""}\n`,
				);
		}
	}
	return 0;
}
