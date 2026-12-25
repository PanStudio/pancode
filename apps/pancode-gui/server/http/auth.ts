// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Context, MiddlewareHandler } from "hono";
import { machinePrefix } from "../../contracts/pages.js";
import { routes } from "../../contracts/routes.js";
import { networkOrigin } from "../options.js";
import type { ClientRecord, ClientRegistry } from "../services/clients.js";
import { AppProblem } from "../services/problem.js";
import { SECURITY_HEADERS } from "./security-headers.js";

declare module "hono" {
	interface ContextVariableMap {
		/** The client this request is attributed to; set for every authenticated API request. */
		pancodeClient: ClientRecord;
		/** True when this request arrived at the server's published Tailscale address on loopback. */
		pancodeTailnet: boolean;
		/** Which listener surface admitted this request: loopback, network (`--listen`), or Tailscale Serve. */
		pancodeListener: "loopback" | "network" | "tailnet";
	}
}

/** The one published Tailscale HTTPS address this server accepts on its loopback listener. */
export interface TailnetAccess {
	/** Lowercase authority (`host` or `host:8443`) as Tailscale sends it in Host. */
	host: string;
	/** Exact HTTPS origin (`https://host` or `https://host:8443`). */
	origin: string;
	/** Tailscale login of this computer's owner, matched against `Tailscale-User-Login`. */
	ownerLogin: string;
}

const streams = Object.values(routes)
	.filter((route) => route.stream)
	.map((route) => new RegExp(`^${route.path.replace(/:[A-Za-z0-9]+/g, "[^/]+")}$`));

/** The API path a request names, on this server or through a host prefix; null for a page or asset. */
function apiPath(path: string): string | null {
	const rest = machinePrefix(path)?.rest ?? path;
	return rest === "/api" || rest.startsWith("/api/") ? rest : null;
}

/** The client an authenticated API request came from. */
export function requestClient(context: Context): ClientRecord {
	const client = context.get("pancodeClient");
	if (!client) throw new AppProblem("unauthorized", "This request carries no client credential.");
	return client;
}

/**
 * The Host values a listener on `listen` answers to besides loopback: that address and this machine's own
 * name, on the port it bound. The list is exact, so a name an outside resolver points at this machine
 * (DNS rebinding) is refused like any other. `listen` is an IP literal (`options.ts`).
 */
export function networkHosts(listen: string, port: number, name: string): string[] {
	const hosts = new Set<string>();
	for (const origin of [networkOrigin(listen, port), `http://${name.toLowerCase()}:${port}`])
		try {
			const url = new URL(origin);
			// A machine name that is not a plain host name would otherwise parse as a credential, a path or a query.
			if (!url.username && url.pathname === "/" && !url.search && !url.hash) hosts.add(url.host);
		} catch {
			// A machine name no URL can carry is one no browser can ask for.
		}
	return [...hosts];
}

/**
 * POST /api/auth/clients, which issues the caller its own credential, admits its caller itself
 * (`routes-auth.ts`): a launcher's proof of the launch token over a challenge from POST
 * /api/auth/challenge (which needs nothing), a launch ticket, or a live credential. Every other API request names its client with that credential, and the
 * event stream, which a browser cannot give a header, with a single-use ticket.
 */
export function auth(
	origin: () => string,
	clients: ClientRegistry,
	/** Hosts a `--listen` listener also answers to (`networkHosts`); none for a loopback-only server. */
	network: () => readonly string[] = () => [],
	/** The one Tailscale HTTPS address this server published itself; null when off or unavailable. */
	tailnet: () => TailnetAccess | null = () => null,
): MiddlewareHandler {
	return async (context, next) => {
		const host = (context.req.header("host") ?? new URL(context.req.url).host).toLowerCase();
		const loopbackHost = new URL(origin()).host;
		const activeTailnet = tailnet();
		const onLoopback = (context.env as { pancodeListener?: string } | undefined)?.pancodeListener !== "network";
		const isLoopback = onLoopback && host === loopbackHost;
		const isNetwork = !isLoopback && network().includes(host);
		const isTailnet = !isLoopback && !isNetwork && activeTailnet !== null && host === activeTailnet.host;
		if (!isLoopback && !isNetwork && !isTailnet)
			throw new AppProblem("unauthorized", "Host must be an address this server listens on.", 421);
		if (isTailnet) {
			if (!onLoopback)
				throw new AppProblem("unauthorized", "Tailnet address is only accepted on the loopback listener.", 421);
			// The Tailscale login header narrows who may reach the app; it never signs a browser in.
			const login = context.req.header("tailscale-user-login")?.trim().toLowerCase() ?? "";
			if (!login || login !== activeTailnet.ownerLogin.toLowerCase())
				throw new AppProblem("unauthorized", "Tailnet access is restricted to this computer's Tailscale owner.", 421);
		}
		// A page calls only the origin it was loaded from, whichever of this server's addresses that is.
		const requestOrigin = context.req.header("origin");
		const expectedOrigin = isTailnet ? activeTailnet.origin : `http://${host}`;
		if (requestOrigin && requestOrigin !== expectedOrigin)
			throw new AppProblem(
				"unauthorized",
				"Origin must match the address the request was sent to.",
				isTailnet ? 421 : 401,
			);
		context.set("pancodeTailnet", isTailnet);
		context.set("pancodeListener", isTailnet ? "tailnet" : isNetwork ? "network" : "loopback");
		// One set for API responses, problem responses, the SSE stream and static
		// assets alike; a second copy anywhere else would only drift from this one.
		for (const [name, value] of Object.entries(SECURITY_HEADERS)) context.header(name, value);
		const api = apiPath(context.req.path);
		if (api !== null) {
			context.header("Cache-Control", "no-store");
			const authorization = context.req.header("authorization");
			const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
			const opensClient =
				context.req.method === "POST" &&
				(context.req.path === routes.authClients.path || context.req.path === routes.authChallenge.path);
			if (!opensClient) {
				const ticket = streams.some((pattern) => pattern.test(api)) ? context.req.query("ticket") : undefined;
				const client = bearer ? clients.authenticate(bearer) : ticket ? clients.redeem(ticket) : null;
				if (!client)
					throw new AppProblem(
						"unauthorized",
						ticket ? "The event stream ticket is unknown, used or expired." : "A valid client credential is required.",
					);
				context.set("pancodeClient", client);
				context.header("X-Pancode-Client", client.clientId);
			}
		}
		const client = context.get("pancodeClient");
		const answered = client && clients.request(client, context.req.raw.signal);
		await next().finally(answered);
		// Re-asserted on the settled response so no downstream handler can weaken the
		// policy by setting its own copy of one of these headers.
		for (const [name, value] of Object.entries(SECURITY_HEADERS)) context.res.headers.set(name, value);
	};
}
