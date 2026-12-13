// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Value } from "typebox/value";
import type { HostMutation } from "../../contracts/hosts.js";
import { HostCandidates, Hosts } from "../../contracts/hosts.js";
import type { WorkerHost } from "../worker/host.js";
import type { OperationRegistry } from "./operations.js";
import { fingerprint } from "./operations.js";
import { AppProblem } from "./problem.js";
import type { WorkspaceService } from "./workspaces.js";

/** What a registry change tells the attach supervisor. */
export interface AttachmentRegistryListener {
	forget(id: string): void;
}

export class HostsService {
	constructor(
		private readonly reads: WorkerHost,
		private readonly ops: WorkerHost,
		private readonly workspaces: WorkspaceService,
		private readonly operations: OperationRegistry,
		private readonly attachments?: AttachmentRegistryListener,
	) {}

	async list(workspaceId: string | null): Promise<Hosts> {
		const workspace = workspaceId === null ? null : await this.workspaces.get(workspaceId);
		const cwd = workspace?.path ?? (await this.workspaces.installationPath());
		const machines = await this.reads.call("hosts.list", { cwd }, { deadlineMs: 65_000 });
		const result = {
			workspaceId,
			projectRoot: workspace?.path ?? null,
			observedAt: new Date().toISOString(),
			// Readiness is recorded per project; with none open no record applies.
			hosts:
				workspace === null
					? machines.map((machine) => ({
							...machine,
							readiness: "not checked" as const,
							reason: null,
							checkedAt: null,
							ageMs: null,
							checks: null,
							localVersion: null,
							remoteVersion: null,
							note: null,
							project: null,
						}))
					: machines,
		};
		if (!Value.Check(Hosts, result)) throw new AppProblem("unavailable", "Invalid host inventory.");
		return result;
	}

	async candidates(): Promise<HostCandidates> {
		const cwd = await this.workspaces.installationPath();
		const result = await this.reads.call("hosts.candidates", { cwd }, { deadlineMs: 20_000 });
		if (!Value.Check(HostCandidates, result)) throw new AppProblem("unavailable", "Invalid machine discovery report.");
		return result;
	}

	async checkOpen(workspaceId: string, id: string, expectedKey: string) {
		const { path: cwd } = await this.workspaces.get(workspaceId);
		const endpoints = await this.reads.call("hosts.endpoints", { cwd });
		const endpoint = endpoints.find((row) => row.id === id);
		if (!endpoint || fingerprint(endpoint) !== expectedKey)
			throw new AppProblem(
				"conflict",
				"The project's SSH destination disagrees with the displayed registration. Refresh Hosts.",
			);
	}

	async mutate(workspaceId: string | null, mutation: HostMutation, key: string) {
		if (workspaceId === null && mutation.action === "check")
			throw new AppProblem("validation", "Readiness is checked for one project. Open a workspace to check this host.");
		const workspace = workspaceId === null ? null : await this.workspaces.get(workspaceId);
		const cwd = workspace?.path ?? (await this.workspaces.installationPath());
		return this.operations.create({
			kind: `hosts.${mutation.action}`,
			scope: workspaceId ?? "installation",
			key,
			fingerprint: fingerprint({ workspaceId, mutation }),
			run: async (progress) => {
				progress(
					mutation.action === "check"
						? `Checking and recording SSH readiness for ${cwd}.`
						: "Updating the user fleet-host registry.",
				);
				const result = await this.ops.call("hosts.mutate", { cwd, mutation }, { progress });
				// Registration can bind an existing id to another endpoint.
				if (mutation.action !== "check") this.attachments?.forget(result.id);
				return result;
			},
		});
	}
}
