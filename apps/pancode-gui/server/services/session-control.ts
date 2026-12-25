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
	readonly isStarter: boolean;
	closed: boolean;
}

/** Server-only per-child control continuity; never serialized or returned to any viewer. */
interface ChildControlRecord {
	readonly child: AcpClient;
	ownerToken: string | null;
	starterClaimed: boolean;
	/** A client was made the owner and the host is still being told. */
	claiming: boolean;
	retired: boolean;
}

/**
 * Who may claim a task, by where it stands; every other claim is refused. "Present" is `ClientRegistry.present`: an
 * event stream is open, or a request came within 30 s. A claim moves a task to `claimed` in the tick that reads this
 * table, and to `held` once the host agrees. Two clients must never own or hold one task, and none may take it from
 * one that is present.
 */
const MAY_CLAIM = {
	/** The holder is present. */
	held: { owner: false, other: false },
	/** Nobody present holds it and the owner is present, for example after a reload. */
	"owner present": { owner: true, other: false },
	/** Neither the owner nor the holder is present. */
	"owner gone": { owner: true, other: true },
	claimed: { owner: false, other: false },
	/** Closed, deleted, forked, handed off, or its child ended. */
	released: { owner: false, other: false },
} as const;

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
		canAnswerQuestion: false,
		canAnswerOperatorOnly: false,
		canAnswerElicitation: false,
		canApprove: false,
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
	/** Active per-child incarnation records holding server-only owner continuity and one-shot starter latches. */
	private readonly children = new Map<string, ChildControlRecord>();
	/** In-flight starter bind or parked-wake starter release per session, awaited before opening viewer links. */
	private readonly starterOps = new Map<string, Promise<void>>();
	/** The owner's clientId per session: its creator, then whoever claimed it. Cleared on release or sign-out. */
	private readonly sessionOwners = new Map<string, string>();
	/** Monotonic disconnect/sign-out counter per clientId so in-flight opens never outlive a closed client. */
	private readonly clientGenerations = new Map<string, number>();
	/** Last host-reported holder identity per session, used only to carry `previous` on invalidation notices. */
	private readonly lastNotifiedHolder = new Map<string, ClientIdentity | null>();
	constructor(
		private readonly clients: ClientRegistry,
		private readonly hub: EventHub,
	) {}

	private bindingKey(sessionId: string, clientId: string) {
		return `${sessionId}\0${clientId}`;
	}

	private clientGeneration(clientId: string): number {
		return this.clientGenerations.get(clientId) ?? 0;
	}

	private ensureChildRecord(sessionId: string, child: AcpClient): ChildControlRecord {
		const existing = this.children.get(sessionId);
		if (existing && existing.child === child && !existing.retired) return existing;
		if (existing && existing.child !== child) existing.retired = true;
		const record: ChildControlRecord = {
			child,
			ownerToken: null,
			starterClaimed: false,
			claiming: false,
			retired: false,
		};
		this.children.set(sessionId, record);
		return record;
	}

	/**
	 * Binds the verified creator of a new or confirmed-ended resumed child to the host's starter link
	 * exactly once per child incarnation. Never binds to a competing load, existing live holder,
	 * anonymous wake, or first GET. Prefers `state.control.you` (host starter), never `holder`.
	 */
	async bindStarter(sessionId: string, workspaceId: string, clientId: string, child: AcpClient) {
		if (!child.capabilities.control || child.transport.closed) return;
		if (!this.clients.identity(clientId)) return;
		const record = this.ensureChildRecord(sessionId, child);
		if (record.retired || record.starterClaimed) return;
		record.starterClaimed = true;
		this.sessionOwners.set(sessionId, clientId);
		const startClientGen = this.clientGeneration(clientId);
		const job = (async () => {
			const state = parseControl(
				AcpControlStateResultSchema,
				await child.request<unknown>(ACP_CONTROL_STATE_METHOD, { sessionId }),
				"PanCode returned an invalid host control state.",
			);
			const starterLinkId = state.control.you?.isOwner === true ? state.control.you.linkId : null;
			record.ownerToken = state.ownerToken ?? null;
			if (!starterLinkId) return;
			if (
				record.retired ||
				this.children.get(sessionId) !== record ||
				child.transport.closed ||
				this.clientGeneration(clientId) !== startClientGen ||
				!this.clients.identity(clientId)
			) {
				// Creator disconnected or child retired before starter bind finished: close unbound starter link.
				this.closeHostLink(child, sessionId, starterLinkId, "starter disconnected before bind");
				return;
			}
			const key = this.bindingKey(sessionId, clientId);
			const existing = this.bindings.get(key);
			if (existing) this.retireReplacedBinding(existing, starterLinkId);
			this.bindings.set(key, {
				sessionId,
				workspaceId,
				clientId,
				child,
				linkId: starterLinkId,
				isStarter: true,
				closed: false,
			});
			const holderIdentity = this.identityForLink(sessionId, child, state.control.holder);
			this.lastNotifiedHolder.set(sessionId, holderIdentity);
			this.publish(sessionId, holderIdentity, null);
		})();
		this.starterOps.set(sessionId, job);
		try {
			await job;
		} finally {
			if (this.starterOps.get(sessionId) === job) this.starterOps.delete(sessionId);
		}
	}

	/**
	 * Handles a parked session waking a fresh child: never binds starter to the anonymous wake caller,
	 * closes the host's unbound starter link so it cannot hold control forever (host enters `reserved`),
	 * and keeps the server-only `ownerToken` for the task's owner and for whoever may claim it.
	 */
	async onParkedChildWoken(sessionId: string, child: AcpClient) {
		if (!child.capabilities.control || child.transport.closed) {
			this.invalidate(sessionId);
			return;
		}
		const record = this.ensureChildRecord(sessionId, child);
		if (record.retired || record.starterClaimed) return;
		record.starterClaimed = true;
		const job = (async () => {
			const state = parseControl(
				AcpControlStateResultSchema,
				await child.request<unknown>(ACP_CONTROL_STATE_METHOD, { sessionId }),
				"PanCode returned an invalid host control state.",
			);
			const starterLinkId = state.control.you?.isOwner === true ? state.control.you.linkId : null;
			record.ownerToken = state.ownerToken ?? null;
			if (starterLinkId && !child.transport.closed) {
				await child
					.request(ACP_CONTROL_LINK_CLOSE_METHOD, {
						sessionId,
						linkId: starterLinkId,
						reason: "parked session woke without bound starter",
					})
					.catch(() => undefined);
			}
			this.invalidate(sessionId);
		})();
		this.starterOps.set(sessionId, job);
		try {
			await job;
		} finally {
			if (this.starterOps.get(sessionId) === job) this.starterOps.delete(sessionId);
		}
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
	 * Reconnecting verified owners use the server-only host `ownerToken` to open a fresh owner link (`isOwner: true`)
	 * without auto-granting input; every other viewer gets explicit least-privilege non-owner rights.
	 * Closes any opened link if the client closed, child retired, or a starter binding superseded it in flight.
	 */
	private async ensureViewerLink(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient,
	): Promise<OwnedLinkBinding> {
		const pendingStarter = this.starterOps.get(sessionId);
		if (pendingStarter) await pendingStarter.catch(() => undefined);
		const existing = this.resolveBinding(sessionId, workspaceId, clientId, child);
		if (existing) return existing;
		const client = this.clients.identity(clientId);
		if (!client) throw new AppProblem("unauthorized", "This client is not known to the server.");
		const record = this.ensureChildRecord(sessionId, child);
		if (record.retired || child.transport.closed) {
			throw new AppProblem("conflict", "This session child is no longer live.");
		}
		const key = this.bindingKey(sessionId, clientId);
		const inflight = this.opening.get(key);
		if (inflight) {
			const resolved = await inflight;
			if (!resolved.closed && resolved.child === child && resolved.workspaceId === workspaceId) return resolved;
		}
		const startClientGen = this.clientGeneration(clientId);
		const verifiedOwner = this.sessionOwners.get(sessionId) === clientId && record.ownerToken !== null;
		const openParams = verifiedOwner
			? {
					sessionId,
					ownerToken: record.ownerToken as string,
					principalKind: "human" as const,
					surface: "gui" as const,
					label: client.label.slice(0, 64),
					inputEligible: true,
					canApprove: true,
					canAnswerOperatorOnly: true,
					canStop: true,
				}
			: {
					sessionId,
					principalId: `gui-client:${client.clientId}`,
					principalKind: "human" as const,
					surface: "gui" as const,
					label: client.label.slice(0, 64),
					inputEligible: true,
					canApprove: false,
					canAnswerOperatorOnly: false,
					canStop: false,
				};
		let job!: Promise<OwnedLinkBinding>;
		job = (async (): Promise<OwnedLinkBinding> => {
			const raw = await child.request<unknown>(ACP_CONTROL_LINK_OPEN_METHOD, openParams);
			const opened = parseControl(AcpControlLinkOpenResultSchema, raw, "PanCode returned an invalid host link response.");
			const current = this.bindings.get(key);
			const supersededByStarter = current !== undefined && !current.closed && current.child === child && current.isStarter;
			const cancelled =
				record.retired ||
				this.children.get(sessionId) !== record ||
				child.transport.closed ||
				this.clientGeneration(clientId) !== startClientGen ||
				!this.clients.identity(clientId) ||
				(verifiedOwner && this.sessionOwners.get(sessionId) !== clientId) ||
				this.opening.get(key) !== job;
			if (supersededByStarter || cancelled) {
				this.closeHostLink(
					child,
					sessionId,
					opened.linkId,
					supersededByStarter ? "viewer open superseded by starter link" : "viewer open cancelled before completion",
				);
				if (supersededByStarter) return current;
				throw new AppProblem("conflict", "Control link open did not complete on a live binding.");
			}
			if (current) this.retireReplacedBinding(current, opened.linkId);
			const created: OwnedLinkBinding = {
				sessionId,
				workspaceId,
				clientId,
				child,
				linkId: opened.linkId,
				isStarter: false,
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
		// If the host no longer recognizes this link or the binding closed in flight, drop it and fail closed to unknown.
		if (binding.closed || child.transport.closed || res.control.you?.linkId !== binding.linkId) {
			this.dropBinding(binding);
			return unknownView(sessionId, you);
		}
		return this.projectView(sessionId, child, res.control, binding.linkId, res.grantId ?? null, you);
	}

	private isPresent(sessionId: string, child: AcpClient, holder: AcpSessionControlLink): boolean {
		const binding = this.bindingForLink(sessionId, child, holder);
		// Only this server holds the owner token, so an owner link without a client is one it lost. Any other unbound
		// link is a terminal attached to the host.
		return binding ? this.clients.present(binding.clientId) : !holder.isOwner;
	}

	/** The record to claim when `MAY_CLAIM` lets this client; a holder the host still names is then not present. */
	private claimable(sessionId: string, clientId: string, child: AcpClient, control: AcpSessionControlView) {
		const record = this.children.get(sessionId);
		if (record?.child !== child) return null;
		const owner = this.sessionOwners.get(sessionId);
		let state: keyof typeof MAY_CLAIM = "owner gone";
		if (record.retired || control.grantState === "ended") state = "released";
		else if (record.claiming) state = "claimed";
		else if (control.holder && this.isPresent(sessionId, child, control.holder)) state = "held";
		else if (owner !== undefined && this.clients.present(owner)) state = "owner present";
		return MAY_CLAIM[state][owner === clientId ? "owner" : "other"] ? record : null;
	}

	/** Makes `clientId` the owner and the holder when `MAY_CLAIM` allows it, and returns its grant. */
	private async claim(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient,
	): Promise<BoundHostGrant> {
		const mine = await this.ensureViewerLink(sessionId, workspaceId, clientId, child);
		const { control, ownerToken } = parseControl(
			AcpControlStateResultSchema,
			await child.request<unknown>(ACP_CONTROL_STATE_METHOD, { sessionId }),
			"PanCode returned an invalid host control state.",
		);
		// From this check to the new owner is one tick, so of two clients that claim at once the second is refused.
		const record = this.claimable(sessionId, clientId, child, control);
		if (!record) {
			// Two at once: the loser may still read the holder the winner is replacing, so it is told who the owner is.
			const holder = control.holder && this.isPresent(sessionId, child, control.holder) ? control.holder : null;
			const owner = this.clients.identity(this.sessionOwners.get(sessionId) ?? "");
			const controller = this.identityForLink(sessionId, child, holder) ?? owner;
			if (controller && controller.clientId !== clientId) throw refusal(sessionId, controller);
			throw controlRefusal("A current host control grant is required for this action.");
		}
		this.sessionOwners.set(sessionId, clientId);
		record.ownerToken = ownerToken ?? null;
		record.claiming = true;
		try {
			// The host takes requests in order, so these links are gone, and with them the lost grant, before the reclaim.
			for (const link of control.links) {
				const binding = this.bindingForLink(sessionId, child, link);
				const stale = binding === mine ? !link.isOwner : binding && !this.clients.present(binding.clientId);
				if (!stale && link.linkId !== control.holder?.linkId) continue;
				if (binding) this.dropBinding(binding);
				this.closeHostLink(child, sessionId, link.linkId, "control claimed after the owner left");
			}
			const { linkId } = await this.ensureViewerLink(sessionId, workspaceId, clientId, child);
			const res = parseControl(
				AcpControlActionResultSchema,
				await child.request<unknown>(ACP_CONTROL_RECLAIM_METHOD, { sessionId, linkId }),
				"PanCode returned an invalid host control action result.",
			);
			if (!res.ok) throw controlRefusal(res.reason);
			const { grantId } = parseControl(
				AcpControlStateResultSchema,
				await child.request<unknown>(ACP_CONTROL_STATE_METHOD, { sessionId, linkId }),
				"PanCode returned an invalid host control state.",
			);
			if (!grantId) throw controlRefusal("Control of this session moved on while it was being claimed.");
			return { linkId, grantId };
		} finally {
			record.claiming = false;
		}
	}

	/**
	 * Verifies that `clientId` holds an active host link AND that `capturedGrantId` matches the host's
	 * exact opaque grant for that link. Never substitutes a newer grant. A request without a grant claims the task
	 * when `MAY_CLAIM` lets this client, and is refused otherwise.
	 */
	async admitOwned(
		sessionId: string,
		workspaceId: string,
		clientId: string,
		child: AcpClient,
		capturedGrantId: string | undefined,
		options?: { readonly requireApprove?: boolean },
	): Promise<BoundHostGrant> {
		if (!capturedGrantId) return this.claim(sessionId, workspaceId, clientId, child);
		const binding = await this.ensureViewerLink(sessionId, workspaceId, clientId, child);
		const res = parseControl(
			AcpControlStateResultSchema,
			await child.request<unknown>(ACP_CONTROL_STATE_METHOD, { sessionId, linkId: binding.linkId }),
			"PanCode returned an invalid host control state.",
		);
		if (res.control.grantState !== "held" || res.control.you?.holdsInput !== true) {
			const holder = this.identityForLink(sessionId, child, res.control.holder);
			if (holder) throw refusal(sessionId, holder);
			throw controlRefusal(
				"Control of this session is reserved after the holder disconnected. Reclaim it to act on it here.",
			);
		}
		if (res.grantId !== capturedGrantId) {
			throw controlRefusal("This action carried a stale control grant and was refused by the host.");
		}
		if (options?.requireApprove && res.control.you.canApprove !== true) {
			throw controlRefusal("Input control does not grant approval rights for this link.");
		}
		return { linkId: binding.linkId, grantId: capturedGrantId };
	}

	/** Forwards an explicit holder handover to the live ACP host, or claims the task for the client that asks. */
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
		if (action.action === "handover") {
			const binding = await this.ensureViewerLink(sessionId, workspaceId, clientId, child);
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
		} else await this.claim(sessionId, workspaceId, clientId, child);
		// Never return a new holder's grantId to the departing holder; query the caller's own bound link.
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
		const record = this.children.get(sessionId);
		if (record && record.child === child) {
			record.retired = true;
			this.children.delete(sessionId);
		}
		let cleared = false;
		for (const binding of [...this.bindings.values()]) {
			if (binding.sessionId === sessionId && binding.child === child) {
				this.dropBinding(binding);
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
		this.clientGenerations.set(clientId, this.clientGeneration(clientId) + 1);
		for (const binding of [...this.bindings.values()]) {
			if (binding.clientId !== clientId) continue;
			this.dropBinding(binding);
			this.closeHostLink(binding.child, binding.sessionId, binding.linkId, reason);
		}
	}

	/** Sign-out / revocation hook called by auth routes. Drops owner continuity for the revoked client. */
	releaseAll(clientId: string) {
		for (const [sessionId, ownerId] of [...this.sessionOwners]) {
			if (ownerId === clientId) this.sessionOwners.delete(sessionId);
		}
		this.closeClientLinks(clientId, "client signed out");
	}

	/** Ends all local bindings and server-side owner continuity for a closed, deleted, forked, or handed-off session. */
	release(sessionId: string) {
		this.sessionOwners.delete(sessionId);
		const record = this.children.get(sessionId);
		if (record) {
			record.retired = true;
			this.children.delete(sessionId);
		}
		for (const binding of [...this.bindings.values()]) if (binding.sessionId === sessionId) this.dropBinding(binding);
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
		// A holder that is gone for good may still have its link: to the client that may claim the task, nobody holds it.
		const canReclaim = this.claimable(sessionId, you.clientId, child, control) !== null;
		const holder = canReclaim ? null : control.holder;
		return {
			sessionId,
			seq: control.seq,
			state: canReclaim ? "reserved" : control.grantState,
			holder: holder && toControlLink(holder),
			controller: this.identityForLink(sessionId, child, holder),
			linkId,
			// Only surface grantId when the host confirms THIS bound link currently holds input.
			grantId: control.you?.holdsInput === true ? grantId : null,
			targets,
			canReclaim,
			canHandover: control.permitted.handover,
			canAnswerQuestion: control.permitted.answerQuestion,
			canAnswerOperatorOnly: control.you?.holdsInput === true && control.you.canAnswerOperatorOnly === true,
			canAnswerElicitation:
				control.permitted.answerQuestion && control.you?.holdsInput === true && control.you.principalKind === "human",
			canApprove: control.permitted.approve,
			you,
		};
	}

	private identityForLink(
		sessionId: string,
		child: AcpClient,
		link: AcpSessionControlLink | null,
	): ClientIdentity | null {
		if (!link) return null;
		const binding = this.bindingForLink(sessionId, child, link);
		return (binding && this.clients.identity(binding.clientId)) ?? { clientId: link.linkId, label: linkLabel(link) };
	}

	private bindingForLink(sessionId: string, child: AcpClient, link: AcpSessionControlLink) {
		for (const binding of this.bindings.values())
			if (binding.sessionId === sessionId && binding.child === child && binding.linkId === link.linkId) return binding;
		return undefined;
	}

	private dropBinding(binding: OwnedLinkBinding) {
		binding.closed = true;
		const key = this.bindingKey(binding.sessionId, binding.clientId);
		if (this.bindings.get(key) === binding) this.bindings.delete(key);
	}

	private closeHostLink(child: AcpClient, sessionId: string, linkId: string, reason: string) {
		if (!child.transport.closed && child.capabilities.control) {
			void child
				.request(ACP_CONTROL_LINK_CLOSE_METHOD, {
					sessionId,
					linkId,
					reason,
				})
				.catch(() => undefined);
		}
	}

	private retireReplacedBinding(stale: OwnedLinkBinding, nextLinkId: string) {
		const shouldClose = !stale.closed && stale.linkId !== nextLinkId;
		stale.closed = true;
		if (shouldClose) this.closeHostLink(stale.child, stale.sessionId, stale.linkId, "client link replaced");
	}

	private publish(sessionId: string, controller: ClientIdentity | null, previous: ClientIdentity | null) {
		this.hub.publish({ type: "session.control", payload: { resource: sessionId, controller, previous } });
	}
}

function controlRefusal(detail: string) {
	return new AppProblem("conflict", detail, undefined, undefined, { controlRefusal: true });
}

function refusal(sessionId: string, controller: ClientIdentity) {
	return new AppProblem(
		"conflict",
		`${controller.label} controls this session. Only the current holder can hand over input control.`,
		undefined,
		undefined,
		{ control: { sessionId, controller }, controlRefusal: true },
	);
}
