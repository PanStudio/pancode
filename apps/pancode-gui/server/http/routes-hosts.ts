// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import type { Hono } from "hono";
import type { HostAttachment, HostAttachmentState } from "../../contracts/hosts.js";
import { routes } from "../../contracts/routes.js";
import { clientCredential, dropClientCredential, type LaunchIdentity, proxyRequest } from "../local-server.js";
import type { EventHub } from "../services/event-hub.js";
import type { HostsService } from "../services/hosts.js";
import { AppProblem, decodeRequestPath } from "../services/problem.js";
import { requestClient } from "./auth.js";
import { idempotencyKey, register } from "./validate.js";

/** Where a host's GUI answers, once it does: the forward's local port, and the port the host listens on. */
export type HostRoute =
	| { kind: "ready"; port: number; remotePort: number; token: LaunchIdentity }
	| { kind: "pending"; state: Exclude<HostAttachmentState, "ready"> };

/** What the attach routes and the proxy need from the per-machine supervisor. */
export interface HostAttachmentsApi {
	/** Reconciles live routes against registered endpoints before returning their current states. */
	list(): Promise<HostAttachment[]>;
	attach(id: string, expectedKey: string): Promise<HostAttachment>;
	/** Null for a host this app has not attached; pending while it is not ready. */
	route(id: string, expected: string | null): HostRoute | null;
	/** Stop and drop the attachment of a host removed from the registry. */
	forget(id: string): void;
}

/** The browser's own credentials and hop-by-hop headers stop here; the proxy sets the remote's own. */
const UNFORWARDED_REQUEST_HEADERS = new Set([
	"authorization",
	"cookie",
	"host",
	"origin",
	"connection",
	"keep-alive",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);
// The host names its own client for this hop; the browser is told the id this app knows it by.
const UNFORWARDED_RESPONSE_HEADERS = new Set([
	"connection",
	"keep-alive",
	"transfer-encoding",
	"set-cookie",
	"x-pancode-client",
]);
const MACHINE_ID = /^(?!local$)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function hostsRoutes(app: Hono, hub: EventHub, machines?: HostsService, attachments?: HostAttachmentsApi) {
	const service = () => {
		if (!machines) throw new AppProblem("unsupported", "Host management is not enabled on this host.");
		return machines;
	};
	const attached = () => {
		if (!attachments) throw new AppProblem("unsupported", "Host attachment is not enabled on this host.");
		return attachments;
	};
	const registeredRoute = async (id: string, expected: string | null) => {
		const supervisor = attached();
		await supervisor.list();
		return supervisor.route(id, expected);
	};
	register(app, hub, routes.hosts, ({ params }) => service().list(params.id));
	register(app, hub, routes.hostMutation, async ({ params, body }, context) => ({
		operationId: await service().mutate(params.id, body, idempotencyKey(context)),
	}));
	register(app, hub, routes.installationHosts, () => service().list(null));
	register(app, hub, routes.installationHostMutation, async ({ body }, context) => ({
		operationId: await service().mutate(null, body, idempotencyKey(context)),
	}));
	register(app, hub, routes.hostCandidates, () => service().candidates());
	register(app, hub, routes.hostAttachments, async () => ({ attachments: await attached().list() }));
	register(app, hub, routes.hostAttach, async ({ params, body }) => {
		if (body.workspaceId) await service().checkOpen(body.workspaceId, params.id, body.endpointKey);
		return attached().attach(params.id, body.endpointKey);
	});
	// The host's own API, through its forward. The local auth middleware has already checked this app's
	// origin and the browser client's credential; only machines that are registered and ready are
	// reachable. Each local client is its own client on the host too, so the host attributes and
	// arbitrates its sessions per window exactly as it would for its own windows.
	app.all("/m/:id/api/*", async (context) => {
		const id = context.req.param("id");
		const url = new URL(context.req.url);
		const expected = url.searchParams.get("pancodeEndpoint");
		url.searchParams.delete("pancodeEndpoint");
		const route = MACHINE_ID.test(id) ? await registeredRoute(id, expected) : null;
		if (!route) throw new AppProblem("not_found", `Host ${id} is not attached. Open it from Hosts first.`);
		if (route.kind === "pending")
			throw new AppProblem(
				"unavailable",
				`Host ${id} is ${route.state.replace("-", " ")}; PanCode on it is not reachable yet.`,
			);
		const path = url.pathname.slice(`/m/${id}`.length);
		// Compare the path the host routes, decoded and without a trailing slash, so an encoded name cannot pass.
		const routed = decodeRequestPath(path).replace(/\/+$/u, "");
		if (routed === routes.workspacePick.path && context.req.method === routes.workspacePick.method)
			return context.json({
				status: "unavailable",
				reason: "A folder dialog would open on the server's screen. Type the path instead.",
			});
		// A browser's credentials and tickets belong to this app; the host issues its own.
		if (
			routed === routes.authClients.path ||
			routed === routes.authChallenge.path ||
			routed === routes.authLaunchTicket.path ||
			routed === routes.authRotate.path ||
			routed === routes.authRevoke.path ||
			routed === routes.eventTicket.path
		)
			throw new AppProblem("not_found", "Credentials and stream tickets are issued by this server, not through it.");
		const client = requestClient(context);
		const refused = () =>
			new AppProblem("unavailable", `PanCode on host ${id} refused this window's credentials. Open the host again.`, 502);
		let credential: string | null;
		try {
			credential = await clientCredential(
				route.port,
				route.remotePort,
				route.token,
				`${client.label} via ${hostname()}`.slice(0, 80),
				client.clientId,
			);
		} catch {
			credential = null;
		}
		// An exchange can outlast the attachment that started it. Never send that credential or body on a new route.
		const current = await registeredRoute(id, expected);
		if (
			credential === null ||
			current?.kind !== "ready" ||
			current.token !== route.token ||
			current.port !== route.port ||
			current.remotePort !== route.remotePort
		)
			throw refused();
		// The browser's ticket was spent here. This hop can carry a header, so even a stream travels on
		// this app's bearer at the host.
		url.searchParams.delete("token");
		url.searchParams.delete("ticket");
		const headers: Record<string, string> = {};
		for (const [name, value] of context.req.raw.headers)
			if (!UNFORWARDED_REQUEST_HEADERS.has(name)) headers[name] = value;
		let upstream: Awaited<ReturnType<typeof proxyRequest>>;
		try {
			upstream = await proxyRequest(route.port, route.remotePort, credential, {
				method: context.req.method,
				path: `${path}${url.search}`,
				headers,
				body: context.req.raw.body,
				signal: context.req.raw.signal,
			});
		} catch {
			throw new AppProblem("unavailable", `Host ${id} did not answer through its SSH forward.`, 502);
		}
		// A remote refusal must not read as this app refusing the browser's token, which the client would drop.
		if (upstream.status === 401 || upstream.status === 421) {
			await upstream.body.cancel().catch(() => {});
			// The next request exchanges the host's launch token again rather than repeating the refusal.
			dropClientCredential(route.port, route.remotePort, route.token, client.clientId);
			throw refused();
		}
		// Headers go in at construction: a response built without a content type takes the adaptor's
		// text/plain default, and one appended afterwards would only join it.
		const answered = new Headers();
		for (const [name, value] of upstream.headers)
			if (!UNFORWARDED_RESPONSE_HEADERS.has(name.toLowerCase())) answered.append(name, value);
		return new Response(upstream.body, { status: upstream.status, headers: answered });
	});
}
