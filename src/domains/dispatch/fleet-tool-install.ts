// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FleetHostSettings } from "../../core/defaults.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { fleetHost } from "./fleet-hosts.js";
import { fleetConnectionHash } from "./fleet-preflight.js";
import { buildSshArgs } from "./transport.js";

/** Tools the remote PanCode client installs with its own `programs install`, including the optional runtime SDKs. */
export const FLEET_TOOLS = ["asciinema", "copilot-sdk", "claude-sdk"] as const;
export type FleetTool = (typeof FLEET_TOOLS)[number];

export function isFleetTool(value: string): value is FleetTool {
	return (FLEET_TOOLS as ReadonlyArray<string>).includes(value);
}

export interface FleetToolInstallPlan {
	host: FleetHostSettings;
	connectionHash: string;
	tool: FleetTool;
	command: string;
}

/** Explicit operator provisioning; ordinary dispatch never calls this path. */
export function prepareFleetToolInstall(id: string, tool: FleetTool): FleetToolInstallPlan {
	if (!isFleetTool(tool)) throw new Error(`remote program installation supports ${FLEET_TOOLS.join(", ")}`);
	const host = fleetHost(id);
	const entry = host.pancodeEntry ?? "pancode worker";
	if (!/\sworker\s*$/.test(entry))
		throw new Error("remote program installation requires a configured PanCode worker entry ending in worker");
	const cli = entry.replace(/\sworker\s*$/, "");
	return {
		host: structuredClone(host),
		connectionHash: fleetConnectionHash(host),
		tool,
		command: `set -e; umask 077; export TMPDIR="$HOME/.cache/pancode/tool-install-tmp"; mkdir -p "$TMPDIR"; ${cli} programs install ${tool} --json`,
	};
}

export function describeFleetToolInstall(plan: FleetToolInstallPlan): string {
	if (plan.tool !== "asciinema")
		return [
			`Install the remote PanCode client's pinned ${plan.tool === "copilot-sdk" ? "GitHub Copilot SDK" : "Claude SDK"} component on ${plan.host.id} (${plan.host.host}).`,
			"Remote PanCode must match this client's release; it installs the exact SDK version it pins with the host's npm.",
			"Uses the host user's PanCode data/components directory and private cache temporary directory; no sudo or services.",
			"Workers on this host that use the matching runtime need it; setup omits it.",
			plan.command,
		].join("\n");
	return [
		`Install the remote PanCode client's pinned asciinema on ${plan.host.id} (${plan.host.host}).`,
		"Remote PanCode must match this client's release; its registry verifies the upstream asset and document checksums.",
		"Uses the host user's PanCode data/tools directory and private cache temporary directory; no sudo or services.",
		"asciinema is a separate GPL-3.0-or-later program; upstream LICENSE, README and exact release source accompany the install.",
		"Native worker recording uses an orchestrator side-channel and does not require this program on the host.",
		plan.command,
	].join("\n");
}

export async function executeFleetToolInstall(plan: FleetToolInstallPlan): Promise<string> {
	const current = prepareFleetToolInstall(plan.host.id, plan.tool);
	if (current.connectionHash !== plan.connectionHash || current.command !== plan.command)
		throw new Error("host configuration changed since the program install preview; preview again");
	const versionCommand =
		current.host.pancodeVersionCommand ??
		`${(current.host.pancodeEntry ?? "pancode worker").replace(/\sworker\s*$/, "")} --version`;
	const version = await runCommandVector("ssh", buildSshArgs(current.host, versionCommand), { timeoutMs: 20_000 });
	if (
		version.exitCode !== 0 ||
		!version.stdout
			.split("\n")
			.some((line) => line.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/u)?.[0] === readPancodeVersion())
	)
		throw new Error("remote PanCode version must match this client before program provisioning");
	const result = await runCommandVector("ssh", buildSshArgs(current.host, current.command), {
		// An SDK component is an npm install of up to about 180 MB, which the remote client bounds at 10 minutes.
		timeoutMs: plan.tool === "asciinema" ? 300_000 : 11 * 60_000,
		maxOutputBytes: 128_000,
	});
	if (result.exitCode !== 0) {
		// `programs install --json` reports its own failure as JSON on stdout and leaves stderr empty.
		let reason = result.stderr.trim() || result.stdout.trim();
		try {
			const message = (JSON.parse(result.stdout) as { message?: unknown } | null)?.message;
			if (typeof message === "string") reason = message;
		} catch {
			// Not the install report: ssh or the shell failed first, and its own output is the reason.
		}
		throw new Error(`remote ${current.tool} installation failed: ${reason}`);
	}
	return result.stdout;
}
