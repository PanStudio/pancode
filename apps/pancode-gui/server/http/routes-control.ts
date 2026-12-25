// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Context, Hono, MiddlewareHandler } from "hono";
import { routes } from "../../contracts/routes.js";
import type { AcpClient } from "../acp/client.js";
import type { EventHub } from "../services/event-hub.js";
import { AppProblem, decodeRequestPath } from "../services/problem.js";
import type { BoundHostGrant, SessionControls } from "../services/session-control.js";
import { requestClient } from "./auth.js";
import { register } from "./validate.js";

declare module "hono" {
	interface ContextVariableMap {
		/** Host-verified `{ linkId, grantId }` captured at this request's admission; never refreshed after awaits. */
		pancodeControlGrant?: BoundHostGrant;
		/** Admits a session write, which can claim the task. `register` calls it once the route and its input are valid. */
		pancodeAdmitWrite?: () => Promise<void>;
	}
}

export interface LiveOwnedChild {
	readonly client: AcpClient;
	readonly workspaceId: string;
}

const sessionPath = /^\/api\/sessions\/([^/]+)(?:\/(.*))?$/;
const permissionPath = /^permissions\/[^/]+$/;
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

/** Validates an opaque non-empty host grant identifier (no numeric coercion). */
function parseGrantHeader(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	if (!/^[\x21-\x7e]{1,128}$/u.test(raw)) {
		throw new AppProblem("validation", "X-Pancode-Grant-Id must be an opaque non-empty grant identifier.");
	}
	return raw;
}

/** Returns the exact `{ linkId, grantId }` captured by `controlGuard` for this request, if any. */
export function requestControlGrant(context: Context): BoundHostGrant | undefined {
	return context.get("pancodeControlGrant");
}

/**
 * Enforces host-adjudicated control for mutating owned-session requests before forwarding.
 * Bound to authenticated client, workspace, session, live child, bound host link, and exact opaque grantId.
 */
export function controlGuard(
	controls: SessionControls,
	resolveOwned: (sessionId: string) => LiveOwnedChild | null,
): MiddlewareHandler {
	return async (context, next) => {
		const method = context.req.method;
		if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
		const match = sessionPath.exec(context.req.path);
		const rawSessionId = match?.[1];
		if (!rawSessionId || rawSessionId === "overview") return next();
		const rest = match?.[2] ?? "";
		if (viewerPaths.some((path) => path.test(rest))) return next();
		context.set("pancodeAdmitWrite", async () => {
			const sessionId = decodeRequestPath(rawSessionId);
			const owned = resolveOwned(sessionId);
			// A runtime that does not offer host control has no holder to check against; the session takes the request.
			if (!owned?.client.capabilities.control) return;
			const capturedGrantId = parseGrantHeader(context.req.header("x-pancode-grant-id"));
			const grant = await controls.admitOwned(
				sessionId,
				owned.workspaceId,
				requestClient(context).clientId,
				owned.client,
				capturedGrantId,
				{ requireApprove: permissionPath.test(rest) },
			);
			context.set("pancodeControlGrant", grant);
		});
		return next();
	};
}

/** `workspaceIdFor` throws not_found for a session this server does not hold, so no id from a path is held blindly. */
export function controlRoutes(
	app: Hono,
	hub: EventHub,
	controls: SessionControls,
	workspaceIdFor: (id: string) => string,
	resolveOwned: (id: string) => LiveOwnedChild | null,
) {
	register(app, hub, routes.sessionControl, ({ params }, context) => {
		const workspaceId = workspaceIdFor(params.id);
		const owned = resolveOwned(params.id);
		return controls.viewOwned(params.id, workspaceId, requestClient(context).clientId, owned?.client ?? null);
	});
	register(app, hub, routes.transferSessionControl, ({ params, body }, context) => {
		const workspaceId = workspaceIdFor(params.id);
		const owned = resolveOwned(params.id);
		const headerGrantId = parseGrantHeader(context.req.header("x-pancode-grant-id"));
		return controls.transferOwned(
			params.id,
			workspaceId,
			requestClient(context).clientId,
			owned?.client ?? null,
			body,
			headerGrantId,
		);
	});
}
