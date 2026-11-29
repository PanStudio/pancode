// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { readSettings } from "../../../core/config.js";
import { readLayeredSettings } from "../../../core/settings-layers.js";
import type { RuntimeDescriptor } from "../../providers/types/runtime-descriptor.js";
import type { DoctorFinding } from "../doctor.js";
import type { DoctorProbeObservation } from "./connections.js";

/**
 * Where each System One site is bound, which bindings cannot resolve, and what
 * the decision dataset holds. System One is experimental and off by default, so
 * an install with nothing bound gets one row saying so. Built from settings and
 * the connection rows above: doctor never asks a decision, so a failing site
 * here is a broken binding or an unverified connection.
 */
export async function systemOneFindings(
	runtimes: { get(id: string): RuntimeDescriptor | null },
	connections: ReadonlyArray<DoctorFinding>,
	observations: ReadonlyMap<string, DoctorProbeObservation | null>,
): Promise<DoctorFinding[]> {
	// A session binds from the layered settings, so a choice a trusted project file makes is live there and must not
	// read as off here. An untrusted project layer contributes nothing, exactly as in a session.
	const layered = readLayeredSettings(process.cwd()).settings;
	const { effectiveSystemOne, resolveChoice, routeNames } = await import("../../system-one/selection.js");
	const settings = effectiveSystemOne(layered);
	const profiles = await import("../../system-one/profiles.js");
	const name = "system one (experimental)";
	const routes = routeNames(layered.systemOne.use);
	if (routes.length === 0) return [{ ok: true, level: "info", name, detail: "off" }];
	const findings: DoctorFinding[] = [];
	for (const route of routes) {
		const resolved = resolveChoice(layered, route);
		if (resolved.kind !== "engine") {
			const problem = resolved.kind === "unavailable" ? resolved.problem : `'${route}' is not a route`;
			findings.push({ ok: true, level: "warn", name, detail: `${problem}; consult cannot use ${route}` });
			continue;
		}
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
		findings.push(...(await systemOneEngineFindings(settings, [resolved.name], runtimes, observations, profiles)));
	}
	return findings;
}

/**
 * One row per bound `systemone` engine: its profile, the window a request may
 * fill, and whether its server answered the passive check, with the round trip.
 * The round trip is the metadata request (`/models` or `/health`), never a
 * decision, so doctor puts no work on the accelerator the engine runs on. An
 * engine that does not answer leaves consult with no answer.
 */
async function systemOneEngineFindings(
	settings: Readonly<ReturnType<typeof readSettings>>,
	names: ReadonlyArray<string>,
	runtimes: { get(id: string): RuntimeDescriptor | null },
	observations: ReadonlyMap<string, DoctorProbeObservation | null>,
	profiles: typeof import("../../system-one/profiles.js"),
): Promise<DoctorFinding[]> {
	const { engineWindow, profileFor } = profiles;
	const rows: DoctorFinding[] = [];
	for (const name of names) {
		const engine = Object.hasOwn(settings.systemOne.engines, name) ? settings.systemOne.engines[name] : undefined;
		if (engine === undefined || engine.kind !== "systemone") continue;
		const connection = settings.connections.find((entry) => entry.id === engine.connection);
		const runtime = connection === undefined ? null : runtimes.get(connection.runtime);
		if (connection === undefined || runtime === null || runtime.decide === undefined) continue;
		const profile = profileFor(engine.profile);
		const declared = connection.capabilities?.contextWindow;
		const window = engineWindow(profile, declared ?? runtime.defaultCapabilities.contextWindow);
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
			rows.push({
				ok: true,
				level: "info",
				name: rowName,
				detail: `${head}; ${where} has no passive check, so reachability is not known until consult asks`,
			});
			continue;
		}
		if (!observation.probe.ok) {
			rows.push({
				ok: true,
				level: "warn",
				name: rowName,
				detail: `${head}; ${where} did not answer: ${observation.probe.error ?? "no reply"}; consult gets no answer from it; ${confirm}`,
			});
			continue;
		}
		const latency = observation.probe.latencyMs;
		const serving = observation.advertised.length > 0 ? `; serving ${observation.advertised.join(", ")}` : "";
		rows.push({
			ok: true,
			// Not a pass: a pin the runtime knows skips the `/models` check, and a retired one still answers 400 to every decision.
			level: "info",
			name: rowName,
			// `/models` lists names a server is willing to serve, and a hosted one lists moving aliases, so
			// this proves the endpoint answers and never which build would answer a decision.
			detail: `${head}; ${where} answered${latency === undefined ? "" : `, round trip ${latency} ms`}${serving}; passive check, no decision asked, so the requested build is not verified; ${confirm}`,
		});
	}
	return rows;
}
