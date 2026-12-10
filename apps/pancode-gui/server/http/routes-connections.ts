// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Hono } from "hono";
import { routes } from "../../contracts/routes.js";
import type { ConnectionsService } from "../services/connections-cli.js";
import type { EventHub } from "../services/event-hub.js";
import type { SetupService } from "../services/setup.js";
import { idempotencyKey, register } from "./validate.js";

export function connectionsRoutes(app: Hono, hub: EventHub, connections: ConnectionsService, setup: SetupService) {
	register(app, hub, routes.setupStatus, ({ query }) => setup.status(query.workspace));
	register(app, hub, routes.setupStart, ({ body }, context) => setup.start(body, idempotencyKey(context)));
	register(app, hub, routes.setupState, ({ params }) => setup.snapshot(params.id));
	register(app, hub, routes.setupAnswer, ({ params, body }, context) =>
		setup.answer(params.id, body, idempotencyKey(context)),
	);
	register(app, hub, routes.setupCancel, ({ params }) => setup.cancel(params.id));
	register(app, hub, routes.connectionsList, ({ params }, context) =>
		connections.list(params.id, context.req.raw.signal),
	);
	register(app, hub, routes.routing, ({ params }, context) => connections.routing(params.id, context.req.raw.signal));
	register(app, hub, routes.setRoute, ({ params, body }, context) =>
		connections.setRoute(params.id, body, context.req.raw.signal),
	);
	// The user's own connections are readable and changeable before any workspace is open.
	register(app, hub, routes.userConnectionsList, (_input, context) => connections.list(null, context.req.raw.signal));
	register(app, hub, routes.userRouting, (_input, context) => connections.routing(null, context.req.raw.signal));
	register(app, hub, routes.userSetRoute, ({ body }, context) =>
		connections.setRoute(null, body, context.req.raw.signal),
	);
	const actions = [
		["probe", routes.connectionsProbe, routes.userConnectionsProbe],
		["use", routes.connectionsUse, routes.userConnectionsUse],
		["signout", routes.connectionsSignOut, routes.userConnectionsSignOut],
		["remove", routes.connectionsRemove, routes.userConnectionsRemove],
	] as const;
	for (const [action, scoped, user] of actions) {
		register(app, hub, scoped, async ({ params }, context) => ({
			operationId: await connections.mutate(params.id, params.connectionId, action, idempotencyKey(context)),
		}));
		register(app, hub, user, async ({ params }, context) => ({
			operationId: await connections.mutate(null, params.connectionId, action, idempotencyKey(context)),
		}));
	}
}
