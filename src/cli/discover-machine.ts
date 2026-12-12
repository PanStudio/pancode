// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { effectiveSettings } from "../core/settings-layers.js";
import { sshHostAliases } from "../core/ssh-hosts.js";
import { interopUserHome } from "../core/xdg.js";
import { discoverTailscaleHosts } from "../domains/dispatch/fleet-host-discovery.js";
import { detectInteropAgents, interopAgentKind } from "../domains/interop/index.js";
import { sanitizeCallTargetText, sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import type { Wizard } from "./configure-onboarding-state.js";
import { displayWidth, terminalColumns, wrapCells } from "./text-layout.js";

type SetupPicker = Pick<Wizard, "input" | "output" | "rail" | "select" | "host" | "presenter">;

/** Selectors drop overflowing headings. Never approve a command, handbook or remote change on a clipped preview. */
export async function confirmSetupChange(wizard: SetupPicker, text: string, action: string): Promise<boolean> {
	const width = wizard.host?.desktop
		? 2000
		: wizard.host
			? 34
			: terminalColumns(wizard.output) - displayWidth(wizard.rail);
	const size = wizard.host?.desktop ? 32 : wizard.host ? 6 : Math.max(1, (wizard.output.rows || 24) - 10);
	const lines = sanitizeMultilineDisplayText(text, true)
		.text.split("\n")
		.flatMap((line) => (displayWidth(line) > width ? wrapCells(line, width) : [line]));
	for (let start = 0; start < lines.length; start += size) {
		if (wizard.host?.cancelled()) return false;
		const last = start + size >= lines.length;
		const answer = await wizard.select({
			heading: [
				`Review changes (${Math.floor(start / size) + 1}/${Math.ceil(lines.length / size)})`,
				...lines.slice(start, start + size),
			],
			choices: [
				{ label: last ? action : "Read more", value: true },
				{ label: "Back", value: false },
			],
			initialIndex: last ? 1 : 0,
			backLabel: "back",
			input: wizard.input,
			output: wizard.output,
			railPrefix: wizard.rail,
			clearOnExit: true,
		});
		if (answer.kind !== "selected" || !answer.value) return false;
	}
	return !wizard.host?.cancelled();
}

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
		const name = peer.magicDns ?? peer.addresses[0];
		if (name && ![name, peer.name, ...peer.addresses].some((id) => computers.has(id.toLowerCase())))
			computers.set(name.toLowerCase(), name);
	}
	const agents = report.agents.flatMap((agent) => {
		const label = interopAgentKind(agent.kind)?.label ?? agent.kind;
		if (agent.presence === "present") return [label];
		return agent.inventory?.items.length ? [`${label} files`] : [];
	});
	if (agents.length) summary.unshift(`On this computer: ${preview(agents)}.`);
	const hosts = [...computers.values()];
	if (hosts.length) summary.push(`Other computers (not contacted): ${preview(hosts)}.`);
	return { report, summary, hosts };
}

export async function offerComputers(wizard: SetupPicker, hosts: readonly string[]): Promise<void> {
	if (!hosts.length) return;
	const configured = effectiveSettings().fleet.hosts;
	const remaining = hosts.filter((name) => !configured.some((host) => host.host.toLowerCase() === name.toLowerCase()));
	while (remaining.length && !wizard.host?.cancelled()) {
		const result = await wizard.select({
			heading: [
				"Set up another computer?",
				"Picking a name saves it and checks it over SSH. Setup can take several minutes.",
				"You review changes before PanCode installs anything or copies this project.",
			],
			choices: [{ label: "Skip for now", value: "" }, ...remaining.map((name) => ({ label: name, value: name }))],
			input: wizard.input,
			output: wizard.output,
			railPrefix: wizard.rail,
			backLabel: "skip",
			clearOnExit: true,
		});
		if (result.kind !== "selected" || !result.value || wizard.host?.cancelled()) return;
		const host = result.value;
		remaining.splice(remaining.indexOf(host), 1);
		const base =
			host
				.replace(/[^a-z0-9_-]+/giu, "-")
				.replace(/^[-_]+/u, "")
				.slice(0, 58) || "worker";
		let id = base;
		const taken = new Set(effectiveSettings().fleet.hosts.map((h) => h.id));
		for (let suffix = 2; id === "local" || taken.has(id); suffix++) id = `${base}-${suffix}`;
		const display = (text: string) => sanitizeCallTargetText(redactSecretString(text));
		try {
			const { addFleetHost, fleetHost } = await import("../domains/dispatch/fleet-hosts.js");
			const { setupFleetHost } = await import("../domains/dispatch/fleet-host-setup.js");
			addFleetHost({ id, host, maxWorkers: 1, residency: "observe" });
			if (fleetHost(id).host !== host) throw new Error(`Settings override ${id}. No connection made.`);
			const preview: string[] = [];
			wizard.host?.waiting?.(`Checking ${host} over SSH...`);
			const setup = await setupFleetHost(id, {
				yes: false,
				added: true,
				write(line) {
					for (const text of line.split("\n").map(display)) {
						preview.push(text);
						wizard.presenter.note(text);
					}
				},
				async confirm() {
					if (wizard.host?.cancelled()) return false;
					wizard.host?.waiting?.(null);
					if (!(await confirmSetupChange(wizard, preview.join("\n"), `Apply changes on ${host} and check readiness`)))
						return false;
					wizard.host?.waiting?.(`Setting up ${host}...`);
					return true;
				},
			});
			if (setup.outcome === "ready") wizard.presenter.completedStep(`${host} is ready for this project.`);
			else if (setup.outcome !== "previewed")
				wizard.presenter.warn(display(setup.record.detail ?? `${host} needs attention.`));
		} catch (error) {
			wizard.presenter.warn(`${host}: ${display(error instanceof Error ? error.message : String(error))}`);
		} finally {
			wizard.host?.waiting?.(null);
		}
	}
}
