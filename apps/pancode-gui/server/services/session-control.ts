// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ClientIdentity } from "../../contracts/auth.js";
import type { SessionControl, SessionControlAction } from "../../contracts/control.js";
import type { ClientRegistry } from "./clients.js";
import type { EventHub } from "./event-hub.js";
import { AppProblem } from "./problem.js";

/**
 * Projection and host-forwarding boundary for session input control.
 *
 * This module is NOT a control authority: it never mints grants, never decides initialization,
 * target eligibility, holder loss, handover or reclaim locally, and never treats a GUI client ID,
 * presence timer or global SSE stream as proof of a host grant. All grant decisions come from the
 * live host connection once wired through the shared ACP session control contract.
 */
export interface HostControlProjection {
	readonly sessionId: string;
	readonly workspaceId: string;
	readonly state: "held" | "reserved";
	readonly controller: ClientIdentity | null;
	readonly owner: ClientIdentity | null;
	readonly grantId: number;
	readonly watchers: ReadonlyArray<ClientIdentity>;
}

export interface HostControlForwarder {
	transfer(request: {
		sessionId: string;
		workspaceId: string;
		clientId: string;
		action: SessionControlAction;
		expectedGrantId?: number;
	}): Promise<HostControlProjection>;
}

export class SessionControls {
	private readonly projections = new Map<string, HostControlProjection>();
	constructor(
		private readonly clients: ClientRegistry,
		private readonly hub: EventHub,
		private readonly forwarder?: HostControlForwarder,
	) {}

	/**
	 * Stores a host-authoritative control projection and publishes an invalidation event whenever
	 * holder, state, owner, grant revision, or eligible watcher targets change (and never on no-op updates).
	 */
	applyHostProjection(projection: HostControlProjection) {
		const prev = this.projections.get(projection.sessionId);
		this.projections.set(projection.sessionId, projection);
		if (projectionChanged(prev, projection)) {
			this.publish(projection.sessionId, projection.controller, prev?.controller ?? null);
		}
	}

	/** Whether this server holds a cached host projection for `sessionId`. */
	hasProjection(sessionId: string): boolean {
		return this.projections.has(sessionId);
	}

	/** The host-projected current holder, or null when reserved or unknown. Never consults local presence timers. */
	controller(sessionId: string): ClientIdentity | null {
		const projection = this.projections.get(sessionId);
		if (projection?.state !== "held") return null;
		return projection.controller;
	}

	/** Projects the latest host-reported control view for `clientId`; fails closed when unprojected. */
	view(sessionId: string, clientId: string, workspaceId?: string): SessionControl {
		const you = this.clients.identity(clientId);
		if (!you) throw new AppProblem("unauthorized", "This client is not known to the server.");
		const projection = this.projections.get(sessionId);
		if (!projection) {
			return {
				sessionId,
				state: "unknown",
				controller: null,
				owner: null,
				grantId: null,
				watchers: [],
				canReclaim: false,
				you,
			};
		}
		assertWorkspaceMatch(projection, workspaceId);
		const controller = projection.state === "held" ? projection.controller : null;
		return {
			sessionId,
			state: projection.state,
			controller,
			owner: projection.owner,
			grantId: projection.grantId,
			watchers: [...projection.watchers],
			canReclaim: projection.state === "reserved" && projection.owner?.clientId === clientId,
			you,
		};
	}

	/**
	 * Checks the latest host-projected grant before forwarding an action.
	 * Never claims on absence, never upgrades a stale grant revision, and never substitutes local presence.
	 */
	admit(sessionId: string, clientId: string, workspaceId?: string, expectedGrantId?: number) {
		const projection = this.projections.get(sessionId);
		if (!projection) {
			throw new AppProblem("conflict", "No host control grant is projected for this session.");
		}
		assertWorkspaceMatch(projection, workspaceId);
		if (expectedGrantId !== undefined && projection.grantId !== expectedGrantId) {
			throw new AppProblem("conflict", "This action used a stale control grant and cannot be applied.");
		}
		if (projection.state === "held" && projection.controller?.clientId === clientId) return;
		if (projection.state === "held" && projection.controller !== null) {
			throw refusal(sessionId, projection.controller);
		}
		throw new AppProblem(
			"conflict",
			"Control of this session is reserved after the holder disconnected. Only the session owner can reclaim control on the host.",
		);
	}

	/** Forwards an explicit handover or owner reclaim to the live host; never decides transfer locally. */
	async transfer(
		sessionId: string,
		clientId: string,
		workspaceId: string,
		action: SessionControlAction,
		expectedGrantId?: number,
	): Promise<SessionControl> {
		if (!this.forwarder) {
			throw new AppProblem(
				"unsupported",
				"Host-adjudicated session control transfer is not wired until the shared ACP control contract is available.",
			);
		}
		const grantId = expectedGrantId ?? (action.action === "handover" ? action.grantId : undefined);
		const updated = await this.forwarder.transfer({
			sessionId,
			workspaceId,
			clientId,
			action,
			...(grantId !== undefined ? { expectedGrantId: grantId } : {}),
		});
		this.applyHostProjection(updated);
		return this.view(sessionId, clientId, workspaceId);
	}

	/**
	 * Sign-out / revocation hook: never unlocks or transfers any host grant locally.
	 * Client revocation closes the viewer's streams directly, letting the host handle link loss.
	 */
	releaseAll(_clientId: string) {
		// Host owns link-loss transitions; GUI sign-out revokes credentials and closes streams without mutating grants.
	}

	/** Clears the cached host projection when a session has ended. */
	release(sessionId: string) {
		const previous = this.projections.get(sessionId)?.controller ?? null;
		if (!this.projections.delete(sessionId)) return;
		this.publish(sessionId, null, previous);
	}

	private publish(sessionId: string, controller: ClientIdentity | null, previous: ClientIdentity | null) {
		this.hub.publish({ type: "session.control", payload: { resource: sessionId, controller, previous } });
	}
}

function sameIdentity(a: ClientIdentity | null, b: ClientIdentity | null): boolean {
	return a === b || (a !== null && b !== null && a.clientId === b.clientId && a.label === b.label);
}

function projectionChanged(prev: HostControlProjection | undefined, next: HostControlProjection): boolean {
	if (!prev) return true;
	if (
		prev.workspaceId !== next.workspaceId ||
		prev.state !== next.state ||
		prev.grantId !== next.grantId ||
		!sameIdentity(prev.controller, next.controller) ||
		!sameIdentity(prev.owner, next.owner) ||
		prev.watchers.length !== next.watchers.length
	) {
		return true;
	}
	return prev.watchers.some((watcher, i) => !sameIdentity(watcher, next.watchers[i] ?? null));
}

function assertWorkspaceMatch(projection: HostControlProjection, workspaceId: string | undefined) {
	if (workspaceId !== undefined && projection.workspaceId !== workspaceId) {
		throw new AppProblem("conflict", "Session control does not match this workspace.");
	}
}

function refusal(sessionId: string, controller: ClientIdentity) {
	return new AppProblem(
		"conflict",
		`${controller.label} controls this session. Only the current holder can hand over input control.`,
		undefined,
		undefined,
		{ control: { sessionId, controller } },
	);
}
