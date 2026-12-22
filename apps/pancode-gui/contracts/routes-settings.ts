// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { Empty, Id } from "./common.js";
import { CliConnections, RouteSetRequest, RoutesTable, Routing } from "./connections-cli.js";
import { Accepted } from "./operations.js";
import { defineRoute, get, operationParams, post } from "./route-schema.js";
import { routes as runtimeRoutes } from "./runtime-routes.js";
import { ConfigGraph, SettingsReport } from "./settings.js";
import { SettingsControls, SettingWrite, SettingWritten } from "./settings-controls.js";

const connectionParams = Type.Object({ connectionId: Id }, { additionalProperties: false });
/** Settings are the user layer alone until a workspace is named; then that project's layers apply too. */
const settingsScope = Type.Object({ workspace: Type.Optional(Id) }, { additionalProperties: false });
/** Connections, routing, settings and the config graph. */
export const settingsRoutes = {
	connectionsList: defineRoute({
		...get,
		params: operationParams,
		response: CliConnections,
		summary: "Configured connections through the canonical CLI",
		...runtimeRoutes.connectionsList,
	}),
	routing: defineRoute({
		...get,
		params: operationParams,
		response: Routing,
		summary: "Resolved model-role routes and cached model inventory",
		...runtimeRoutes.routing,
	}),
	setRoute: defineRoute({
		...post,
		status: 200,
		params: operationParams,
		body: RouteSetRequest,
		response: RoutesTable,
		summary: "Give one or several jobs a model, clear their pins, or write one route key, through ACP",
		...runtimeRoutes.setRoute,
	}),
	connectionsProbe: defineRoute({
		...post,
		params: Type.Object({ id: Id, connectionId: Id }, { additionalProperties: false }),
		response: Accepted,
		summary: "Probe configured connections and return this connection's status",
		...runtimeRoutes.connectionsProbe,
	}),
	connectionsUse: defineRoute({
		...post,
		params: Type.Object({ id: Id, connectionId: Id }, { additionalProperties: false }),
		response: Accepted,
		summary: "Use a connection for chat and fleet through the CLI",
		...runtimeRoutes.connectionsUse,
	}),
	connectionsRemove: defineRoute({
		...post,
		params: Type.Object({ id: Id, connectionId: Id }, { additionalProperties: false }),
		response: Accepted,
		summary: "Remove a configured connection through the CLI",
		...runtimeRoutes.connectionsRemove,
	}),
	connectionsSignOut: defineRoute({
		...post,
		params: Type.Object({ id: Id, connectionId: Id }, { additionalProperties: false }),
		response: Accepted,
		summary: "Remove the stored credential for a connection through the CLI",
		...runtimeRoutes.connectionsSignOut,
	}),
	userConnectionsList: defineRoute({
		...get,
		response: CliConnections,
		summary: "The user's configured connections with no workspace open",
		...runtimeRoutes.userConnectionsList,
	}),
	userRouting: defineRoute({
		...get,
		response: Routing,
		summary: "Resolved model-role routes and cached model inventory from the user layer alone",
		...runtimeRoutes.userRouting,
	}),
	userSetRoute: defineRoute({
		...post,
		status: 200,
		params: Empty,
		body: RouteSetRequest,
		response: RoutesTable,
		summary: "Set or clear one role route at user scope through ACP",
		...runtimeRoutes.userSetRoute,
	}),
	userConnectionsProbe: defineRoute({
		...post,
		params: connectionParams,
		response: Accepted,
		summary: "Probe a user-level connection with no workspace open",
		...runtimeRoutes.userConnectionsProbe,
	}),
	userConnectionsUse: defineRoute({
		...post,
		params: connectionParams,
		response: Accepted,
		summary: "Use a connection for chat and fleet with no workspace open",
		...runtimeRoutes.userConnectionsUse,
	}),
	userConnectionsRemove: defineRoute({
		...post,
		params: connectionParams,
		response: Accepted,
		summary: "Remove a user-level connection with no workspace open",
		...runtimeRoutes.userConnectionsRemove,
	}),
	userConnectionsSignOut: defineRoute({
		...post,
		params: connectionParams,
		response: Accepted,
		summary: "Remove the stored credential for a connection with no workspace open",
		...runtimeRoutes.userConnectionsSignOut,
	}),
	settingsReport: defineRoute({
		...get,
		params: Empty,
		query: settingsScope,
		response: SettingsReport,
		summary: "Effective settings and each leaf's origin layer; without a workspace, the user layer alone",
		...runtimeRoutes.settingsReport,
	}),
	settingsControls: defineRoute({
		...get,
		params: Empty,
		query: settingsScope,
		response: SettingsControls,
		summary:
			"The engine's setting controls with the app's write policy, timing and origin; without a workspace, the user layer alone",
		...runtimeRoutes.settingsControls,
	}),
	writeSetting: defineRoute({
		...post,
		status: 200,
		params: Empty,
		query: settingsScope,
		body: SettingWrite,
		response: SettingWritten,
		summary: "Write one allowlisted setting to the user layer through the engine's cross-field validation",
		...runtimeRoutes.writeSetting,
	}),
	configGraph: defineRoute({
		...get,
		params: operationParams,
		response: ConfigGraph,
		summary: "Read-only customization graph without secrets or hook argv",
		...runtimeRoutes.configGraph,
	}),
	userConfigGraph: defineRoute({
		...get,
		response: ConfigGraph,
		summary: "The same graph with no workspace open: the user layer and defaults, with no project layer",
		...runtimeRoutes.userConfigGraph,
	}),
};
