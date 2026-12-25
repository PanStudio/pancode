// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../../../../../src/core/config.js";
import { projectChosenConnectionUrl } from "../../../../../src/core/project-connection-urls.js";
import { mainRoute } from "../../../../../src/core/route-layers.js";
import { readLayeredSettings } from "../../../../../src/core/settings-layers.js";
import { describeMissing, setupStatus } from "../../../../../src/domains/install/setup-status.js";
import {
	connectionRequiresAuth,
	openAuthStorage,
	resolveAuthConnection,
} from "../../../../../src/domains/providers/auth/index.js";
import { recordedRouteFacts } from "../../../../../src/domains/providers/index.js";
import { getRuntimeRegistry } from "../../../../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../../../../src/domains/providers/runtimes/builtins.js";
import type { SetupStatus } from "../../../contracts/setup.js";

/**
 * Saved routing and credential presence only; never probes, refreshes OAuth, or generates. With a
 * project directory the answer uses that project's effective settings, the same layers a task started
 * there runs with; without one it is the user settings alone, which is what first-run setup asks.
 * The stage and the fix sentence come from the setup status every terminal surface reads.
 */
export function readSetupStatus(cwd?: string): SetupStatus {
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const settings = cwd ? readLayeredSettings(cwd).settings : readSettings();
	const main = mainRoute(settings);
	const connection = settings.connections.find((entry) => entry.id === main?.connection);
	const runtime = connection ? registry.get(connection.runtime) : undefined;
	const authConnection = connection && runtime ? resolveAuthConnection(connection, runtime) : undefined;
	const envVariable = connection?.auth?.apiKeyEnvVar?.trim();
	const projectUrl = connection ? projectChosenConnectionUrl(connection, true) : null;
	const status = setupStatus({
		chat: { connection: main?.connection ?? null, model: main?.model ?? null },
		...(connection && runtime?.kind === "http" && authConnection
			? {
					connection: {
						id: connection.id,
						runtime: connection.runtime,
						...(connection.url !== undefined ? { url: connection.url } : {}),
						...(connection.defaultModel !== undefined ? { defaultModel: connection.defaultModel } : {}),
						drivesChat: true,
						...(connectionRequiresAuth(connection, runtime)
							? {
									credential: {
										available: openAuthStorage().statusForConnection(authConnection, { includeFallback: false }).available,
										provider: authConnection.providerId,
										...(envVariable ? { envVariable } : {}),
										...(projectUrl !== null ? { projectUrl } : {}),
									},
								}
							: {}),
						...recordedRouteFacts(connection, main?.model ?? connection.defaultModel),
					},
				}
			: {}),
	});
	if (status.stage === "choose")
		return {
			state: "unconfigured",
			connectionId: null,
			model: null,
			message: "Connect a model to start your first conversation.",
		};
	const model = status.route.model ?? null;
	// A task started here runs with these settings, so its thinking level is read from the same layers as its model.
	const thinkingLevel = main?.thinkingLevel ?? "off";
	const first =
		status.stage === "needs"
			? status.missing.find((item) => item.kind === "credential" || item.kind === "env")
			: undefined;
	if (first !== undefined)
		return {
			state: "needs-credentials",
			connectionId: status.route.connection,
			model,
			thinkingLevel,
			message: describeMissing(first).sentence,
		};
	const gap = status.stage === "needs" ? status.missing[0] : undefined;
	return {
		state: model ? "ready" : "needs-model",
		connectionId: status.route.connection,
		model,
		thinkingLevel,
		// The files behind these facts can be a day old, so the gap is said and a task may still start.
		message: !model ? "Choose a model for your saved connection." : gap ? describeMissing(gap).sentence : "",
		...(gap?.kind === "untested" ? { untested: true as const } : {}),
	};
}
