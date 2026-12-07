// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Decisions for the machine switcher and the Open action on Hosts, kept free of React so
// node:test can exercise every branch. A view of a registered host's own GUI lives under
// `/m/<id>/`; switching is a document navigation, so nothing cached for one machine survives
// into another.

import type { HostAttachment, HostAttachmentState } from "../../contracts/hosts.js";

export type AttachTone = "neutral" | "running" | "success" | "warn" | "fail";

export interface HostChoice {
	readonly id: string;
	readonly label: string;
	readonly endpointKey: string | null;
	readonly host: string;
	readonly state: HostAttachmentState | "local";
	readonly detail: string | null;
	readonly current: boolean;
}

/**
 * The PanCode that serves this browser's address first, named by its machine, then every host its
 * registry lists, by id. The list is that entry's registry, not the open project's worker readiness.
 */
export function hostChoices(
	attachments: readonly HostAttachment[],
	current: string | null,
	entryHost: string | undefined,
): HostChoice[] {
	return [
		{
			id: "local",
			label: entryLabel(entryHost),
			endpointKey: null,
			host: "",
			state: "local",
			detail: null,
			current: current === null,
		},
		...[...attachments]
			.sort((a, b) => a.id.localeCompare(b.id))
			.map(
				(attachment): HostChoice => ({
					id: attachment.id,
					label: attachment.id,
					endpointKey: attachment.endpointKey,
					host: attachment.destination,
					state: attachment.state,
					detail: attachment.detail,
					current: attachment.id === current,
				}),
			),
	];
}

export function attachmentStatus(state: HostAttachmentState | "local"): { label: string; tone: AttachTone } {
	switch (state) {
		case "local":
			return { label: "Serves this address", tone: "neutral" };
		case "connecting":
			return { label: "Connecting…", tone: "running" };
		case "ready":
			return { label: "Connected", tone: "success" };
		case "failed":
			return { label: "Failed", tone: "fail" };
		case "version-mismatch":
			return { label: "Version mismatch", tone: "warn" };
		default:
			return { label: "Not opened yet", tone: "neutral" };
	}
}

/** Where the app for a machine opens: the root for this machine, the host prefix for a registered host. */
export function hostDestination(target: { id: string; endpointKey: string } | null): string {
	return target ? `/m/${encodeURIComponent(target.id)}/@${target.endpointKey}/` : "/";
}

/** The PanCode that serves this browser's address, by the machine name its server reports. */
export function entryLabel(entryHost: string | undefined): string {
	return entryHost?.trim() || "PanCode at this address";
}

/**
 * Which PanCode owns this view, named by its machine whether the browser runs on it or reaches it
 * from another device. A view of a registered host also carries that host's own machine name.
 */
export function switcherLabel(current: string | null, viewHost: string | undefined): string {
	if (current === null) return entryLabel(viewHost);
	return viewHost && viewHost !== current ? `${current} · ${viewHost}` : current;
}

/** The command that puts this build on a host that refused for its version; null in every other state. */
export function attachInstallCommand(attachment: Pick<HostAttachment, "id" | "state">): string | null {
	return attachment.state === "version-mismatch" ? `pancode fleet hosts install ${attachment.id} --yes` : null;
}

/** Whether a list is still moving and worth re-reading on a short interval. */
export function attachmentsSettling(attachments: readonly HostAttachment[]): boolean {
	return attachments.some(
		(attachment) => attachment.state === "connecting" || (attachment.state === "failed" && attachment.retryAt !== null),
	);
}

/**
 * What an Open that is waiting on `pending` should do once the list answers: go there when it is
 * ready, stop waiting when it ended, keep waiting otherwise.
 */
export function pendingOutcome(
	attachments: readonly HostAttachment[],
	pending: { id: string; endpointKey: string } | null,
): { kind: "go"; destination: string } | { kind: "stop" } | { kind: "wait" } {
	if (pending === null) return { kind: "stop" };
	const row = attachments.find((attachment) => attachment.id === pending.id);
	if (!row || row.endpointKey !== pending.endpointKey) return { kind: "stop" };
	if (row.state === "ready") return { kind: "go", destination: hostDestination(pending) };
	if (row.state === "failed" || row.state === "version-mismatch" || row.state === "detached") return { kind: "stop" };
	return { kind: "wait" };
}

/** The button for a machine: what it says and whether it can be pressed now. */
export function openAction(state: HostAttachmentState, pending: boolean): { label: string; disabled: boolean } {
	if (pending || state === "connecting") return { label: "Connecting…", disabled: true };
	if (state === "ready") return { label: "Open", disabled: false };
	if (state === "failed" || state === "version-mismatch") return { label: "Try again", disabled: false };
	return { label: "Open", disabled: false };
}
