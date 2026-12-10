// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readLayeredSettings } from "../../../core/settings-layers.js";
import type { RuntimeDescriptor } from "../../providers/types/runtime-descriptor.js";
import type { ResolvedDecideEngine } from "../../system-one/selection.js";
import type { DoctorFinding } from "../doctor.js";
import type { DoctorProbeObservation } from "./connections.js";

/** Report System One `decide` role bindings and passive server checks; never asks a decision. */
export async function systemOneFindings(
	runtimes: { get(id: string): RuntimeDescriptor | null },
	connections: ReadonlyArray<DoctorFinding>,
	observations: ReadonlyMap<string, DoctorProbeObservation | null>,
): Promise<DoctorFinding[]> {
	// Read layered settings so a trusted project file's bindings match what a session sees.
	const layered = readLayeredSettings(process.cwd()).settings;
	const { resolveDecideRoutes } = await import("../../system-one/selection.js");
	const profiles = await import("../../system-one/profiles.js");
	const name = "system one (experimental)";
	const { resolution, engines } = resolveDecideRoutes(layered, { getRuntime: (id) => runtimes.get(id) }, "decide", {
		announce: false,
	});
	if (resolution.status === "off") return [{ ok: true, level: "info", name, detail: "off" }];
	if (resolution.status === "unrouted" || engines.length === 0) {
		return [{ ok: true, level: "info", name, detail: resolution.explanation[0] ?? "unrouted" }];
	}
	const findings: DoctorFinding[] = [];
	for (const resolved of engines) {
		const { engine } = resolved;
		const connection = connections.find((finding) => finding.name === `connection ${engine.connection}`);
		const unverified = connection === undefined || !connection.ok || connection.level === "warn";
		findings.push({
			ok: true,
			...(unverified ? { level: "warn" as const } : {}),
			name,
			detail:
				`${resolved.name} (${engine.kind}) → ${engine.connection}/${engine.model ?? "connection default"}` +
				(unverified ? `; connection ${engine.connection} is not verified, so consult may give no answer` : ""),
		});
		const row = await systemOneEngineFinding(resolved, runtimes, observations, profiles);
		if (row !== null) findings.push(row);
	}
	return findings;
}

/** Passive metadata check row for one bound `systemone` engine (never asks a decision). */
async function systemOneEngineFinding(
	resolved: ResolvedDecideEngine,
	runtimes: { get(id: string): RuntimeDescriptor | null },
	observations: ReadonlyMap<string, DoctorProbeObservation | null>,
	profiles: typeof import("../../system-one/profiles.js"),
): Promise<DoctorFinding | null> {
	const { name, engine, connection } = resolved;
	if (engine.kind !== "systemone") return null;
	const runtime = runtimes.get(connection.runtime);
	if (runtime === null || runtime.decide === undefined) return null;
	const profile = profiles.profileFor(engine.profile);
	const declared = connection.capabilities?.contextWindow;
	const window = profiles.engineWindow(profile, declared ?? runtime.defaultCapabilities.contextWindow);
	const source =
		declared === undefined
			? `the ${runtime.id} runtime default; set capabilities.contextWindow on connection ${connection.id}`
			: window !== declared
				? `connection ${connection.id} declares ${declared}, profile ceiling ${profile.windowCeiling}`
				: `declared on connection ${connection.id}`;
	const counting =
		profile.tokenizer === undefined
			? ""
			: (await profile.tokenizer.cached())
				? `; options counted with ${profile.tokenizer.label}`
				: `; options byte-bounded until ${profile.tokenizer.label} is cached on first use`;
	const head = `profile ${profile.id}; window ${window === null ? "unbounded" : `${window} tokens`} (${source})${counting}`;
	const where = connection.url ?? `${runtime.displayName} endpoint`;
	const observation = observations.get(connection.id);
	const rowName = `system one (experimental) engine ${name}`;
	const confirm = `\`pancode systemone check ${name} --live\` asks one decision`;
	if (observation === undefined || observation === null) {
		return {
			ok: true,
			level: "info",
			name: rowName,
			detail: `${head}; ${where} has no passive check, so reachability is not known until consult asks`,
		};
	}
	if (!observation.probe.ok) {
		return {
			ok: true,
			level: "warn",
			name: rowName,
			detail: `${head}; ${where} did not answer: ${observation.probe.error ?? "no reply"}; consult gets no answer from it; ${confirm}`,
		};
	}
	const latency = observation.probe.latencyMs;
	const serving = observation.advertised.length > 0 ? `; serving ${observation.advertised.join(", ")}` : "";
	return {
		ok: true,
		// Not a pass: `/models` proves reachability, not which build or pin answers a decision.
		level: "info",
		name: rowName,
		detail: `${head}; ${where} answered${latency === undefined ? "" : `, round trip ${latency} ms`}${serving}; passive check, no decision asked, so the requested build is not verified; ${confirm}`,
	};
}
