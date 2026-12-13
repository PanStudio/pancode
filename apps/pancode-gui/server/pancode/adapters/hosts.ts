// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { Value } from "typebox/value";
import { readSettings } from "../../../../../src/core/config.js";
import { readStrictLayeredSettings } from "../../../../../src/core/settings-layers.js";
import type { HostMutation } from "../../../contracts/hosts.js";
import { Host, HostCandidates, HostId } from "../../../contracts/hosts.js";
import { CliRunner } from "../../services/cli-runner.js";
import { fingerprint } from "../../services/operations.js";
import { AppProblem } from "../../services/problem.js";
import type { HostEndpoint } from "../../worker/protocol.js";

// Fleet-host imports are not an approved root seam. The fixed CLI commands call the
// same registry and preflight functions, in the worker's canonical project cwd.
const runner = new CliRunner();
export const closeHosts = () => runner.close();

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new AppProblem("unavailable", "PanCode returned an invalid machine record.");
	return value as Record<string, unknown>;
}

export async function readHosts(cwd: string): Promise<Host[]> {
	const raw = object(await runner.run({ kind: "hosts.list" }, cwd));
	if (!Array.isArray(raw.hosts) || raw.hosts.length > 10_000)
		throw new AppProblem("unavailable", "PanCode returned an invalid machine inventory.");
	return raw.hosts.map((entry) => {
		const item = object(entry);
		const host = object(item.host);
		const record = item.record === null ? null : object(item.record);
		const projected = Value.Clean(Host, {
			id: host.id,
			endpointKey: fingerprint(projectEndpoint(host)),
			host: host.host,
			user: host.user ?? null,
			port: host.port ?? null,
			maxWorkers: host.maxWorkers,
			labels: host.labels ?? [],
			enabled: null,
			readiness: item.readiness,
			reason: item.reason,
			checkedAt: item.checkedAt,
			ageMs: item.ageMs,
			checks: record?.checks ?? null,
			localVersion: record?.localVersion ?? null,
			remoteVersion: record?.remoteVersion ?? null,
			note: record?.note ?? null,
			project: record?.project ?? null,
		});
		if (!Value.Check(Host, projected))
			throw new AppProblem("unavailable", "PanCode returned an invalid machine projection.");
		return projected;
	});
}

export async function readCandidates(cwd: string): Promise<HostCandidates> {
	const raw = await runner.run({ kind: "hosts.discover" }, cwd);
	if (!Value.Check(HostCandidates, raw) || raw.candidates.length > 10_000)
		throw new AppProblem("unavailable", "PanCode returned an invalid machine discovery report.");
	return raw;
}

const nullableText = Type.Union([Type.String(), Type.Null()]);
const Endpoint = Type.Object(
	{
		id: HostId,
		host: Type.String({ minLength: 1 }),
		user: nullableText,
		port: Type.Union([Type.Integer({ minimum: 1, maximum: 65535 }), Type.Null()]),
		identityFile: nullableText,
		connectTimeoutSec: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
		pancodeEntry: nullableText,
	},
	{ additionalProperties: false },
);

/** Proxy authorization needs the configured endpoints, not a CLI process or a project readiness inspection. */
export function readHostEndpoints(cwd?: string): HostEndpoint[] {
	const project = cwd ? readStrictLayeredSettings(cwd) : null;
	const hosts = (project?.settings ?? readSettings()).fleet.hosts;
	if (
		hosts.length > 10_000 ||
		project?.issues.some(
			({ path, kind }) =>
				/^(?:\(root\)|fleet(?:$|\.hosts(?:$|\.|\[)))/u.test(path) || kind === "syntax" || kind === "unreadable",
		)
	)
		throw new AppProblem("unavailable", "Cannot verify the registered machine endpoints.");
	return hosts.map((host) => projectEndpoint({ ...host }));
}

function projectEndpoint(host: Record<string, unknown>): HostEndpoint {
	const endpoint = Value.Clean(Endpoint, {
		id: host.id,
		host: host.host,
		user: host.user ?? null,
		port: host.port ?? null,
		identityFile: host.identityFile ?? null,
		connectTimeoutSec: null,
		pancodeEntry: host.pancodeEntry ?? null,
	});
	if (!Value.Check(Endpoint, endpoint))
		throw new AppProblem("unavailable", "PanCode returned an invalid machine endpoint.");
	return endpoint;
}

export async function mutateHost(cwd: string, mutation: HostMutation) {
	try {
		if (mutation.action === "add") {
			await runner.run({ kind: "hosts.add", machine: mutation.host }, cwd);
			return { id: mutation.host.id, message: "Host registered. No SSH check was run." };
		}
		if (mutation.action === "remove") {
			await runner.run({ kind: "hosts.remove", id: mutation.id }, cwd);
			return { id: mutation.id, message: "Host removed from the registry. Remote files remain in place." };
		}
		const raw = object(await runner.run({ kind: "hosts.check", id: mutation.id }, cwd));
		if (raw.hostId !== mutation.id || typeof raw.ok !== "boolean")
			throw new AppProblem("operation_failed", "PanCode returned an invalid readiness result. Refresh recorded checks.");
		return {
			id: mutation.id,
			message: raw.ok
				? "Check recorded. Refresh the project inventory to see current eligibility."
				: "Check recorded: this host needs attention. Review its project evidence.",
		};
	} catch (error) {
		if (mutation.action === "remove" && error instanceof AppProblem && /exit code 2/.test(error.message))
			throw new AppProblem(
				"operation_failed",
				"PanCode refused removal. The host may be unknown, the standing default, or pinned by a fleet profile. Refresh the registry and clear any placement references in settings before retrying.",
			);
		throw error;
	}
}
