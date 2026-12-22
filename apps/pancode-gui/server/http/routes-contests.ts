// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Hono } from "hono";
import { routes } from "../../contracts/routes.js";
import type { ContestService } from "../services/contests.js";
import type { EventHub } from "../services/event-hub.js";
import { idempotencyKey, register } from "./validate.js";

export function contestRoutes(app: Hono, hub: EventHub, contests: ContestService) {
	register(app, hub, routes.contestList, ({ params }) => contests.list(params.id));
	register(app, hub, routes.contestStandings, ({ params }) => contests.standings(params.id));
	register(app, hub, routes.contest, ({ params }) => contests.show(params.id, params.contest));
	register(app, hub, routes.contestWork, ({ params }) =>
		contests.work(params.id, params.contest, Number(params.round), params.coder),
	);
	register(app, hub, routes.contestStart, ({ params, body }, context) =>
		contests.play(params.id, { kind: "contest.start", request: body }, idempotencyKey(context)),
	);
	register(app, hub, routes.contestResume, ({ params, body }, context) =>
		contests.play(params.id, { kind: "contest.resume", id: params.contest, limits: body }, idempotencyKey(context)),
	);
	register(app, hub, routes.contestVote, ({ params, body }) => contests.vote(params.id, params.contest, body));
}
