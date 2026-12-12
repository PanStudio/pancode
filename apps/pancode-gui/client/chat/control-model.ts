// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ClientIdentity } from "../../contracts/auth.js";
import type { SessionControl } from "../../contracts/control.js";

export type ControlState =
	| { kind: "unknown" }
	| { kind: "reserved"; owner: ClientIdentity | null; canReclaim: boolean }
	| { kind: "yours"; grantId: number; watchers: ReadonlyArray<ClientIdentity> }
	| { kind: "viewing"; controller: ClientIdentity; owner: ClientIdentity | null };

export function controlState(control: SessionControl | undefined): ControlState {
	if (!control) return { kind: "unknown" };
	if (control.state === "reserved" || !control.controller) {
		return { kind: "reserved", owner: control.owner, canReclaim: control.canReclaim };
	}
	if (control.controller.clientId === control.you.clientId) {
		return { kind: "yours", grantId: control.grantId, watchers: control.watchers };
	}
	return { kind: "viewing", controller: control.controller, owner: control.owner };
}

/** Banner copy when another window controls this session or control is reserved after holder loss. */
export function controlBanner(state: ControlState): { title: string; detail: string } | null {
	if (state.kind === "viewing") {
		return {
			title: `${state.controller.label} controls this session.`,
			detail: "Watching read-only. Only the holder can hand over input; approvals stay separate.",
		};
	}
	if (state.kind === "reserved") {
		return {
			title: "Control is reserved after disconnect.",
			detail: state.canReclaim
				? "Reclaim control from the message box to continue."
				: `Watching read-only. Only ${state.owner?.label ?? "the owner"} can reclaim control.`,
		};
	}
	return null;
}

/** The record a `session.control` event leaves for a window that already read the session's control. */
export function applyControl(
	control: SessionControl | undefined,
	controller: ClientIdentity | null,
): SessionControl | undefined {
	if (!control) return control;
	const state = controller ? "held" : "reserved";
	return {
		...control,
		state,
		controller,
		canReclaim: state === "reserved" && control.owner?.clientId === control.you.clientId,
	};
}

/**
 * The notice for the window that ceased holding control after an explicit handover, or null for every other window.
 * `you` is this window's id where the session lives: a host knows a proxied window by its own id.
 */
export function lostControlNotice(
	payload: { controller: ClientIdentity | null; previous: ClientIdentity | null },
	you: string | null,
) {
	const { controller, previous } = payload;
	if (!you || !controller || previous?.clientId !== you || controller.clientId === you) return null;
	return {
		title: `Control moved to ${controller.label}`,
		detail: "This window is now watching. Only the current holder can hand control back.",
	};
}
