// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import type { ClientIdentity } from "../../contracts/auth.js";
import type { ControlLink, SessionControl, SessionControlAction } from "../../contracts/control.js";
import {
	ACP_CONTROL_HANDOVER_METHOD,
	ACP_CONTROL_LINK_CLOSE_METHOD,
	ACP_CONTROL_LINK_OPEN_METHOD,
	ACP_CONTROL_RECLAIM_METHOD,
	ACP_CONTROL_STATE_METHOD,
	ACP_CONTROL_STOP_METHOD,
	AcpControlActionResultSchema,
	AcpControlLinkOpenResultSchema,
	AcpControlStateResultSchema,
	type AcpSessionControlLink,
	type AcpSessionControlView,
} from "../../contracts/wire.js";
import type { AcpClient } from "../acp/client.js";
import type { ClientRegistry } from "./clients.js";
import type { EventHub } from "./event-hub.js";
import { AppProblem } from "./problem.js";

/**
 * Server-owned host-link binding and ACP control forwarding layer for GUI-owned ACP sessions.
 *
 * This module holds ZERO control authority: the ACP host's `SessionControlMachine` adjudicates
 * initialization, target eligibility, holder loss, handover, reclaim, stop, and input grants.
 * Every browser client is bound strictly server-side to `(clientId, workspaceId, sessionId, liveChild, hostLinkId)`.
 * Viewer links are opened with explicit non-default rights (`principalId: gui-client:<id>`, `canApprove: false`,
 * `canAnswerOperatorOnly: false`, `canStop: false`) so ACP defaults never grant owner or approval authority.
 */
export interface BoundHostGrant {
	readonly linkId: string;
	readonly grantId: string;
}

interface OwnedLinkBinding {
	sessionId: string;
	readonly workspaceId: string;
	readonly clientId: string;
	readonly child: AcpClient;
	readonly linkId: string;
	closed: boolean;
}

function linkLabel(link: AcpSessionControlLink): string {
	return (link.label?.trim() || link.surface).slice(0, 80);
}

function toControlLink(link: AcpSessionControlLink): ControlLink {
	return {
		linkId: link.linkId,
		label: linkLabel(link),
		surface: link.surface,
		isOwner: link.isOwner,
	};
}

function unknownView(sessionId: string, you: ClientIdentity): SessionControl {
	return {
		sessionId,
		seq: 0,
		state: "unknown",
		holder: null,
		controller: null,
		linkId: null,
		grantId: null,
		targets: [],
		canReclaim: false,
		canHandover: false,
		you,
	};
}

function parseControl<S extends TSchema>(schema: S, raw: unknown, detail: string): Static<S> {
	const cleaned = Value.Clean(schema, structuredClone(raw));
	if (!Value.Check(schema, cleaned)) throw new AppProblem("upstream_acp", detail);
	return cleaned as Static<S>;
}

export class SessionControls {
	private readonly bindings = new Map<string, OwnedLinkBinding>();
	private readonly opening = new Map<string, Promise<OwnedLinkBinding>>();
	/** Last host-reported holder identity per session, used only to carry `previous` on invalidation notices. */
	private readonly lastNotifiedHolder = new Map<string, ClientIdentity | null>();
	constructor(
		private readonly clients: ClientRegistry,
		private readonly hub: EventHub,
	) {}

	private bindingKey(sessionId: string, clientId: string) {
		return `${sessionId}\0${clientId}`;
	}

	/**
	 * Binds the verified creator of a new or confirmed-ended resumed session to the host's starter link.
	 * Called strictly at session creation/fresh resume, never from a GET read.
	 */
	async bindStarter(sessionId: string, workspaceId: string, clientId: string, child: AcpClient) {
		if (!child.capabilities.control) return;
		const key = this.bindingKey(sessionId, clientId);
		const existing = this.bindings.get(key);
		if (existing && !existing.closed && existing.child === child) return;
		const state = parseControl(
			AcpControlStateResultSchema,
			await child.request<unknown>(ACP_CONTROL_STATE_METHOD, { sessionId }),
			"PanCode returned an invalid host control state.",
		);
		const starterLinkId = state.control.holder?.linkId ?? state.control.you?.linkId;
		if (!starterLinkId) return;
		if (existing) this.retireReplacedBinding(existing, starterLinkId);
		this.bindings.set(key, {
			sessionId,
			workspaceId,
			clientId,
			child,
			linkId: starterLinkId,
			closed: false,
		});
		const holderIdentity = this.identityForLink(sessionId, child, state.control.holder);
		this.lastNotifiedHolder.set(sessionId, holderIdentity);
		this.publish(sessionId, holderIdentity, null);
	}

	/** Returns the active binding only when client, workspace, session and live child all still match. */
	private resolveBinding(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient,
	): OwnedLinkBinding | null {
		const binding = this.bindings.get(this.bindingKey(sessionId, clientId));
		if (
			!binding ||
			binding.closed ||
			binding.workspaceId !== workspaceId ||
			binding.child !== child ||
			binding.child.transport.closed
		) {
			return null;
		}
		return binding;
	}

	/**
	 * Ensures an authenticated viewer has a real host link on the live child (never allocates the starter link).
	 * Explicitly sets non-default `principalId`, `canApprove: false`, `canAnswerOperatorOnly: false`, `canStop: false`.
	 */
	private async ensureViewerLink(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient,
	): Promise<OwnedLinkBinding> {
		const existing = this.resolveBinding(sessionId, workspaceId, clientId, child);
		if (existing) return existing;
		const client = this.clients.identity(clientId);
		if (!client) throw new AppProblem("unauthorized", "This client is not known to the server.");
		const key = this.bindingKey(sessionId, clientId);
		const inflight = this.opening.get(key);
		if (inflight) {
			const resolved = await inflight;
			if (!resolved.closed && resolved.child === child && resolved.workspaceId === workspaceId) return resolved;
		}
		const job = (async (): Promise<OwnedLinkBinding> => {
			const raw = await child.request<unknown>(ACP_CONTROL_LINK_OPEN_METHOD, {
				sessionId,
				principalId: `gui-client:${client.clientId}`,
				principalKind: "human",
				surface: "gui",
				label: client.label.slice(0, 64),
				inputEligible: true,
				canApprove: false,
				canAnswerOperatorOnly: false,
				canStop: false,
			});
			const opened = parseControl(
				AcpControlLinkOpenResultSchema,
				raw,
				"PanCode returned an invalid host link response.",
			);
			const stale = this.bindings.get(key);
			if (stale) this.retireReplacedBinding(stale, opened.linkId);
			const created: OwnedLinkBinding = {
				sessionId,
				workspaceId,
				clientId,
				child,
				linkId: opened.linkId,
				closed: false,
			};
			this.bindings.set(key, created);
			return created;
		})();
		this.opening.set(key, job);
		try {
			return await job;
		} finally {
			if (this.opening.get(key) === job) this.opening.delete(key);
		}
	}

	/** Queries `_pancode/control/state` by this viewer's own bound host link; never leaks another holder's grant. */
	async viewOwned(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient | null,
	): Promise<SessionControl> {
		const you = this.clients.identity(clientId);
		if (!you) throw new AppProblem("unauthorized", "This client is not known to the server.");
		if (!child?.capabilities.control || child.transport.closed) return unknownView(sessionId, you);
		const binding = await this.ensureViewerLink(sessionId, workspaceId, clientId, child);
		const res = parseControl(
			AcpControlStateResultSchema,
			await child.request<unknown>(ACP_CONTROL_STATE_METHOD, { sessionId, linkId: binding.linkId }),
			"PanCode returned an invalid host control state.",
		);
		// If the host no longer recognizes this link, drop the stale local binding and fail closed to unknown.
		if (res.control.you?.linkId !== binding.linkId) {
			binding.closed = true;
			if (this.bindings.get(this.bindingKey(sessionId, clientId)) === binding) {
				this.bindings.delete(this.bindingKey(sessionId, clientId));
			}
			return unknownView(sessionId, you);
		}
		return this.projectView(sessionId, child, res.control, binding.linkId, res.grantId ?? null, you);
	}

	/**
	 * Verifies that `clientId` holds an active host link AND that `capturedGrantId` matches the host's
	 * exact opaque grant for that link. Never bypasses missing grants or substitutes a newer grant.
	 */
	async admitOwned(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient,
		capturedGrantId: string | undefined,
		options?: { readonly requireApprove?: boolean },
	): Promise<BoundHostGrant> {
		if (!child.capabilities.control) {
			throw new AppProblem("unsupported", "This PanCode runtime does not support host session control.");
		}
		const binding = this.resolveBinding(sessionId, workspaceId, clientId, child);
		if (!binding) {
			throw new AppProblem("conflict", "This window does not have an active host control link for this session.");
		}
		if (!capturedGrantId) {
			throw new AppProblem("conflict", "A current host control grant is required for this action.");
		}
		const res = parseControl(
			AcpControlStateResultSchema,
			await child.request<unknown>(ACP_CONTROL_STATE_METHOD, { sessionId, linkId: binding.linkId }),
			"PanCode returned an invalid host control state.",
		);
		if (res.control.grantState !== "held" || res.control.you?.holdsInput !== true) {
			const holder = this.identityForLink(sessionId, child, res.control.holder);
			if (holder) throw refusal(sessionId, holder);
			throw new AppProblem(
				"conflict",
				"Control of this session is reserved after the holder disconnected. Only the verified owner can reclaim it on the host.",
			);
		}
		if (res.grantId !== capturedGrantId) {
			throw new AppProblem("conflict", "This action carried a stale control grant and was refused by the host.");
		}
		if (options?.requireApprove && res.control.you.canApprove !== true) {
			throw new AppProblem("conflict", "Input control does not grant approval rights for this link.");
		}
		return { linkId: binding.linkId, grantId: capturedGrantId };
	}

	/** Forwards explicit holder handover or verified-owner reclaim directly to the live ACP host. */
	async transferOwned(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient | null,
		action: SessionControlAction,
		headerGrantId?: string,
	): Promise<SessionControl> {
		if (!child?.capabilities.control || child.transport.closed) {
			throw new AppProblem("unsupported", "Host-adjudicated session control is unavailable for this session.");
		}
		const binding = this.resolveBinding(sessionId, workspaceId, clientId, child);
		if (!binding) {
			throw new AppProblem("conflict", "This window does not have an active host control link for this session.");
		}
		if (action.action === "handover") {
			if (headerGrantId !== undefined && headerGrantId !== action.grantId) {
				throw new AppProblem("conflict", "Conflicting control grant identifiers on handover request.");
			}
			const res = parseControl(
				AcpControlActionResultSchema,
				await child.request<unknown>(ACP_CONTROL_HANDOVER_METHOD, {
					sessionId,
					fromLinkId: binding.linkId,
					grantId: action.grantId,
					targetLinkId: action.targetLinkId,
				}),
				"PanCode returned an invalid host control action result.",
			);
			if (!res.ok) throw new AppProblem("conflict", res.reason);
			// Never return the new holder's grantId to the departing holder; query the caller's own bound link.
			return this.viewOwned(sessionId, workspaceId, clientId, child);
		}
		const res = parseControl(
			AcpControlActionResultSchema,
			await child.request<unknown>(ACP_CONTROL_RECLAIM_METHOD, {
				sessionId,
				linkId: binding.linkId,
			}),
			"PanCode returned an invalid host control action result.",
		);
		if (!res.ok) throw new AppProblem("conflict", res.reason);
		return this.viewOwned(sessionId, workspaceId, clientId, child);
	}

	/** Enforces host-side stop authorization (`_pancode/control/stop`) with the caller's captured grant before closing. */
	async stopOwned(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient,
		grant: BoundHostGrant,
	): Promise<void> {
		if (!child.capabilities.control) return;
		const binding = this.resolveBinding(sessionId, workspaceId, clientId, child);
		if (binding?.linkId !== grant.linkId) {
			throw new AppProblem("conflict", "This window does not hold an active host control link for this session.");
		}
		const res = parseControl(
			AcpControlActionResultSchema,
			await child.request<unknown>(ACP_CONTROL_STOP_METHOD, {
				sessionId,
				linkId: grant.linkId,
				grantId: grant.grantId,
				reason: "session stopped by holder",
			}),
			"PanCode returned an invalid host control action result.",
		);
		if (!res.ok) throw new AppProblem("conflict", res.reason);
	}

	/**
	 * Handles `_pancode/control/update` from a live owned child strictly as a scoped invalidation
	 * so every viewing client re-reads `_pancode/control/state` by its own bound link.
	 */
	onHostControlUpdate(sessionId: string, child: AcpClient, holder: AcpSessionControlLink | null) {
		const next = this.identityForLink(sessionId, child, holder);
		const previous = this.lastNotifiedHolder.get(sessionId) ?? null;
		this.lastNotifiedHolder.set(sessionId, next);
		this.publish(sessionId, next, previous);
	}

	/** Notifies viewers to re-read host control state (for example after a parked child wakes). */
	invalidate(sessionId: string) {
		const previous = this.lastNotifiedHolder.get(sessionId) ?? null;
		this.lastNotifiedHolder.delete(sessionId);
		this.publish(sessionId, null, previous);
	}

	/** Purges bindings tied to a retired, parked, or crashed child so park/wake never reuses a dead link. */
	onChildRetired(sessionId: string, child: AcpClient) {
		let cleared = false;
		for (const [key, binding] of [...this.bindings]) {
			if (binding.sessionId === sessionId && binding.child === child) {
				binding.closed = true;
				this.bindings.delete(key);
				cleared = true;
			}
		}
		if (cleared) {
			const previous = this.lastNotifiedHolder.get(sessionId) ?? null;
			this.lastNotifiedHolder.delete(sessionId);
			this.publish(sessionId, null, previous);
		}
	}

	/**
	 * Closes ONLY the departing client's own host links (sign-out or last event stream closed).
	 * Never touches any other viewer's link or invents a local transfer.
	 */
	closeClientLinks(clientId: string, reason: string) {
		for (const [key, binding] of [...this.bindings]) {
			if (binding.clientId !== clientId) continue;
			binding.closed = true;
			this.bindings.delete(key);
			if (!binding.child.transport.closed && binding.child.capabilities.control) {
				void binding.child
					.request(ACP_CONTROL_LINK_CLOSE_METHOD, {
						sessionId: binding.sessionId,
						linkId: binding.linkId,
						reason,
					})
					.catch(() => undefined);
			}
		}
	}

	/** Sign-out / revocation hook called by auth routes. */
	releaseAll(clientId: string) {
		this.closeClientLinks(clientId, "client signed out");
	}

	/** Ends all local bindings for a closed or deleted session. */
	release(sessionId: string) {
		for (const [key, binding] of [...this.bindings]) {
			if (binding.sessionId === sessionId) {
				binding.closed = true;
				this.bindings.delete(key);
			}
		}
		const previous = this.lastNotifiedHolder.get(sessionId) ?? null;
		this.lastNotifiedHolder.delete(sessionId);
		this.publish(sessionId, null, previous);
	}

	private projectView(
		sessionId: string,
		child: AcpClient,
		control: AcpSessionControlView,
		linkId: string,
		grantId: string | null,
		you: ClientIdentity,
	): SessionControl {
		const byLinkId = new Map(control.links.map((link) => [link.linkId, link]));
		const targets: ControlLink[] = [];
		for (const targetId of control.transferTargets) {
			const link = byLinkId.get(targetId);
			if (link) targets.push(toControlLink(link));
		}
		const holder = control.holder ? toControlLink(control.holder) : null;
		const controller = this.identityForLink(sessionId, child, control.holder);
		return {
			sessionId,
			seq: control.seq,
			state: control.grantState,
			holder,
			controller,
			linkId,
			// Only surface grantId when the host confirms THIS bound link currently holds input.
			grantId: control.you?.holdsInput === true ? grantId : null,
			targets,
			canReclaim: control.permitted.reclaim,
			canHandover: control.permitted.handover,
			you,
		};
	}

	private identityForLink(
		sessionId: string,
		child: AcpClient,
		link: AcpSessionControlLink | null,
	): ClientIdentity | null {
		if (!link) return null;
		for (const binding of this.bindings.values()) {
			if (
				!binding.closed &&
				binding.sessionId === sessionId &&
				binding.child === child &&
				binding.linkId === link.linkId
			) {
				const identity = this.clients.identity(binding.clientId);
				if (identity) return identity;
			}
		}
		return { clientId: link.linkId, label: linkLabel(link) };
	}

	private retireReplacedBinding(stale: OwnedLinkBinding, nextLinkId: string) {
		const shouldClose = !stale.closed && stale.linkId !== nextLinkId;
		stale.closed = true;
		if (shouldClose && !stale.child.transport.closed && stale.child.capabilities.control) {
			void stale.child
				.request(ACP_CONTROL_LINK_CLOSE_METHOD, {
					sessionId: stale.sessionId,
					linkId: stale.linkId,
					reason: "client link replaced",
				})
				.catch(() => undefined);
		}
	}

	private publish(sessionId: string, controller: ClientIdentity | null, previous: ClientIdentity | null) {
		this.hub.publish({ type: "session.control", payload: { resource: sessionId, controller, previous } });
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
