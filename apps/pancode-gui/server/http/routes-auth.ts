// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Hono } from "hono";
import { routes } from "../../contracts/routes.js";
import { answerLaunchProof } from "../launch-proof.js";
import type { ClientRecord, ClientRegistry } from "../services/clients.js";
import { LAUNCHER_TTL_MS } from "../services/clients.js";
import type { EventHub } from "../services/event-hub.js";
import { AppProblem } from "../services/problem.js";
import type { SessionControls } from "../services/session-control.js";
import { requestClient } from "./auth.js";
import { register } from "./validate.js";

/** The exchange the launch token opens, the rotation a credential asks for, the stream ticket and the sign-out. */
export function authRoutes(
	app: Hono,
	hub: EventHub,
	clients: ClientRegistry,
	controls: SessionControls,
	launch: { token: string; origin: () => string },
) {
	register(app, hub, routes.authChallenge, () => clients.launchChallenge());
	register(app, hub, routes.authClients, ({ body }, context) => {
		const authorization = context.req.header("authorization");
		const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
		// A valid proof spends its challenge, so a captured one opens nothing again. The proof is checked with
		// this listener's own port, so a proof a squatter relays from the other port is refused.
		const { challenge, proof } = body;
		let answer: string | null = null;
		if (!bearer && body.ticket === undefined && challenge !== undefined && proof !== undefined)
			clients.redeemChallenge(challenge, () => {
				answer = answerLaunchProof(launch.token, challenge, proof, Number(new URL(launch.origin()).port || 80));
				return answer !== null;
			});
		const admitted = bearer
			? // A live credential is a window of this browser opening its own client, which buys nothing it lacks.
				clients.authenticate(bearer) !== null
			: body.ticket !== undefined
				? clients.redeemLaunch(body.ticket)
				: answer !== null;
		if (!admitted)
			throw new AppProblem(
				"unauthorized",
				body.ticket !== undefined
					? "The launch ticket is unknown, used or expired."
					: "A launch ticket, a launch proof or a live credential is required.",
			);
		const persistent = context.get("pancodeTailnet") === true;
		if (answer === null) return clients.open(body.label, body.resume, undefined, persistent);
		return { ...clients.open(body.label, body.resume, LAUNCHER_TTL_MS, false), serverProof: answer };
	});
	register(app, hub, routes.authLaunchTicket, ({ body }, context) => {
		// The auth middleware admitted the Host, so any but the loopback origin's is the `--listen` or tailnet address.
		const host = (context.req.header("host") ?? new URL(context.req.url).host).toLowerCase();
		return clients.launchTicket(body.network === true || host !== new URL(launch.origin()).host);
	});
	register(app, hub, routes.authRotate, (_input, context) => clients.rotate(requestClient(context)));
	register(app, hub, routes.eventTicket, (_input, context) => clients.ticket(requestClient(context)));
	const signOut = (client: ClientRecord) => {
		// Released while the client is still known, so the event names it as the previous holder.
		controls.releaseAll(client.clientId);
		clients.revoke(client);
		return {};
	};
	register(app, hub, routes.authRevoke, (_input, context) => signOut(requestClient(context)));
	register(app, hub, routes.authDevices, (_input, context) => ({
		devices: clients.tailnetDevices(requestClient(context).clientId),
	}));
	register(app, hub, routes.authRevokeDevice, ({ params }) => {
		const client = clients.tailnetDevice(params.id);
		if (!client) throw new AppProblem("not_found", "Signed-in device was not found.");
		return signOut(client);
	});
}
