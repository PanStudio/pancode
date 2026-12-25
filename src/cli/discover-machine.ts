// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { updateSettings } from "../core/config.js";
import { plainHttpWarning } from "../core/plaintext-transport-warning.js";
import { qrMatrix } from "../core/qr.js";
import { effectiveSettings } from "../core/settings-layers.js";
import { terminalBackground } from "../core/terminal-background.js";
import { qrTextRows } from "../core/views/qr.js";
import { interopUserHome } from "../core/xdg.js";
import type { MyComputer, MyMachines } from "../domains/dispatch/fleet-host-discovery.js";
import { detectInteropAgents, interopAgentKind } from "../domains/interop/index.js";
import { sanitizeCallTargetText, sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import type { Wizard } from "./configure-onboarding-state.js";
import { addDiscoveredConnection, findHostModelServers } from "./detect-chat-routes.js";
import { offerPhoneAccess, type PhoneAccessMode, type PhoneAccessUi } from "./gui.js";
import type { SelectChoice } from "./select.js";
import { displayWidth, terminalColumns, wrapCells } from "./text-layout.js";

export type SetupPicker = Pick<Wizard, "input" | "output" | "rail" | "select" | "host" | "presenter">;

export function askSetup<T>(
	wizard: SetupPicker,
	heading: string[],
	choices: SelectChoice<T>[],
	initialIndex = 0,
	backLabel = "skip",
) {
	return wizard.select({
		heading,
		choices,
		initialIndex,
		backLabel,
		input: wizard.input,
		output: wizard.output,
		railPrefix: wizard.rail,
		clearOnExit: true,
	});
}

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
		const title = `Review changes (${Math.floor(start / size) + 1}/${Math.ceil(lines.length / size)})`;
		const choices = [
			{ label: last ? action : "Read more", value: true },
			{ label: "Back", value: false },
		];
		const answer = await askSetup(wizard, [title, ...lines.slice(start, start + size)], choices, last ? 1 : 0, "back");
		if (answer.kind !== "selected" || !answer.value) return false;
	}
	return !wizard.host?.cancelled();
}

function preview(names: string[]): string {
	return names.length > 4 ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more` : names.join(", ");
}

function computerLabel(computer: MyComputer): string {
	if (computer.source === "ssh-config") return `${computer.name} (SSH config)`;
	return `${computer.name} (${computer.os ?? "OS unknown"}, ${computer.online === true ? "online" : computer.online === false ? "offline" : "status unknown"})`;
}

function isConfiguredComputer(configured: ReadonlyArray<{ host: string }>, computer: MyComputer): boolean {
	const addressKey = computer.address.toLowerCase().replace(/\.$/u, "");
	const nameKey = computer.name.toLowerCase().replace(/\.$/u, "");
	return configured.some((entry) => {
		const key = entry.host.toLowerCase().replace(/\.$/u, "");
		return key === addressKey || key === nameKey;
	});
}

export async function discoverMachine(signal?: AbortSignal) {
	const home = interopUserHome();
	const summary: string[] = [];
	let settled: MyMachines | null = null;
	const machines: Promise<MyMachines> = import("../domains/dispatch/fleet-host-discovery.js")
		.then(({ findMyMachines }) =>
			findMyMachines({
				home,
				hosts: home === null ? [] : effectiveSettings().fleet.hosts,
				...(signal !== undefined ? { signal } : {}),
			}),
		)
		.catch(
			(): MyMachines => ({
				self: null,
				computers: [],
				phones: 0,
				tailscale: "unavailable",
				reason: "Machine discovery is unavailable.",
			}),
		)
		.then((result) => {
			settled = result;
			return result;
		});
	const report = await detectInteropAgents({ inventory: true });
	const agents = report.agents.flatMap((agent) => {
		const label = interopAgentKind(agent.kind)?.label ?? agent.kind;
		if (agent.presence === "present") return [label];
		return agent.inventory?.items.length ? [`${label} files`] : [];
	});
	if (agents.length) summary.unshift(`On this computer: ${preview(agents)}.`);
	return {
		report,
		machines,
		get summary() {
			return settled && settled.computers.length > 0
				? [...summary, `Other computers (not contacted): ${preview(settled.computers.map((c) => c.name))}.`]
				: summary;
		},
	};
}

export async function offerPhone(wizard: SetupPicker, mode: PhoneAccessMode): Promise<void> {
	const ui: PhoneAccessUi = {
		async choose(heading, choices) {
			const answer = await askSetup(
				wizard,
				heading,
				choices.map((choice) => ({ label: choice.label, value: choice.value })),
			);
			return answer.kind === "selected" ? answer.value : null;
		},
		say(line) {
			wizard.presenter.note(line);
		},
		link(url) {
			wizard.presenter.note(url);
			const rows = qrTextRows(qrMatrix(url), terminalBackground() !== "light");
			const rowWidth = rows[0]?.length ?? 0;
			if (rows.length > 0 && terminalColumns(wizard.output) >= rowWidth + displayWidth(wizard.rail)) {
				for (const row of rows) wizard.output.write(`${wizard.rail}${row}\n`);
			}
			wizard.presenter.note("Works once, within 10 minutes. If the camera does not read it, open the link on the phone.");
		},
	};
	await offerPhoneAccess(ui, mode);
}

export async function offerComputers(wizard: SetupPicker, computers: readonly MyComputer[]): Promise<void> {
	if (!computers.length) return;
	const isEligible = (c: MyComputer, configured: ReadonlyArray<{ host: string }>) =>
		c.registeredAs === null && !(c.os !== null && /^windows$/iu.test(c.os)) && !isConfiguredComputer(configured, c);
	let remaining = computers.filter((c) => isEligible(c, effectiveSettings().fleet.hosts));
	while (remaining.length > 0 && !wizard.host?.cancelled()) {
		const count = remaining.length;
		const baseLabels = remaining.map(computerLabel);
		const labelCounts = new Map<string, number>();
		for (const label of baseLabels) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
		const labels = remaining.map((c, index) => {
			const label = baseLabels[index] as string;
			return (labelCounts.get(label) ?? 0) > 1 ? `${label} (${c.address})` : label;
		});
		const heading = [
			`PanCode found ${count} other ${count === 1 ? "computer" : "computers"} of yours: ${preview(labels)}.`,
			`Use ${count === 1 ? "it" : "them"} from this computer? You can run work on ${count === 1 ? "it" : "them"} and open ${count === 1 ? "its" : "their"} PanCode from here.`,
			"You review changes before PanCode installs anything or copies this project.",
		];
		const choices: SelectChoice<MyComputer | null>[] = [
			{ label: "Not now", value: null },
			...remaining.map((c, index) => ({ label: labels[index] as string, value: c })),
		];
		const result = await askSetup(wizard, heading, choices);
		if (result.kind !== "selected" || !result.value || wizard.host?.cancelled()) {
			if (!wizard.host?.cancelled())
				wizard.presenter.note(
					"Set up computers later: run 'pancode configure --section workspace' and choose 'Import from coding agents and set up computers'.",
				);
			return;
		}
		const computer = result.value;
		remaining = remaining.filter((item) => item !== computer);
		const base =
			computer.name
				.replace(/[^a-z0-9_-]+/giu, "-")
				.replace(/^[-_]+/u, "")
				.slice(0, 58) || "worker";
		let id = base;
		const taken = new Set(effectiveSettings().fleet.hosts.map((h) => h.id));
		for (let suffix = 2; id === "local" || taken.has(id); suffix++) id = `${base}-${suffix}`;
		if (computer.online === false) {
			wizard.presenter.note(
				`${computer.name} is offline in Tailscale. Turn it on, then run 'pancode fleet hosts setup ${id} --host ${computer.address}'`,
			);
			continue;
		}
		const host = computer.address;
		const display = (text: string) => sanitizeCallTargetText(redactSecretString(text));
		let saved = false;
		try {
			const { addFleetHost, fleetHost } = await import("../domains/dispatch/fleet-hosts.js");
			const { setupFleetHost } = await import("../domains/dispatch/fleet-host-setup.js");
			addFleetHost({ id, host, maxWorkers: 1, residency: "observe" });
			if (fleetHost(id).host !== host) throw new Error(`Settings override ${id}. No connection made.`);
			saved = true;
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
			if (setup.outcome === "ready") {
				wizard.presenter.completedStep(`${host} is ready for this project.`);
				if (computer.source === "tailscale" && !wizard.host?.cancelled()) {
					try {
						wizard.host?.waiting?.(`Checking for model servers on ${computer.address}...`);
						const routes = await findHostModelServers(effectiveSettings(), { id, dnsName: computer.address });
						wizard.host?.waiting?.(null);
						if (routes.length === 0) {
							if (!wizard.host?.cancelled())
								wizard.presenter.note(
									`No model server answered on ${computer.address}. Servers bound only to 127.0.0.1 need to listen on the network to be reached from here.`,
								);
						} else {
							for (const route of routes) {
								if (wizard.host?.cancelled()) break;
								const model = route.model ?? route.connection.defaultModel;
								const modelSuffix = model ? ` (${model})` : "";
								const httpWarning = plainHttpWarning(route.connection.url ?? route.source, route.connection.id);
								const answer = await askSetup(
									wizard,
									[
										`Add ${route.runtime.displayName} on ${id}${modelSuffix} as a connection?`,
										`Address: ${route.source}. Saved as a connection without changing your current chat route.`,
										...(httpWarning ? [`Warning: ${httpWarning}`] : []),
									],
									[
										{ label: "Yes, add connection", value: true },
										{ label: "Not now", value: false },
									],
								);
								if (answer.kind === "selected" && answer.value) {
									let savedId = route.connection.id;
									updateSettings((draft) => {
										savedId = addDiscoveredConnection(draft, route.connection);
									});
									wizard.presenter.completedStep(`Added connection ${savedId}${modelSuffix}.`);
								}
							}
						}
					} catch (error) {
						const detail = display(error instanceof Error ? error.message : String(error));
						wizard.presenter.warn(`Could not check model servers on ${computer.address}: ${detail}`);
					} finally {
						wizard.host?.waiting?.(null);
					}
				}
			} else if (setup.recorded) {
				const detail = display(setup.record.detail ?? `${host} needs attention.`);
				wizard.presenter.warn(
					`${/[.!?]$/u.test(detail) ? detail : `${detail}.`} Retry later with 'pancode fleet hosts setup ${id}'.`,
				);
			}
		} catch (error) {
			let retry = "";
			if (saved) {
				try {
					const { fleetHost } = await import("../domains/dispatch/fleet-hosts.js");
					if (fleetHost(id).host === host) retry = ` Retry later with 'pancode fleet hosts setup ${id}'.`;
				} catch {
					// Host entry was removed or settings could not be read; omit retry advice for that id.
				}
			}
			const detail = display(error instanceof Error ? error.message : String(error));
			wizard.presenter.warn(`${host}: ${retry && !/[.!?]$/u.test(detail) ? `${detail}.` : detail}${retry}`);
		} finally {
			wizard.host?.waiting?.(null);
		}
		remaining = remaining.filter((c) => isEligible(c, effectiveSettings().fleet.hosts));
	}
}
