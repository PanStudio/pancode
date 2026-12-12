// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { sshHostAliases } from "../core/ssh-hosts.js";
import { interopUserHome } from "../core/xdg.js";
import { discoverTailscaleHosts } from "../domains/dispatch/fleet-host-discovery.js";
import { detectInteropAgents, interopAgentKind } from "../domains/interop/index.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";

function preview(names: string[]): string {
	return names.length > 4 ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more` : names.join(", ");
}

export async function discoverMachine() {
	const home = interopUserHome();
	const summary: string[] = [];
	const computers = new Map<string, string>();
	if (home) {
		try {
			for (const alias of sshHostAliases(home)) computers.set(alias.toLowerCase(), alias);
		} catch (error) {
			summary.push(
				`Cannot list SSH aliases: ${sanitizeCallTargetText(error instanceof Error ? error.message : String(error))}`,
			);
		}
	}
	const [report, peers] = await Promise.all([
		detectInteropAgents({ inventory: true }),
		home
			? discoverTailscaleHosts().catch((error: unknown) => {
					const message = error instanceof Error ? error.message : String(error);
					if (!message.includes("CLI is unavailable")) summary.push("Tailscale peers unavailable.");
					return [];
				})
			: [],
	]);
	for (const peer of peers) {
		const name = sanitizeCallTargetText(peer.magicDns ?? peer.name);
		if (name && ![name, peer.name, ...peer.addresses].some((id) => computers.has(id.toLowerCase())))
			computers.set(name.toLowerCase(), name);
	}
	const agents = report.agents.flatMap((agent) => {
		const label = interopAgentKind(agent.kind)?.label ?? agent.kind;
		if (agent.presence === "present") return [label];
		return agent.inventory?.items.length ? [`${label} files`] : [];
	});
	if (agents.length) summary.unshift(`On this computer: ${preview(agents)}.`);
	if (computers.size)
		summary.push(
			`Other computers (not contacted): ${preview([...computers.values()])}.`,
			"Set one up later: pancode fleet hosts setup <id> --host <name>",
		);
	return { report, summary };
}
