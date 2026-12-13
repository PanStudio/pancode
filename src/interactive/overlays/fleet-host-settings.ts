// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import type { FleetHostInspection } from "../../domains/dispatch/fleet-hosts.js";
import type { Component, SettingItem } from "../../engine/tui.js";
import { isRowBudgeted, type RowBudgetedBody } from "../overlay-frame.js";
import { GLYPH } from "../theme/index.js";
import { isSubmenuSurface, type SubmenuSurface } from "./settings-submenus.js";

type Submenu = NonNullable<SettingItem["submenu"]>;
interface Choice {
	value: string;
	label: string;
}
export interface FleetHostSettingsUi {
	text(title: string, note?: string): Submenu;
	pick(title: string, choices: ReadonlyArray<Choice>, note?: string): Submenu;
	refresh(): void;
	changed(settings: PancodeSettings): void;
}

function evidence(item: FleetHostInspection): string {
	const record = item.record;
	const age = item.ageMs === null ? "never" : `${Math.floor(item.ageMs / 60_000)} minutes ago`;
	return [
		`Host ${item.host.id} ${GLYPH.sep} SSH ${item.host.host}: ${item.readiness}. Checked ${item.checkedAt ?? "never"} (${age}).`,
		item.reason ?? "Connection and project checks passed.",
		`Declared labels: ${item.host.labels?.join(", ") || "none"}.`,
		...(record
			? [
					`Project: ${record.project?.kind ?? "unknown"}. Remote PanCode: ${record.remoteVersion ?? "unknown"}.`,
					`Observed resources: ${JSON.stringify(record.resources ?? "unknown")}.`,
					...record.connections
						.slice(0, 4)
						.map(
							(connection) =>
								`${connection.connectionId}: network=${connection.reachable}, listing access=${connection.authentication ?? "unknown"}, model=${connection.modelAvailable}, runtime=${connection.runtimeCompatible}.`,
						),
				]
			: []),
	].join("\n");
}

const SET_UP_LABEL = "Set up this host: install, create or update the checkout, record";

/** Setup's CLI lines without the CLI's indentation; one write may carry several lines. */
function setupLines(written: ReadonlyArray<string>): string[] {
	return written.flatMap((chunk) => chunk.split("\n")).map((line) => line.trim());
}

interface Step {
	show: () => void;
}

/**
 * Operator actions use the CLI's shared service; only setup writes on the host, and only after its preview.
 *
 * The flow is a stack of pages under the shared Esc rule: Esc backs out one
 * page and commits nothing, and only the page the flow opened on hands Esc to
 * the settings list. It used to be one flat page whose every Esc dropped to the
 * list, which lost a typed host name and left a prepared install uncleaned.
 */
export function fleetHostSettingsSubmenu(
	action: "add" | "discover" | "manage",
	ui: FleetHostSettingsUi,
	id?: string,
): Submenu {
	return (_current, done) => {
		let busy = false;
		let active: Component = { render: () => [], invalidate: () => {} };
		let activeKind: "text" | "pick" = "pick";
		let bodyRows = 0;
		const stack: Step[] = [];
		const display = (component: Component, kind: "text" | "pick"): void => {
			active = component;
			activeKind = kind;
			if (isRowBudgeted(active)) active.setBodyRows(bodyRows);
			ui.refresh();
		};
		const back = (): void => {
			stack.pop();
			const previous = stack.at(-1);
			if (previous) previous.show();
			else done();
		};
		const enter = (step: Step): void => {
			stack.push(step);
			step.show();
		};
		/** A result that starts over: what it reports is done, so Esc from it leaves the flow. */
		const root = (step: Step): void => {
			stack.length = 0;
			enter(step);
		};
		const pickStep = (
			title: string,
			choices: ReadonlyArray<Choice>,
			note: string,
			selected: (value: string) => void,
		): Step => ({
			show: () =>
				display(
					ui.pick(title, choices, note)("", (value) => (value === undefined ? back() : selected(value))),
					"pick",
				),
		});
		const textStep = (title: string, note: string, value: () => string, submit: (text: string) => void): Step => {
			const step: Step = {
				show: () =>
					display(
						ui.text(title, note)(value(), (text) => {
							if (text === undefined) back();
							else if (text.trim().length === 0) step.show();
							else submit(text.trim());
						}),
						"text",
					),
			};
			return step;
		};
		const message = (title: string, note: string): void =>
			root(pickStep(title, [{ value: "done", label: "Back to Fleet settings" }], note, () => done()));
		/** A result to read on the way back to the page it came from. */
		const report = (title: string, note: string): void =>
			enter(pickStep(title, [{ value: "back", label: "Back" }], note, () => back()));
		const run = (title: string, operation: () => Promise<void>): void => {
			busy = true;
			display(
				ui.pick(title, [], "Working. This operation has a timeout; wait for its result.")("", () => {}),
				"pick",
			);
			void operation()
				.catch((error: unknown) => report("Needs attention", error instanceof Error ? error.message : String(error)))
				.finally(() => {
					busy = false;
					ui.refresh();
				});
		};
		const changed = async (): Promise<void> => {
			const { readSettings } = await import("../../core/config.js");
			ui.changed(readSettings());
		};
		const test = (hostId: string): void =>
			run(`Testing ${hostId}`, async () => {
				const service = await import("../../domains/dispatch/fleet-hosts.js");
				await service.testFleetHost(hostId, process.cwd(), { record: true });
				const item = service.inspectFleetHosts().find((entry) => entry.host.id === hostId);
				report(`Test ${hostId}`, item ? evidence(item) : "Host was removed during the check.");
			});
		const hostStep = (hostId: string, note: string): Step =>
			pickStep(
				`Host ${hostId}`,
				[
					{ value: "setup", label: SET_UP_LABEL },
					{ value: "test", label: "Test and record readiness for this project" },
					{ value: "done", label: "Back to Fleet settings" },
				],
				note,
				(value) => {
					if (value === "setup") setUp(hostId);
					else if (value === "test") test(hostId);
					else done();
				},
			);
		/** The host's recorded evidence after setup, then what setup did. */
		const setupNote = async (lines: ReadonlyArray<string>, hostId: string): Promise<string> => {
			const service = await import("../../domains/dispatch/fleet-hosts.js");
			const item = service.inspectFleetHosts().find((entry) => entry.host.id === hostId);
			// Readiness leads: a short terminal keeps the note's head.
			return [item ? evidence(item) : "Host was removed during setup.", "", ...setupLines(lines)].join("\n");
		};
		// The CLI's setup, so a host added here reaches ready the same way: preview what would change on the host, confirm,
		// then install, create or fast-forward the checkout, and record.
		const setUp = (hostId: string): void =>
			run(`Checking ${hostId}`, async () => {
				const { setupFleetHost } = await import("../../domains/dispatch/fleet-host-setup.js");
				const preview: string[] = [];
				const checked = await setupFleetHost(hostId, { yes: false, write: (line) => preview.push(line) });
				if (checked.outcome !== "previewed") {
					await changed();
					root(hostStep(hostId, await setupNote(preview, hostId)));
					return;
				}
				enter(
					pickStep(
						`Set up ${hostId}?`,
						[
							{ value: "cancel", label: "Cancel" },
							{ value: "setup", label: "Make these changes on the host and record readiness" },
						],
						// A short terminal keeps the note's head, so the changes lead and the probe details follow.
						[...(checked.steps ?? []), "", ...setupLines(preview)].join("\n"),
						(value) => {
							if (value !== "setup") {
								back();
								return;
							}
							// The confirm is spent; the setup run reports from here.
							stack.pop();
							run(`Setting up ${hostId}`, async () => {
								const lines: string[] = [];
								await setupFleetHost(hostId, { yes: true, write: (line) => lines.push(line) });
								await changed();
								root(hostStep(hostId, await setupNote(lines, hostId)));
							});
						},
					),
				);
			});
		const add = (host?: string): void => {
			let name = "";
			let address = host ?? "";
			const save = (): void =>
				run("Adding SSH host", async () => {
					const service = await import("../../domains/dispatch/fleet-hosts.js");
					service.addFleetHost({ id: name, host: address, maxWorkers: 1, residency: "observe" });
					await changed();
					root(
						hostStep(
							name,
							"Saved globally with one worker slot. SSH uses your existing config for user, port and identity. Registration does not change placement or prove readiness; set up the host next.",
						),
					);
				});
			const addressStep = textStep(
				"SSH alias, hostname or address",
				"Use an existing SSH alias for user, port and identity. Prefer a verified LAN endpoint on the same network.",
				() => address,
				(text) => {
					address = text;
					save();
				},
			);
			enter(
				textStep(
					"Name this SSH worker host",
					"Use letters, numbers, underscores or hyphens; local is reserved.",
					() => name,
					(text) => {
						name = text;
						if (host) save();
						else enter(addressStep);
					},
				),
			);
		};
		if (action === "add") add();
		else if (action === "discover")
			run("Finding my machines", async () => {
				const [{ findMyMachines }, { interopUserHome }, { readSettings }] = await Promise.all([
					import("../../domains/dispatch/fleet-host-discovery.js"),
					import("../../core/xdg.js"),
					import("../../core/config.js"),
				]);
				const home = interopUserHome();
				const machines = await findMyMachines({
					home,
					hosts: home === null ? [] : readSettings().fleet.hosts,
				});
				const choices = machines.computers.map((c, index) => {
					const kindStatus =
						c.source === "ssh-config"
							? "SSH config"
							: `${c.os ?? "OS unknown"}, ${c.online === true ? "online" : c.online === false ? "offline" : "status unknown"}`;
					return {
						value: String(index),
						label: `${c.name} (${kindStatus}) ${GLYPH.sep} ${c.address}${c.registeredAs !== null ? ` ${GLYPH.sep} registered as '${c.registeredAs}'` : ""}${c.note !== null ? ` ${GLYPH.sep} ${c.note}` : ""}`,
					};
				});
				if (!choices.length)
					return message(
						"Find my machines",
						[machines.reason, "No other computers found. Add an SSH alias or address directly; Tailscale is optional."]
							.filter(Boolean)
							.join(" "),
					);
				const note = [
					machines.self
						? `This computer: ${machines.self.dnsName ?? "local"}${machines.self.os ? ` (${machines.self.os})` : ""}.`
						: null,
					machines.reason,
					"SSH access, PanCode and project readiness are not checked. You can add a known LAN address instead.",
				]
					.filter(Boolean)
					.join(" ");
				root(
					pickStep("Find my machines", choices, note, (selectedIndex) => {
						const chosen = machines.computers[Number(selectedIndex)];
						if (!chosen) return;
						if (chosen.registeredAs !== null) {
							report(
								"Already registered",
								`${chosen.name} is already registered as host '${chosen.registeredAs}'. Open its row in Settings to test or set it up.`,
							);
							return;
						}
						add(chosen.address);
					}),
				);
			});
		else
			run(`Inspecting ${id}`, async () => {
				const service = await import("../../domains/dispatch/fleet-hosts.js");
				const item = service.inspectFleetHosts().find((entry) => entry.host.id === id);
				if (!item)
					return message(
						"Host unavailable",
						"This host is not in the saved global fleet. Manage project or session-only hosts in their settings scope.",
					);
				root(
					pickStep(
						`Host ${id}`,
						[
							{ value: "setup", label: SET_UP_LABEL },
							{ value: "test", label: "Test and record readiness for this project" },
							{ value: "remove", label: "Remove this host" },
						],
						evidence(item),
						(value) => {
							if (value === "setup") setUp(item.host.id);
							else if (value === "test") test(item.host.id);
							else if (value === "remove")
								enter(
									pickStep(
										`Remove ${id}?`,
										[
											{ value: "cancel", label: "Cancel" },
											{ value: "remove", label: "Remove the saved host" },
										],
										`${service.FILES_LEFT_ON_HOST} If this host is your standing preference, clear that preference first.`,
										(choice) => {
											if (choice !== "remove") return back();
											run(`Removing ${id}`, async () => {
												service.removeFleetHost(item.host.id);
												await changed();
												message("Host removed", `${id} was removed from global settings. ${service.FILES_LEFT_ON_HOST}`);
											});
										},
									),
								);
							else done();
						},
					),
				);
			});
		const surface: Component & SubmenuSurface & RowBudgetedBody = {
			render: (width) => active.render(width),
			handleInput: (data) => {
				if (!busy) active.handleInput?.(data);
			},
			invalidate: () => active.invalidate?.(),
			setBodyRows: (rows) => {
				bodyRows = rows;
				if (isRowBudgeted(active)) active.setBodyRows(rows);
			},
			// The page the flow opened on, and a run in progress, leave Esc to the settings list.
			get escape() {
				if (busy || stack.length <= 1) return null;
				return {
					verb: activeKind === "text" ? "back, keeps draft" : "back a step",
					short: "back",
					// The page hears its own Esc: a text field keeps its draft, and its callback steps back.
					back: () => active.handleInput?.("\x1b"),
				};
			},
			get editsText() {
				return !busy && activeKind === "text";
			},
			railKeys: () => (isSubmenuSurface(active) ? active.railKeys() : []),
		};
		return surface;
	};
}
