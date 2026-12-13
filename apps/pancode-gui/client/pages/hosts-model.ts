// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Host, HostAdd, HostCandidate, HostMutation } from "../../contracts/hosts.js";
import type { Operation } from "../../contracts/operations.js";
import { terminalOperation } from "../api/operation-request-model.js";
import { matchesText } from "../design/text-match.js";

export type HostRequest = {
	readonly key: string;
	/** Null when sent with no workspace open: registration only, no readiness check. */
	readonly workspaceId: string | null;
	readonly body: HostMutation;
	readonly epoch: string | null;
	readonly operationId: string | null;
	readonly settled: boolean;
};

export function acceptHostRequest(current: HostRequest | null, key: string, operationId: string): HostRequest | null {
	return current?.key === key ? { ...current, operationId } : current;
}

/** Polling stops once the operation is over, or once a restart has made its id meaningless. */
export function pollsHostOperation(operation: Operation | undefined, epochChanged: boolean): boolean {
	return !epochChanged && !(operation !== undefined && terminalOperation(operation));
}

/** The tracked request's operation once it is over and not yet settled; null while there is nothing to settle. */
export function settlingHostOperation(
	request: HostRequest | null,
	operation: Operation | undefined,
	epochChanged: boolean,
): Operation | null {
	if (!request || request.settled || epochChanged || !operation || operation.id !== request.operationId) return null;
	return terminalOperation(operation) ? operation : null;
}

/** A settled request closes the add form; a successful add also clears the draft it sent. */
export function settleHostRequest<T extends { request: HostRequest | null; adding: boolean; draft: HostDraft }>(
	current: T,
	request: HostRequest,
	status: Operation["status"],
): T {
	if (current.request?.key !== request.key) return current;
	const add = request.body.action === "add";
	return {
		...current,
		request: { ...current.request, settled: true },
		adding: add ? false : current.adding,
		draft: status === "succeeded" && add ? emptyHostDraft : current.draft,
	};
}

/** The settings views a finished operation makes stale: a successful add or remove changes them, a check does not. */
export function hostSettingsInvalidations(request: HostRequest, status: Operation["status"]): readonly string[] {
	return status === "succeeded" && request.body.action !== "check"
		? ["settings-report", "settings-controls", "config-graph"]
		: [];
}

export type HostDraft = {
	id: string;
	host: string;
	user: string;
	port: string;
	maxWorkers: string;
	labels: string;
};
export const emptyHostDraft: HostDraft = {
	id: "",
	host: "",
	user: "",
	port: "",
	maxWorkers: "1",
	labels: "",
};

/** Prefill an add-host draft from a discovered computer, choosing an unused valid host ID. */
export function draftFromCandidate(candidate: HostCandidate, takenIds: ReadonlySet<string>): HostDraft {
	const base =
		candidate.name
			.replace(/[^a-z0-9_-]+/giu, "-")
			.replace(/^[-_]+/u, "")
			.slice(0, 58) || "worker";
	let id = base;
	for (let suffix = 2; id === "local" || takenIds.has(id); suffix++) id = `${base}-${suffix}`;
	return { ...emptyHostDraft, id, host: candidate.address };
}

/** One-line source and status summary for a discovered computer. */
export function candidateStatusLabel(candidate: HostCandidate): string {
	if (candidate.source === "ssh-config") return "SSH config";
	const os = candidate.os ?? "OS unknown";
	const state = candidate.online === true ? "online" : candidate.online === false ? "offline" : "status unknown";
	return `${os} · ${state}`;
}

export function hostDraft(draft: HostDraft): { machine: HostAdd; error?: never } | { error: string } {
	const id = draft.id.trim();
	const host = draft.host.trim();
	const user = draft.user.trim();
	const port = draft.port.trim();
	const workers = draft.maxWorkers.trim();
	const labels = [
		...new Set(
			draft.labels
				.split(",")
				.map((label) => label.trim())
				.filter(Boolean),
		),
	];
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) || id === "local")
		return { error: "Use a host ID of up to 64 letters, numbers, underscores or hyphens. “local” is reserved." };
	if (host.length > 253 || !/^[A-Za-z0-9:][A-Za-z0-9._:-]*$/.test(host))
		return { error: "Enter an SSH alias, hostname or address. Put the SSH user in its own field." };
	if (user && (user.length > 64 || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(user)))
		return { error: "Enter a valid SSH user name, or leave it blank to use SSH configuration." };
	if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535))
		return { error: "The SSH port must be a whole number from 1 to 65535." };
	if (!/^\d+$/.test(workers) || Number(workers) < 1 || Number(workers) > 1024)
		return { error: "Worker capacity must be a whole number from 1 to 1024." };
	if (labels.length > 32 || labels.some((label) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(label)))
		return { error: "Use up to 32 comma-separated labels containing letters, numbers, dots, underscores or hyphens." };
	return {
		machine: {
			id,
			host,
			maxWorkers: Number(workers),
			labels,
			...(user ? { user } : {}),
			...(port ? { port: Number(port) } : {}),
		},
	};
}

/** What the Hosts page reads one answer against: how long it has been held, and the project it is for. */
export type HostView = {
	/**
	 * Milliseconds since this browser received the inventory, measured on the browser's own clock at both
	 * ends. The server-offset clock is never mixed in, so skew between the two clocks cannot enter an age.
	 */
	readonly heldMs: number;
	/** The project readiness is for; null when no workspace is open. */
	readonly projectRoot: string | null;
};

/** A recorded check older than this no longer counts as readiness. */
const CHECK_LIFETIME_MS = 86_400_000;

/** The server's `ageMs` at answer time plus the time held since; null when the service could not date the check. */
function hostCheckAge(machine: Host, view: HostView): number | null {
	if (!machine.checkedAt || machine.ageMs === null) return null;
	return machine.ageMs + (Number.isFinite(view.heldMs) ? Math.max(0, view.heldMs) : 0);
}

export function hostAge(machine: Host, view: HostView): string {
	if (view.projectRoot === null) return "No project open";
	if (!machine.checkedAt) return "Never checked";
	const age = hostCheckAge(machine, view);
	if (age === null) return "Check time unavailable";
	const minutes = Math.floor(age / 60_000);
	if (minutes < 1) return "Less than a minute ago";
	if (minutes < 60) return `${minutes} min ago`;
	if (minutes < 1440) return `${Math.floor(minutes / 60)} hr ago`;
	return `${Math.floor(minutes / 1440)} days ago`;
}

type HostStatus = {
	readonly label: string;
	readonly tone: "success" | "warn" | "unverified";
	readonly group: "ready" | "attention" | "unchecked";
	/** What to do next for this project; null when nothing is needed. */
	readonly next: string | null;
};

/** Whether this host can run workers for the open project, by the saved evidence alone. */
export function hostStatus(machine: Host, view: HostView): HostStatus {
	if (view.projectRoot === null)
		return {
			label: "No project open",
			tone: "unverified",
			group: "unchecked",
			next: "Open a workspace to see whether this host can run its workers.",
		};
	if (machine.readiness === "ready for this project") {
		const age = hostCheckAge(machine, view);
		if (age !== null && age <= CHECK_LIFETIME_MS)
			return { label: "Ready for this project", tone: "success", group: "ready", next: null };
		const label = age === null ? "Check age unknown" : "Check expired";
		return { label, tone: "warn", group: "attention", next: "Test readiness again for this project." };
	}
	if (machine.readiness === "not checked")
		return {
			label: "Never checked for this project",
			tone: "unverified",
			group: "unchecked",
			next: "Test readiness to find out whether it can run this project's workers.",
		};
	// The service's own reason, then its setup preview, which lists what it would change without changing it.
	const preview = `Run pancode fleet hosts setup ${machine.id} to preview the fix, then test readiness again.`;
	return {
		label: machine.readiness === "offline" ? "Offline at last check" : "Not ready for this project",
		tone: "warn",
		group: "attention",
		next: machine.reason ? `${machine.reason} ${preview}` : preview,
	};
}

export function hostSummary(machines: readonly Host[], view: HostView) {
	return machines.reduce(
		(counts, machine) => {
			counts[hostStatus(machine, view).group]++;
			return counts;
		},
		{ ready: 0, attention: 0, unchecked: 0 },
	);
}

export const HOST_FILTERS = ["all", "ready", "attention", "unchecked"] as const;
export function filterHosts(
	machines: readonly Host[],
	query: string,
	filter: (typeof HOST_FILTERS)[number],
	view: HostView,
) {
	return machines
		.filter((machine) => {
			if (filter !== "all" && hostStatus(machine, view).group !== filter) return false;
			return matchesText(query, [machine.id, machine.host, machine.user, ...machine.labels]);
		})
		.sort((a, b) => a.id.localeCompare(b.id));
}

export const hostCheckLabels = [
	["reachable", "SSH reached"],
	["pancodePresent", "PanCode found"],
	["versionMatch", "Version matched"],
	["pathParity", "Project path found"],
	["stateDirWritable", "State writable"],
] as const;
