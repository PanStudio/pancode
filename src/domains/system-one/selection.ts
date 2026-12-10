// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one setting that opts in to System One.
 *
 * `systemOne.use` is an ordered route list, written as one name or a list: `jev`,
 * `memory`, `main`, a declared engine or a connection. Unset and `off` send nothing, and
 * a route the operator did not name is never used. `pancode run --systemone` sets
 * the same list for one run. Nothing here constructs an engine, reads a credential
 * or sends a request.
 */

import type { PancodeSettings } from "../../core/config.js";
import type { SystemOneUse } from "../../core/defaults.js";
import { mainRoute, routeOf, targetWithDefaultModel } from "../../core/route-layers.js";
import { BUILTIN_RUNTIME_BOOT_MANIFEST, findBuiltinRuntimeBootMetadata } from "../../core/runtimes/boot-manifest.js";
import { getRuntimeRegistry } from "../providers/registry.js";

const SYSTEM_ONE_OFF = "off";

type EngineSettings = PancodeSettings["systemOne"]["engines"][string];

export type ChoiceResolution =
	| { readonly kind: "off" }
	| { readonly kind: "none" }
	| {
			readonly kind: "engine";
			readonly name: string;
			readonly engine: EngineSettings;
			/** A connection the choice brings with it: a hosted decision service needs only its key, not a `connections` entry. */
			readonly impliedConnection?: PancodeSettings["connections"][number];
	  }
	| { readonly kind: "unavailable"; readonly name: string; readonly problem: string };

/** The named routes in order. `off` anywhere in the list turns everything off. */
export function routeNames(use: SystemOneUse | undefined): ReadonlyArray<string> {
	if (use === null || use === undefined) return [];
	const names = typeof use === "string" ? [use] : use;
	return names.includes(SYSTEM_ONE_OFF) ? [] : [...new Set(names)];
}

/** A list as a flag or a CLI argument writes it: `jev,main`. One name stays one name. */
export function parseRouteList(text: string): string | string[] {
	const names = text
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	return names.length === 1 ? (names[0] as string) : names;
}

/**
 * The runtime that claims `name` as its route. Read from the registered descriptors and the boot manifest
 * (a process with no hydrated providers still has to resolve it), which a test keeps equal to the descriptors.
 */
function aliasedRuntime(name: string) {
	const claims = (runtime: { readonly decisionAlias?: { readonly name: string } }): boolean =>
		runtime.decisionAlias?.name === name;
	return getRuntimeRegistry().list().find(claims) ?? BUILTIN_RUNTIME_BOOT_MANIFEST.find(claims) ?? null;
}

/** Whether a runtime answers typed decisions. A boot entry says what its descriptor implements. */
function runtimeDecides(id: string): boolean {
	const registered = getRuntimeRegistry().get(id);
	return registered !== null ? registered.decide !== undefined : findBuiltinRuntimeBootMetadata(id)?.decides === true;
}

/** What `name` means under these settings. A choice that cannot run says why, and nothing borrows another route. */
export function resolveChoice(settings: Readonly<PancodeSettings>, name: string | null | undefined): ChoiceResolution {
	if (name === null || name === undefined) return { kind: "none" };
	if (name === SYSTEM_ONE_OFF) return { kind: "off" };
	const declared = Object.hasOwn(settings.systemOne.engines, name) ? settings.systemOne.engines[name] : undefined;
	if (declared !== undefined) return { kind: "engine", name, engine: declared };
	const aliased = aliasedRuntime(name);
	if (aliased?.decisionAlias !== undefined) {
		const { defaultModel, profile } = aliased.decisionAlias;
		const connection = settings.connections.find((entry) => entry.runtime === aliased.id);
		const engine: EngineSettings = {
			kind: "systemone",
			connection: connection?.id ?? name,
			model: connection?.defaultModel ?? defaultModel,
			profile,
		};
		return connection !== undefined
			? { kind: "engine", name, engine }
			: { kind: "engine", name, engine, impliedConnection: { id: name, runtime: aliased.id } };
	}
	if (name === "main") {
		const main = mainRoute(settings);
		if (!main) return { kind: "unavailable", name, problem: "no chat route is configured" };
		return {
			kind: "engine",
			name,
			engine: { kind: "llm", connection: main.connection, ...(main.model ? { model: main.model } : {}) },
		};
	}
	if (name === "memory") {
		const first = routeOf(settings, "memory").targets[0];
		const target = first ? targetWithDefaultModel(settings, first) : null;
		if (!target?.model) {
			return {
				kind: "unavailable",
				name,
				problem: "the memory route names no connection and model, and memory never falls back to the chat route",
			};
		}
		return { kind: "engine", name, engine: { kind: "llm", connection: target.connection, model: target.model } };
	}
	const connection = settings.connections.find((entry) => entry.id === name);
	if (connection === undefined) {
		return { kind: "unavailable", name, problem: `'${name}' is not a known route, engine or connection` };
	}
	return {
		kind: "engine",
		name,
		engine: runtimeDecides(connection.runtime)
			? { kind: "systemone", connection: name }
			: { kind: "llm", connection: name },
	};
}

/** The settings System One resolves from: each named route expanded into an engine and any connection it brings. */
export function effectiveSystemOne(
	settings: Readonly<PancodeSettings>,
	use: SystemOneUse | undefined = settings.systemOne.use,
): Readonly<PancodeSettings> {
	const engines = { ...settings.systemOne.engines };
	const connections = [...settings.connections];
	for (const name of routeNames(use)) {
		const resolved = resolveChoice(settings, name);
		if (resolved.kind !== "engine") continue;
		engines[resolved.name] = resolved.engine;
		if (resolved.impliedConnection !== undefined) connections.push(resolved.impliedConnection);
	}
	return { ...settings, connections: connections, systemOne: { ...settings.systemOne, engines } };
}
