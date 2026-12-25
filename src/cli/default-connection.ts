// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import type { PancodeSettings } from "../core/config.js";
import { readSettings } from "../core/config.js";
import { projectChosenConnectionUrl, projectConnectionKeyVariable } from "../core/project-connection-urls.js";
import { applyCallRoutes, mainRoute } from "../core/route-layers.js";
import { findBuiltinRuntimeBootMetadata } from "../core/runtimes/boot-manifest.js";
import { readSettingsDocument } from "../core/settings-document.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import { type RuntimeComponentId, runtimeComponentForRuntime } from "../domains/install/components.js";
import { inspectRuntimeComponent, type RuntimeComponentInspection } from "../domains/install/runtime-components.js";
import {
	describeMissing,
	type Missing,
	type SetupConnectionFacts,
	type SetupFacts,
	setupStatus,
} from "../domains/install/setup-status.js";
import { bootAuthStatus } from "../domains/providers/auth/boot-status.js";

/**
 * Why the configured chat connection cannot be used, in the operator's terms
 * rather than as one boolean.
 *
 * This stays a cheap credential-presence check. Only an unusable verdict
 * loads route discovery; a configured user never pays for local probes.
 */
type DefaultConnectionVerdict =
	| { kind: "usable" }
	| { kind: "no-connection" }
	| { kind: "no-model"; connectionId: string }
	| { kind: "ineligible-runtime"; connectionId: string; runtime: string }
	| {
			kind: "missing-component";
			connectionId: string;
			component: RuntimeComponentId;
			preparedPrefix?: string;
			broken?: string;
	  }
	| { kind: "missing-credential"; connectionId: string; store: string };

export type RuntimeComponentInspector = (id: RuntimeComponentId) => RuntimeComponentInspection;

/**
 * Whether a user has made a route choice in this home before the current launch.
 *
 * The file's existence cannot say so: the installer's post-install step,
 * `doctor --fix` and a non-TTY first boot all write the scaffold. A route choice
 * needs a connection, so the raw file is read for one; adopting a detected route
 * adds a connection, so a home that adopted once stays returning. Call this
 * before `initializePancodeHome()`, which writes the file.
 */
export function homeIsReturning(): boolean {
	const read = readSettingsDocument(join(resolvePancodeDirs().config, "settings.yaml"));
	if (read.kind !== "parsed") return false;
	const raw = read.document as { connections?: unknown } | null;
	if (!raw || typeof raw !== "object") return false;
	return Array.isArray(raw.connections) && raw.connections.length > 0;
}

/**
 * The facts `setupStatus` reads for the saved chat route, gathered cheaply: the runtime's metadata and
 * credential presence, never a probe. Only an unusable answer loads route discovery.
 */
function setupFactsFor(
	settings: Readonly<PancodeSettings>,
	inspectComponent: RuntimeComponentInspector = inspectRuntimeComponent,
): SetupFacts {
	const main = mainRoute(settings);
	const chat = { connection: main?.connection ?? null, model: main?.model ?? null };
	const connectionId = chat.connection;
	const connection = connectionId ? settings.connections.find((entry) => entry.id === connectionId) : undefined;
	if (!connection) return { chat };
	const runtime = findBuiltinRuntimeBootMetadata(connection.runtime);
	const facts: SetupConnectionFacts = {
		id: connection.id,
		runtime: connection.runtime,
		...(connection.url !== undefined ? { url: connection.url } : {}),
		...(connection.defaultModel !== undefined ? { defaultModel: connection.defaultModel } : {}),
		drivesChat: runtime?.kind === "http",
	};
	if (runtime?.kind !== "http") return { chat, connection: facts };
	const componentId = runtimeComponentForRuntime(connection.runtime);
	if (componentId !== null) {
		const inspected = inspectComponent(componentId);
		facts.component = {
			id: componentId,
			available: inspected.state === "installed",
			...(inspected.state === "missing" && inspected.preparedPrefix !== undefined
				? { preparedPrefix: inspected.preparedPrefix }
				: {}),
			...(inspected.state === "broken" ? { broken: inspected.error } : {}),
		};
	}
	const auth = bootAuthStatus(connection, runtime);
	const envVariable = connection.auth?.apiKeyEnvVar?.trim();
	if (auth.required) {
		const projectKeyNamed = runtime.auth !== "oauth" && projectConnectionKeyVariable(connection) !== null;
		const projectUrl = projectKeyNamed ? null : projectChosenConnectionUrl(connection, true);
		facts.credential = {
			available: auth.available,
			provider: auth.providerId,
			...(envVariable ? { envVariable } : {}),
			...(projectUrl !== null ? { projectUrl } : {}),
			...(auth.redeclared !== undefined ? { redeclared: auth.redeclared } : {}),
		};
	}
	return { chat, connection: facts };
}

export function classifyDefaultConnection(
	settings: Readonly<PancodeSettings> = readSettings(),
	inspectComponent: RuntimeComponentInspector = inspectRuntimeComponent,
): DefaultConnectionVerdict {
	const facts = setupFactsFor(settings, inspectComponent);
	const status = setupStatus(facts);
	if (status.stage === "choose") return { kind: "no-connection" };
	if (status.stage === "ready") return { kind: "usable" };
	const first = status.missing[0];
	switch (first?.kind) {
		case "runtime":
			return { kind: "ineligible-runtime", connectionId: first.connection, runtime: first.runtime };
		case "component":
			return {
				kind: "missing-component",
				connectionId: first.connection,
				component: first.component,
				...(first.preparedPrefix !== undefined ? { preparedPrefix: first.preparedPrefix } : {}),
				...(first.broken !== undefined ? { broken: first.broken } : {}),
			};
		case "model":
			return { kind: "no-model", connectionId: first.connection };
		default:
			return {
				kind: "missing-credential",
				connectionId: status.route.connection,
				store: facts.connection?.credential?.provider ?? status.route.connection,
			};
	}
}

/** The first thing the saved chat route lacks, for a verdict that is not usable and names a connection. */
export function firstMissing(
	settings: Readonly<PancodeSettings>,
	inspectComponent: RuntimeComponentInspector = inspectRuntimeComponent,
): Missing | null {
	const status = setupStatus(setupFactsFor(settings, inspectComponent));
	return status.stage === "needs" ? (status.missing[0] ?? null) : null;
}

/**
 * `firstMissing` with what the home's files already say about the route. A bare launch does not ask: the terminal it
 * opens reads the same list, and this would only load the providers domain earlier.
 */
export async function firstRecordedMissing(settings: Readonly<PancodeSettings>): Promise<Missing | null> {
	const facts = setupFactsFor(settings);
	const saved = settings.connections.find((entry) => entry.id === facts.connection?.id);
	if (facts.connection === undefined || saved === undefined) return null;
	const { recordedRouteFacts } = await import("../domains/providers/connection-check-record.js");
	const recorded = recordedRouteFacts(saved, facts.chat.model ?? saved.defaultModel);
	const status = setupStatus({ ...facts, connection: { ...facts.connection, ...recorded } });
	return status.stage === "needs" ? (status.missing[0] ?? null) : null;
}

/** The key or sign-in a saved connection still needs from this shell, or null when it has what it needs. */
export function credentialMissing(settings: Readonly<PancodeSettings>, connectionId: string): Missing | null {
	const status = setupStatus(setupFactsFor(applyCallRoutes(settings, { routes: { main: connectionId } })));
	if (status.stage !== "needs") return null;
	return status.missing.find((missing) => missing.kind === "credential" || missing.kind === "env") ?? null;
}

/** One sentence naming what is wrong, for the causes connection selection can fix. */
export function describeVerdict(verdict: DefaultConnectionVerdict): string {
	switch (verdict.kind) {
		case "no-connection":
			return "No model connection is configured.";
		case "ineligible-runtime":
			return describeMissing({ kind: "runtime", connection: verdict.connectionId, runtime: verdict.runtime }).sentence;
		case "missing-component":
			return describeMissing({
				kind: "component",
				connection: verdict.connectionId,
				component: verdict.component,
				...(verdict.preparedPrefix !== undefined ? { preparedPrefix: verdict.preparedPrefix } : {}),
				...(verdict.broken !== undefined ? { broken: verdict.broken } : {}),
			}).sentence;
		case "no-model":
			return describeMissing({ kind: "model", connection: verdict.connectionId }).sentence;
		default:
			return "No usable default connection is configured.";
	}
}

/**
 * The startup line for a saved chat route whose credential is missing.
 *
 * The route is the user's explicit choice, so startup keeps it and says what
 * is wrong with it. Discovery used to replace it for the session with the first
 * reachable connection, which could be the endpoint dedicated to background memory.
 * Only names are printed: the connection, its model, and where a credential is read.
 */
export function describeKeptChatRoute(
	settings: Readonly<PancodeSettings>,
	verdict: Extract<DefaultConnectionVerdict, { kind: "missing-credential" }>,
): string {
	const connection = settings.connections.find((entry) => entry.id === verdict.connectionId);
	const model = mainRoute(settings)?.model ?? connection?.defaultModel;
	const missing = firstMissing(settings) ?? {
		kind: "credential",
		connection: verdict.connectionId,
		provider: verdict.store,
	};
	return `Chat: ${verdict.connectionId}${model ? ` / ${model}` : ""} is unavailable. ${describeMissing(missing).sentence} Your saved chat route is kept.`;
}
