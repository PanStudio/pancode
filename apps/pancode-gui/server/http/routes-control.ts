// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Hono, MiddlewareHandler } from "hono";
import { routes } from "../../contracts/routes.js";
import type { EventHub } from "../services/event-hub.js";
import { AppProblem, decodeRequestPath } from "../services/problem.js";
import type { SessionControls } from "../services/session-control.js";
import { requestClient } from "./auth.js";
import { problemResponse } from "./problem.js";
import { register } from "./validate.js";

const sessionPath = /^\/api\/sessions\/([^/]+)(?:\/(.*))?$/;
/**
 * Requests a viewer may still make. A sighting, an artifact page, a board view, a fleet preview and a connection
 * probe read without changing the session; load and control enforce control rules themselves.
 */
const viewerPaths = [
	/^view$/,
	/^artifacts\/read$/,
	/^board\/views\/load$/,
	/^fleet\/preview$/,
	/^collectives\/deltas$/,
	/^connections\/[^/]+\/probe$/,
	/^load$/,
	/^control$/,
];

function parseGrantHeader(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	if (!/^[1-9][0-9]{0,12}$/u.test(raw)) {
		throw new AppProblem("validation", "X-Pancode-Grant-Id must be a positive integer.");
	}
	return Number(raw);
}

/**
 * Checks host-projected control for mutating session requests before forwarding.
 * Bound to authenticated client, workspace, session, and optional grant revision (never upgrades a stale grant).
 */
export function controlGuard(
	controls: SessionControls,
	workspaceOf?: (sessionId: string) => string | undefined,
): MiddlewareHandler {
	return async (context, next) => {
		const method = context.req.method;
		if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
		const match = sessionPath.exec(context.req.path);
		const rawSessionId = match?.[1];
		if (!rawSessionId || rawSessionId === "overview") return next();
		const rest = match?.[2] ?? "";
		if (viewerPaths.some((path) => path.test(rest))) return next();
		try {
			const sessionId = decodeRequestPath(rawSessionId);
			const expectedGrantId = parseGrantHeader(context.req.header("x-pancode-grant-id"));
			if (workspaceOf) {
				const workspaceId = workspaceOf(sessionId);
				if (workspaceId === undefined && !controls.hasProjection(sessionId)) return next();
				controls.admit(sessionId, requestClient(context).clientId, workspaceId, expectedGrantId);
			} else {
				controls.admit(sessionId, requestClient(context).clientId, undefined, expectedGrantId);
			}
		} catch (error) {
			return problemResponse(error, context);
		}
		return next();
	};
}

/** `live` throws not_found for a session this server does not hold, so no id from a path is held blindly. */
export function controlRoutes(
	app: Hono,
	hub: EventHub,
	controls: SessionControls,
	live: (id: string) => { workspaceId: string },
) {
	register(app, hub, routes.sessionControl, ({ params }, context) => {
		const session = live(params.id);
		return controls.view(params.id, requestClient(context).clientId, session.workspaceId);
	});
	register(app, hub, routes.transferSessionControl, ({ params, body }, context) => {
		const session = live(params.id);
		const expectedGrantId = parseGrantHeader(context.req.header("x-pancode-grant-id"));
		return controls.transfer(params.id, requestClient(context).clientId, session.workspaceId, body, expectedGrantId);
	});
}
